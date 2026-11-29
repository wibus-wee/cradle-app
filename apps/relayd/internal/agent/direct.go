package agent

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/netip"
	"sync"

	"github.com/cradle/relayd/internal/quiclane"
	"github.com/cradle/relayd/internal/relayrole"
)

const (
	// defaultUDPListenAddr is where the shared socket binds when the operator
	// names no address: every interface, an ephemeral port, because the port a
	// peer must punch toward is the one the STUN probe learned a mapping for.
	defaultUDPListenAddr = ":0"

	// nonQUICQueueDepth is how many datagrams the socket's non-QUIC consumers
	// may have in flight. A STUN probe and a relay bind take one reply each, so
	// this is a lossy buffer in front of a consumer that is allowed to be busy;
	// every protocol on it retries.
	nonQUICQueueDepth = 32
	// nonQUICDatagramBytes bounds one datagram read off the socket for those
	// consumers. A STUN response and a relay bind reply are both far smaller
	// than a QUIC packet, and anything larger is not one.
	nonQUICDatagramBytes = 2048
)

// errSocketOwnedByRelay reports the one ownership rule this runtime cannot
// satisfy at once: a donor relay and a QUIC transport both want to be the
// socket's reader.
//
// relayrole.Serve reads the *net.UDPConn itself, and quiclane hands the same
// connection to quic.Transport, which reads it too. Two readers on one UDP
// socket split the datagrams between them — measured at 49/51 on a loopback
// socket — so a donor that also ran lanes would silently drop about half of
// every relayed handshake, and a lane would eat half of every bind. The runtime
// therefore lets exactly one of them own the socket at a time and reports the
// other as unavailable; the seam for lifting that is relayrole's Unclaimed hook
// plus a transport that can be fed a datagram instead of reading the socket.
var errSocketOwnedByRelay = errors.New("agent: the relay role owns the shared UDP socket")

var errRuntimeClosed = errors.New("agent: direct-path runtime closed")

// directRuntime is one agent process's UDP machinery: the single socket shared
// by STUN probing, every QUIC lane, and — when the agent volunteers — the peer
// relay. It is created on first use and torn down with the agent.
//
// Everything except the socket is created on first demand: a Controller never
// accepts, an agent that never negotiates never binds UDP, and an agent that
// only donates never runs a QUIC transport.
type directRuntime struct {
	cfg    Config
	logger *slog.Logger

	ctx    context.Context
	cancel context.CancelFunc

	connMu sync.Mutex
	conn   *net.UDPConn

	mu sync.Mutex
	// relayURL is the first pipe's relay base URL. The STUN endpoint is derived
	// from it and one agent serves one relayd in the deployments this targets.
	relayURL     string
	lanes        *laneRuntime
	relay        *relayrole.Relay
	relayServing bool
	closed       bool

	// stun carries every non-QUIC datagram that is not relay control to the
	// reachability probe, which is its only consumer.
	stun chan nonQUICDatagram

	closeOnce sync.Once
}

// newDirectRuntime prepares an idle runtime. It binds no socket: the first lane
// or the first relay configuration creates one.
func newDirectRuntime(ctx context.Context, cfg Config, logger *slog.Logger) *directRuntime {
	runCtx, cancel := context.WithCancel(ctx)
	return &directRuntime{cfg: cfg, logger: logger, ctx: runCtx, cancel: cancel, stun: make(chan nonQUICDatagram, nonQUICQueueDepth)}
}

// socket returns the shared UDP socket, binding it on first use.
func (r *directRuntime) socket() (*net.UDPConn, error) {
	r.connMu.Lock()
	defer r.connMu.Unlock()
	if r.conn != nil {
		return r.conn, nil
	}
	address, err := net.ResolveUDPAddr("udp", r.cfg.udpListenAddr())
	if err != nil {
		return nil, fmt.Errorf("agent: resolving UDP listen address %q: %w", r.cfg.udpListenAddr(), err)
	}
	conn, err := net.ListenUDP("udp", address)
	if err != nil {
		return nil, fmt.Errorf("agent: binding UDP socket: %w", err)
	}
	r.conn = conn
	return conn, nil
}

// localAddr reports the shared socket's address, binding it if necessary. The
// relay role needs it to know which endpoint it is serving.
func (r *directRuntime) localAddr() (net.Addr, error) {
	conn, err := r.socket()
	if err != nil {
		return nil, err
	}
	return conn.LocalAddr(), nil
}

// laneRuntime is the QUIC half of the runtime: the transport bound to the shared
// socket and the reachability report that feeds path candidates.
type laneRuntime struct {
	endpoint *quiclane.Endpoint
	reach    *Reachability

	listenOnce  sync.Once
	listener    *quiclane.Listener
	listenerErr error
}

// lanesFor returns the QUIC half, creating it on first use.
//
// It refuses while the relay role is serving the socket, and the relay refuses
// to start once lanes exist: whichever asked first owns the socket. Neither
// refusal is a link failure — the link simply stays on relayd.
func (r *directRuntime) lanesFor(relayURL string) (*laneRuntime, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.relayServing {
		return nil, errSocketOwnedByRelay
	}
	if r.lanes != nil {
		return r.lanes, nil
	}
	if r.closed {
		return nil, errRuntimeClosed
	}
	conn, err := r.socket()
	if err != nil {
		return nil, err
	}
	if relayURL != "" && r.relayURL == "" {
		r.relayURL = relayURL
	}
	identity, err := quiclane.NewIdentity()
	if err != nil {
		return nil, err
	}
	endpoint, err := quiclane.NewEndpoint(conn, identity)
	if err != nil {
		return nil, err
	}
	// The endpoint claims QUIC packets and hands every other datagram back; the
	// runtime fans those out to the STUN probe and the relay binder, so neither
	// has to read the socket itself.
	go r.readNonQUIC(endpoint)
	reach, err := NewReachability(ReachabilityConfig{
		Socket:     &socketFace{runtime: r, endpoint: endpoint},
		RelayURL:   r.relayURL,
		STUNServer: r.cfg.STUNServer,
		Probe:      r.cfg.STUNProbe,
		Logger:     r.logger,
	})
	if err != nil {
		_ = endpoint.Close()
		return nil, err
	}
	r.lanes = &laneRuntime{endpoint: endpoint, reach: reach}
	go reach.Run(r.ctx)
	return r.lanes, nil
}

// key is the Ed25519 public key this process advertises as `quicKey`.
func (l *laneRuntime) key() string { return l.endpoint.Key() }

// candidateSet is what one path message advertises about this machine: the
// addresses a peer may dial, and how this machine's own mapping looked when the
// report was produced.
type candidateSet struct {
	natClass NATClass
	items    []Candidate
}

// candidates combines the interface addresses that need no probe with whatever
// the last STUN refresh learned. The interface addresses are recomputed on every
// call and are available before the first probe finishes, so an offer is never
// delayed by up to one probe timeout; a mapping that arrives later is added by
// the next offer retry.
func (l *laneRuntime) candidates() candidateSet {
	report := l.reach.Snapshot()
	items := make([]Candidate, 0, 4)
	seen := map[string]bool{}
	// A socket bound to one specific address advertises it, loopback included:
	// the operator named that address, and two agents on the same host reach
	// each other on nothing else. A wildcard bind does not, because a peer on
	// another machine cannot reach its own 127.0.0.1 and that candidate could
	// only ever fail.
	if bound, ok := l.reach.boundCandidate(); ok {
		items = append(items, bound)
		seen[bound.Addr] = true
	}
	for _, candidate := range l.reach.LANCandidates() {
		if seen[candidate.Addr] {
			continue
		}
		seen[candidate.Addr] = true
		items = append(items, candidate)
	}
	for _, candidate := range report.Candidates {
		if seen[candidate.Addr] {
			continue
		}
		seen[candidate.Addr] = true
		items = append(items, candidate)
	}
	return candidateSet{natClass: report.NATClass, items: items}
}

// wire converts the candidate list into its path-message form.
func (c candidateSet) wire() []pathCandidate {
	if len(c.items) == 0 {
		return nil
	}
	wire := make([]pathCandidate, 0, len(c.items))
	for _, candidate := range c.items {
		wire = append(wire, pathCandidate{Kind: string(candidate.Kind), Addr: candidate.Addr})
	}
	return wire
}

// dial opens one lane to a peer address — a direct candidate or a donor
// endpoint, which are the same thing to this call.
func (l *laneRuntime) dial(ctx context.Context, peerAddr, peerKey string) (*quiclane.Lane, error) {
	return l.endpoint.Dial(ctx, peerAddr, peerKey)
}

// accept waits for the inbound lane whose certificate carries peerKey. The
// listener is created on first use: only an agent that has been offered a path
// takes part in accepting one.
func (l *laneRuntime) accept(ctx context.Context, peerKey string) (*quiclane.Lane, error) {
	l.listenOnce.Do(func() { l.listener, l.listenerErr = l.endpoint.Listen() })
	if l.listenerErr != nil {
		return nil, l.listenerErr
	}
	return l.listener.Accept(ctx, peerKey)
}

// nonQUICDatagram is one datagram the socket's owner did not claim.
type nonQUICDatagram struct {
	data []byte
	from net.Addr
}

// readNonQUIC is the only reader of the datagrams the QUIC transport did not
// claim. It runs for the lifetime of the endpoint.
func (r *directRuntime) readNonQUIC(endpoint *quiclane.Endpoint) {
	buffer := make([]byte, nonQUICDatagramBytes)
	for {
		n, from, err := endpoint.ReadNonQUICPacket(r.ctx, buffer)
		if err != nil {
			return
		}
		r.dispatchNonQUIC(buffer[:n], from)
	}
}

// dispatchNonQUIC hands one unclaimed datagram to the STUN probe, its only
// consumer.
//
// The other consumer that would live here is the relay binder, and it cannot:
// a bind reply starts with 0xFF, which quic-go classifies as a QUIC long header
// and drops without ever surfacing it. Relay control therefore never travels on
// this socket; the binder owns a dedicated socket per relayed lane, where it is
// the only reader until the lane's transport takes over.
func (r *directRuntime) dispatchNonQUIC(datagram []byte, from net.Addr) {
	// Copy: both callers hand us a buffer they reuse.
	buffered := nonQUICDatagram{data: append([]byte(nil), datagram...), from: from}
	select {
	case r.stun <- buffered:
	default:
		// The probe is not reading; it retries on its own schedule.
	}
}

// unclaimed is relayrole's hook for a datagram that is neither control nor from
// a bound peer. In relay mode this is the socket's only path to the STUN
// consumer, so the fan-out stays the same whichever role is reading.
func (r *directRuntime) unclaimed(datagram []byte, from netip.AddrPort) {
	r.dispatchNonQUIC(datagram, net.UDPAddrFromAddrPort(from))
}

// socketFace is the shared socket as the STUN client sees it: it writes through
// whichever component owns the socket, and reads only datagrams that owner
// released.
type socketFace struct {
	runtime  *directRuntime
	endpoint *quiclane.Endpoint
}

// LocalAddr reports the shared socket's bound address.
func (s *socketFace) LocalAddr() net.Addr {
	conn, err := s.runtime.socket()
	if err != nil {
		return nil
	}
	return conn.LocalAddr()
}

// WriteTo sends one datagram from the shared socket.
func (s *socketFace) WriteTo(b []byte, addr net.Addr) (int, error) {
	return s.runtime.writeTo(b, addr)
}

// ReadNonQUICPacket returns the next unclaimed datagram.
func (s *socketFace) ReadNonQUICPacket(ctx context.Context, b []byte) (int, net.Addr, error) {
	select {
	case datagram := <-s.runtime.stun:
		n := copy(b, datagram.data)
		return n, datagram.from, nil
	case <-ctx.Done():
		return 0, nil, ctx.Err()
	}
}

// writeTo sends one datagram on the shared socket. A transport that owns the
// socket must be the one writing, so the call goes through the endpoint when one
// exists and through the bare socket when the relay role owns it.
func (r *directRuntime) writeTo(b []byte, addr net.Addr) (int, error) {
	r.mu.Lock()
	endpoint := (*quiclane.Endpoint)(nil)
	if r.lanes != nil {
		endpoint = r.lanes.endpoint
	}
	r.mu.Unlock()
	if endpoint != nil {
		return endpoint.WriteTo(b, addr)
	}
	conn, err := r.socket()
	if err != nil {
		return 0, err
	}
	if udpAddr, ok := addr.(*net.UDPAddr); ok {
		return conn.WriteToUDP(b, udpAddr)
	}
	return conn.WriteTo(b, addr)
}

// close tears the runtime down: the relay role, the listener, every lane, the
// reachability refresh, and finally the transport and the socket.
func (r *directRuntime) close() {
	r.closeOnce.Do(func() {
		r.mu.Lock()
		r.closed = true
		relay := r.relay
		lanes := r.lanes
		r.mu.Unlock()

		r.cancel()
		if relay != nil {
			_ = relay.Close(context.Background())
		}
		if lanes != nil {
			// Do returns only once an accept in flight has finished creating the
			// listener, so reading the field afterwards is ordered after that
			// write.
			lanes.listenOnce.Do(func() {})
			if lanes.listener != nil {
				_ = lanes.listener.Close()
			}
			_ = lanes.endpoint.Close()
		}
		r.connMu.Lock()
		conn := r.conn
		r.connMu.Unlock()
		if conn != nil {
			_ = conn.Close()
		}
	})
}

// directRuntime returns this agent's UDP runtime, creating it on first use, or
// nil when direct paths are disabled.
//
// A failure here is never a link failure: the agent keeps forwarding over the
// relayd WebSocket, and the link's Cradle Server never learns that a direct or
// relayed path was considered.
func (a *Agent) directRuntime() *directRuntime {
	if a.cfg.RelayOnly {
		return nil
	}
	a.directMu.Lock()
	defer a.directMu.Unlock()
	if a.direct != nil {
		return a.direct
	}
	rootCtx := a.rootCtx
	if rootCtx == nil {
		rootCtx = context.Background()
	}
	a.direct = newDirectRuntime(rootCtx, a.cfg, a.logger)
	return a.direct
}

// closeDirectPaths releases the runtime at shutdown. It runs after every pipe
// has ended, so no link can be using a lane when it fires.
func (a *Agent) closeDirectPaths() {
	a.directMu.Lock()
	runtime := a.direct
	a.directMu.Unlock()
	if runtime != nil {
		runtime.close()
	}
}

// udpListenAddr is the configured bind address, or the documented default.
func (c Config) udpListenAddr() string {
	if c.UDPListenAddr == "" {
		return defaultUDPListenAddr
	}
	return c.UDPListenAddr
}

// ParseSTUNServer validates the CRADLE_FABRIC_AGENT_STUN_ADDR override: an
// ip:port literal, because a probe never justifies a DNS lookup.
func ParseSTUNServer(value string) (netip.AddrPort, error) {
	if value == "" {
		return netip.AddrPort{}, nil
	}
	address, err := netip.ParseAddrPort(value)
	if err != nil {
		return netip.AddrPort{}, fmt.Errorf("agent: STUN address %q is not ip:port: %w", value, err)
	}
	return address, nil
}
