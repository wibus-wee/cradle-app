package agent

import (
	"context"
	"fmt"
	"log/slog"
	"net"
	"net/netip"
	"sync"

	"github.com/cradle/relayd/internal/quiclane"
)

const (
	// defaultUDPListenAddr is where the shared socket binds when the operator
	// names no address: every interface, an ephemeral port, because the port a
	// peer must punch toward is the one the STUN probe learned a mapping for.
	defaultUDPListenAddr = ":0"
)

// directRuntime is one agent process's direct-path machinery: the single UDP
// socket shared by STUN probing and every QUIC lane, the QUIC endpoint bound to
// it, the listener that accepts inbound lanes, and the current reachability
// report.
//
// It is created on first use — a link that considers a direct path — and torn
// down with the agent. One runtime serves every link on every pipe, because one
// UDP transport has to own the socket's reads; that is also why the listener is
// created lazily: a Controller never accepts, and an agent that never
// negotiates a path never binds UDP at all.
type directRuntime struct {
	socket   *net.UDPConn
	endpoint *quiclane.Endpoint
	reach    *Reachability
	logger   *slog.Logger

	listenOnce  sync.Once
	listener    *quiclane.Listener
	listenerErr error

	cancel    context.CancelFunc
	closeOnce sync.Once
}

// newDirectRuntime binds the shared socket and starts keeping the reachability
// report current. relayURL names the relayd this agent fronts; the STUN
// endpoint is derived from it unless the operator overrode it.
func newDirectRuntime(ctx context.Context, cfg Config, relayURL string, logger *slog.Logger) (*directRuntime, error) {
	address, err := net.ResolveUDPAddr("udp", cfg.udpListenAddr())
	if err != nil {
		return nil, fmt.Errorf("agent: resolving UDP listen address %q: %w", cfg.udpListenAddr(), err)
	}
	socket, err := net.ListenUDP("udp", address)
	if err != nil {
		return nil, fmt.Errorf("agent: binding UDP socket: %w", err)
	}
	identity, err := quiclane.NewIdentity()
	if err != nil {
		_ = socket.Close()
		return nil, err
	}
	endpoint, err := quiclane.NewEndpoint(socket, identity)
	if err != nil {
		_ = socket.Close()
		return nil, err
	}
	// The endpoint is the socket's only reader from here on: it claims QUIC
	// packets and hands STUN responses back, so probing and live lanes share
	// one port.
	reach, err := NewReachability(ReachabilityConfig{
		Socket:     endpoint,
		RelayURL:   relayURL,
		STUNServer: cfg.STUNServer,
		Probe:      cfg.STUNProbe,
		Logger:     logger,
	})
	if err != nil {
		_ = endpoint.Close()
		_ = socket.Close()
		return nil, err
	}
	runCtx, cancel := context.WithCancel(ctx)
	runtime := &directRuntime{socket: socket, endpoint: endpoint, reach: reach, logger: logger, cancel: cancel}
	go reach.Run(runCtx)
	return runtime, nil
}

// key is the Ed25519 public key this process advertises as `quicKey`. Peers pin
// the QUIC handshake to it, so it is the only credential a path message
// carries.
func (r *directRuntime) key() string { return r.endpoint.Key() }

// candidateSet is what one path message advertises about this machine: the
// addresses a peer may dial, and how this machine's own mapping looked when the
// report was produced.
type candidateSet struct {
	natClass NATClass
	items    []Candidate
}

// candidates combines the interface addresses that need no probe with whatever
// the last STUN refresh learned. The interface addresses are recomputed on
// every call and are available before the first probe finishes, so an offer is
// never delayed by up to one probe timeout; a mapping that arrives later is
// added by the next offer retry.
func (r *directRuntime) candidates() candidateSet {
	report := r.reach.Snapshot()
	items := make([]Candidate, 0, 4)
	seen := map[string]bool{}
	// A socket bound to one specific address advertises it, loopback included:
	// the operator named that address, and two agents on the same host reach
	// each other on nothing else. A wildcard bind does not, because a peer on
	// another machine cannot reach its own 127.0.0.1 and that candidate could
	// only ever fail.
	if bound, ok := r.boundCandidate(); ok {
		items = append(items, bound)
		seen[bound.Addr] = true
	}
	for _, candidate := range r.reach.LANCandidates() {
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

// boundCandidate is the address the shared socket is explicitly bound to, when
// it is bound to one rather than to the wildcard.
func (r *directRuntime) boundCandidate() (Candidate, bool) {
	udpAddr, ok := r.socket.LocalAddr().(*net.UDPAddr)
	if !ok || udpAddr.IP == nil || udpAddr.IP.IsUnspecified() || udpAddr.Port == 0 {
		return Candidate{}, false
	}
	address, ok := netip.AddrFromSlice(udpAddr.IP)
	if !ok {
		return Candidate{}, false
	}
	address = address.Unmap()
	if address.IsLinkLocalUnicast() && udpAddr.Zone != "" {
		address = address.WithZone(udpAddr.Zone)
	}
	return Candidate{Kind: CandidateLAN, Addr: netip.AddrPortFrom(address, uint16(udpAddr.Port)).String()}, true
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

// accept waits for the inbound lane whose certificate carries peerKey. The
// listener is created on first use: only an agent that has been offered a path
// takes part in accepting one.
func (r *directRuntime) accept(ctx context.Context, peerKey string) (*quiclane.Lane, error) {
	r.listenOnce.Do(func() { r.listener, r.listenerErr = r.endpoint.Listen() })
	if r.listenerErr != nil {
		return nil, r.listenerErr
	}
	return r.listener.Accept(ctx, peerKey)
}

// close tears the runtime down: the reachability refresh, the listener, every
// lane, and finally the transport and the socket. Lanes die with it, which is
// exactly what a link whose path went away must observe.
func (r *directRuntime) close() {
	r.closeOnce.Do(func() {
		r.cancel()
		if r.listener != nil {
			_ = r.listener.Close()
		}
		_ = r.endpoint.Close()
		_ = r.socket.Close()
	})
}

// directRuntime returns this agent's direct-path runtime, creating it on first
// use, or nil when direct paths are disabled or could not be set up.
//
// A failure here is never a link failure: the agent keeps forwarding over the
// relayd WebSocket, and the link's Cradle Server never learns that a direct
// path was considered.
func (a *Agent) directRuntime(relayURL string) *directRuntime {
	if a.cfg.RelayOnly {
		return nil
	}
	a.directMu.Lock()
	defer a.directMu.Unlock()
	if a.direct != nil {
		return a.direct
	}
	if a.directErr != nil {
		// One attempt per process: a socket that could not be bound will not
		// bind for the next link either, and retrying would only add noise to
		// every negotiation.
		return nil
	}
	rootCtx := a.rootCtx
	if rootCtx == nil {
		rootCtx = context.Background()
	}
	runtime, err := newDirectRuntime(rootCtx, a.cfg, relayURL, a.logger)
	if err != nil {
		a.directErr = err
		a.logger.Warn("fabric agent direct paths unavailable", "error", err)
		return nil
	}
	a.direct = runtime
	return runtime
}

// closeDirectPaths releases the direct-path runtime at shutdown. It runs after
// every pipe has ended, so no link can be using a lane when it fires.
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
