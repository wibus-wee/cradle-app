// Package agent implements the per-machine fabric-agent: a credential-free
// forwarding hop that copies whole Fabric v3 envelopes between a loopback IPC
// pipe owned by the Cradle Server and whichever carrier reaches the peer.
//
// The agent never decrypts, never holds Fabric keys, and never signs. It reads
// only the cleartext v3 header (route, kind, priority, stream, lengths) so it
// can schedule frames exactly like relayd's hub, and forwards envelope bytes
// verbatim. The contract lives in protocol/README.md § "Fabric agent IPC":
// one length-prefixed JSON authentication frame, then one complete v3 envelope
// per frame in both directions.
//
// Envelopes normally travel over a relayd WebSocket the agent dials itself, but
// two agents may also negotiate a direct QUIC path and move a link's envelopes
// there without losing or reordering one; path.go holds that state machine and
// § "Direct paths" holds the contract.
//
// Reconnection belongs to the Cradle Server: a pipe that loses either carrier
// ends, and the client opens a fresh connection with freshly signed headers.
package agent

import (
	"bufio"
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/netip"
	"sync"
	"time"

	"github.com/cradle/relayd/internal/fabricwire"
	"github.com/cradle/relayd/internal/stunclient"
)

const (
	defaultMaxQueuedEnvelopes = 64
	defaultMaxQueuedBytes     = 4 << 20
	defaultDialTimeout        = 10 * time.Second
	defaultWriteTimeout       = 10 * time.Second

	// closeHandshakeWindow bounds how long a relay that never answers the
	// WebSocket close handshake can delay a pipe's teardown.
	closeHandshakeWindow = time.Second
)

// Config bounds one fabric-agent process. Zero values select the documented
// defaults, so a supervisor only has to supply the shared token.
type Config struct {
	// Token is the shared IPC secret published through the state directory's
	// token file. It is compared in constant time and never logged.
	Token []byte
	// MaxQueuedEnvelopes bounds each of the two per-pipe envelope queues
	// (IPC to relay and relay to IPC). Control traffic reserves 1/8 of it.
	MaxQueuedEnvelopes int
	// MaxQueuedBytes bounds each envelope queue in bytes; control traffic
	// reserves 1/8 of it or one maximum-sized frame, whichever is larger.
	MaxQueuedBytes int64
	// DialTimeout bounds the relayd WebSocket upgrade for one pipe.
	DialTimeout time.Duration
	// WriteTimeout bounds one socket write. A write that cannot complete in
	// this window fails the pipe instead of buffering forever.
	WriteTimeout time.Duration
	// Metrics observes queue occupancy and backpressure. Nil discards it.
	Metrics QueueMetrics
	// Logger receives operator diagnostics. Nil logs to slog's default.
	Logger *slog.Logger

	// RelayOnly disables direct paths entirely: the agent never binds UDP,
	// never negotiates, and every envelope stays on the relayd WebSocket. It is
	// the CRADLE_FABRIC_AGENT_UDP=off switch, and it reproduces the relayd-only
	// behaviour the agent had before direct paths existed.
	RelayOnly bool
	// UDPListenAddr is the address the shared UDP socket binds to, "host:port"
	// with ":0" selecting an ephemeral port on every interface. Probing and
	// every QUIC lane use this one socket, so its port is the port candidates
	// advertise.
	UDPListenAddr string
	// STUNServer overrides the STUN endpoint derived from the relay URL, for a
	// deployment that serves STUN somewhere else.
	STUNServer netip.AddrPort
	// STUNProbe tunes the binding exchange. Zero values select the defaults.
	STUNProbe stunclient.Config
	// KeepaliveInterval is how often a link that switched to a direct path
	// refreshes its relayd socket so relayd's idle window never expires it.
	// Zero selects one minute. A negative value disables keepalives, which is
	// only useful in tests that drive the relay path themselves.
	KeepaliveInterval time.Duration

	// tokenDigest is the SHA-256 of Token, precomputed by normalize so the
	// per-connection comparison is constant time and length independent.
	tokenDigest [32]byte
}

// QueueMetrics is fabricwire's queue surface, re-exported so a caller can
// observe agent scheduling without reaching into the scheduler package.
type QueueMetrics = fabricwire.QueueMetrics

// normalize fills defaults and precomputes the token digest used for the
// constant-time comparison.
func (c Config) normalize() (Config, error) {
	if len(c.Token) == 0 {
		return Config{}, errors.New("agent: token is required")
	}
	if c.MaxQueuedEnvelopes <= 0 {
		c.MaxQueuedEnvelopes = defaultMaxQueuedEnvelopes
	}
	if c.MaxQueuedBytes <= 0 {
		c.MaxQueuedBytes = defaultMaxQueuedBytes
	}
	if c.DialTimeout <= 0 {
		c.DialTimeout = defaultDialTimeout
	}
	if c.WriteTimeout <= 0 {
		c.WriteTimeout = defaultWriteTimeout
	}
	if c.KeepaliveInterval == 0 {
		c.KeepaliveInterval = defaultKeepaliveInterval
	}
	if c.Logger == nil {
		c.Logger = slog.Default()
	}
	c.tokenDigest = sha256.Sum256(c.Token)
	c.Token = nil
	return c, nil
}

// tokenMatches compares a presented token against the configured one without
// leaking where they differ, nor their length.
func (c Config) tokenMatches(candidate string) bool {
	if c.tokenDigest == [32]byte{} {
		// Not normalized; an agent never runs in this state.
		return false
	}
	sum := sha256.Sum256([]byte(candidate))
	return subtle.ConstantTimeCompare(sum[:], c.tokenDigest[:]) == 1
}

// Agent accepts IPC pipes on one loopback listener and bridges each one to
// relayd, or to a direct QUIC lane when both agents negotiate one.
type Agent struct {
	cfg    Config
	logger *slog.Logger

	// rootCtx is the Serve context. The direct-path runtime outlives individual
	// pipes, so its reachability refresh is bound to the agent's lifetime rather
	// than to the link that first needed it.
	rootCtx context.Context

	directMu  sync.Mutex
	direct    *directRuntime
	directErr error

	wg sync.WaitGroup
}

// New validates cfg and prepares an agent. It does not listen; pass a listener
// from Listen to Serve.
func New(cfg Config) (*Agent, error) {
	normalized, err := cfg.normalize()
	if err != nil {
		return nil, err
	}
	return &Agent{cfg: normalized, logger: normalized.Logger}, nil
}

// Listen binds the loopback listener shared by IPC pipes and health probes.
// The contract fixes the address to an ephemeral 127.0.0.1 port because the
// shared token travels in cleartext over this connection.
func Listen() (net.Listener, error) {
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return nil, err
	}
	tcpAddr, ok := listener.Addr().(*net.TCPAddr)
	if !ok || !tcpAddr.IP.IsLoopback() {
		_ = listener.Close()
		return nil, fmt.Errorf("agent: listener bound to non-loopback address %s", listener.Addr())
	}
	return listener, nil
}

// Serve accepts connections until ctx is cancelled or the listener fails. On
// cancellation it stops accepting, closes every pipe, waits for their
// goroutines, and returns nil.
func (a *Agent) Serve(ctx context.Context, listener net.Listener) error {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	a.directMu.Lock()
	a.rootCtx = ctx
	a.directMu.Unlock()
	stop := context.AfterFunc(ctx, func() { _ = listener.Close() })
	defer stop()

	var acceptErr error
	for {
		nc, err := listener.Accept()
		if err != nil {
			if ctx.Err() != nil || errors.Is(err, net.ErrClosed) {
				break
			}
			acceptErr = fmt.Errorf("agent: accepting connection: %w", err)
			break
		}
		a.wg.Add(1)
		go func() {
			defer a.wg.Done()
			a.handle(ctx, nc)
		}()
	}

	cancel()
	a.wg.Wait()
	// Every pipe has ended, so nothing can be using a lane any more.
	a.closeDirectPaths()
	return acceptErr
}

// handle serves one accepted connection. The listener carries both IPC pipes
// and the supervisor's HTTP health probe, and the first bytes decide which.
func (a *Agent) handle(ctx context.Context, nc net.Conn) {
	// Cancellation closes the socket, which unblocks whichever read this
	// goroutine is stuck in — including the very first peek.
	stop := context.AfterFunc(ctx, func() { _ = nc.Close() })
	defer stop()
	defer nc.Close()

	reader := bufio.NewReaderSize(nc, 16<<10)
	prefix, err := reader.Peek(probeBytes)
	if err != nil {
		return
	}
	if string(prefix) == probePrefix {
		serveHealth(nc, reader)
		return
	}

	pipeCtx, cancelPipe := context.WithCancel(ctx)
	defer cancelPipe()
	s := newSession(a.cfg, a, nc, reader, cancelPipe)
	if err := s.serve(pipeCtx); err != nil && !errors.Is(err, errTokenMismatch) {
		a.logger.Debug("fabric agent pipe ended", "remote", nc.RemoteAddr().String(), "error", err)
	}
}
