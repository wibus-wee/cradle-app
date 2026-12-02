package agent

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"math/rand/v2"
	"net"
	"net/netip"
	"net/url"
	"slices"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/cradle/relayd/internal/stunclient"
)

const (
	// defaultRefreshInterval is how often the mapping is re-learned. A UDP NAT
	// binding commonly times out after ~30 seconds of silence, so a mapping
	// learned much earlier may already be gone by the time a peer punches; 24
	// seconds keeps at least one probe inside every such window at the cost of
	// one datagram pair per interval.
	defaultRefreshInterval = 24 * time.Second
	// refreshJitter is the fraction of the interval the timer is randomized by.
	// Agents behind the same NAT would otherwise probe in lockstep and refresh
	// their bindings at the same instant.
	refreshJitter = 0.25
	// endpointResolveTimeout bounds resolving a relay URL hostname to the STUN
	// endpoint's address. A literal address never needs it.
	endpointResolveTimeout = 5 * time.Second
)

// NATClass is how the address a STUN endpoint observes relates to this
// machine's own socket. It is deliberately not the easy/hard classification of
// the path-message contract: telling an endpoint-independent from an
// address-dependent mapping requires probing two distinct STUN destinations and
// comparing their answers, relayd offers exactly one STUN endpoint, and the
// switch race tolerates the uncertainty. A path attempt either works or falls
// back to relayd within the same window, so reporting "unknown" until the
// handshake itself settles the question is the honest answer.
type NATClass string

const (
	// NATNone means the observed mapping is this socket's own address, so no
	// translation happens between here and the STUN endpoint.
	NATNone NATClass = "none"
	// NATNatted means the observed mapping differs from this socket's address.
	// A peer can still punch toward it; whether the mapping is stable across
	// destinations is what this class does not claim to know.
	NATNatted NATClass = "natted"
	// NATUnknown means the mapping could not be learned.
	NATUnknown NATClass = "unknown"
)

// CandidateKind labels where a candidate address came from, using the "lan"
// and "stun" values of protocol/README.md § "Path messages". The contract's
// "ipv6" kind is not produced here: an IPv6 candidate is a lan candidate that
// happens to be IPv6, and the negotiator decides what to do with it.
type CandidateKind string

const (
	// CandidateLAN is an address of one of this machine's interfaces.
	CandidateLAN CandidateKind = "lan"
	// CandidateSTUN is the address a STUN endpoint observed for this socket.
	CandidateSTUN CandidateKind = "stun"
)

// Candidate is one address a peer may send QUIC packets to. Addr is an
// ip:port string with IPv6 bracketed and link-local addresses zone-qualified,
// so it round-trips through netip.ParseAddrPort.
type Candidate struct {
	Kind CandidateKind
	Addr string
}

// Report is one snapshot of how this machine is reachable. It is in-memory
// only: candidates never reach relayd, and only the two agents and their
// Cradle Servers learn them through the path-message exchange.
type Report struct {
	// NATClass relates the observed mapping to this machine's socket.
	NATClass NATClass
	// Candidates are the addresses to advertise, LAN first. Only the port of
	// the shared UDP socket appears here: it is the port a peer must punch
	// toward for the mapping to be the one that was probed.
	Candidates []Candidate
	// RefreshedAt is when this report was produced.
	RefreshedAt time.Time
	// Err is why the mapping could not be learned, nil when it could. It stays
	// operator-visible diagnostics: a failed probe is not a link failure.
	Err error
}

// ReachabilityConfig configures one machine's reachability report.
type ReachabilityConfig struct {
	// Socket is the agent's shared UDP socket. Every candidate is derived from
	// it: the LAN addresses are paired with its port and the STUN probe runs on
	// it, because a mapping learned on any other socket describes a port no
	// peer can use.
	Socket stunclient.Socket
	// RelayURL is the relayd base URL from the IPC authentication frame. The
	// STUN endpoint is its host plus its port number, since relayd serves STUN
	// on the same port as HTTP by default.
	RelayURL string
	// STUNServer overrides the endpoint derived from RelayURL, for a
	// deployment that serves STUN elsewhere. A valid override replaces both the
	// host and the port.
	STUNServer netip.AddrPort
	// Interval is the refresh period. Zero selects 24 seconds, randomized by
	// ±25%.
	Interval time.Duration
	// Probe tunes the binding exchange.
	Probe stunclient.Config
	// Logger receives refresh diagnostics. Nil logs to slog's default.
	Logger *slog.Logger
}

// Reachability learns and keeps current how this machine can be reached over
// UDP. It holds one report, refreshed on start and on a timer, and never
// publishes it.
type Reachability struct {
	config ReachabilityConfig
	logger *slog.Logger

	// port is the shared socket's port, which every candidate advertises.
	port uint16
	// stunHost and stunPort name the endpoint to probe. They are kept
	// unresolved so a relay URL that is a hostname is re-resolved on every
	// refresh instead of pinning whatever DNS said at startup.
	stunHost string
	stunPort uint16
	// override is a configured endpoint, used as-is.
	override netip.AddrPort

	mu     sync.RWMutex
	report Report
}

// NewReachability validates cfg and prepares a report. It does not probe: call
// Refresh for one report or Run to keep it current.
func NewReachability(cfg ReachabilityConfig) (*Reachability, error) {
	if cfg.Socket == nil {
		return nil, errors.New("agent: reachability needs the shared UDP socket")
	}
	if cfg.Logger == nil {
		cfg.Logger = slog.Default()
	}
	if cfg.Interval <= 0 {
		cfg.Interval = defaultRefreshInterval
	}
	udpAddr, ok := cfg.Socket.LocalAddr().(*net.UDPAddr)
	if !ok || udpAddr.Port == 0 {
		return nil, fmt.Errorf("agent: socket address %s has no usable UDP port", cfg.Socket.LocalAddr())
	}

	reachability := &Reachability{config: cfg, logger: cfg.Logger, port: uint16(udpAddr.Port)}
	if cfg.STUNServer.IsValid() {
		reachability.override = cfg.STUNServer
		return reachability, nil
	}
	host, port, err := stunEndpointFromRelayURL(cfg.RelayURL)
	if err != nil {
		return nil, err
	}
	reachability.stunHost, reachability.stunPort = host, port
	return reachability, nil
}

// Run refreshes the report immediately and then on a randomized timer until
// ctx is cancelled. Both the first refresh and the timer are cancellation-safe:
// a probe in flight is abandoned with its deadline, not leaked.
func (r *Reachability) Run(ctx context.Context) {
	r.Refresh(ctx)
	for {
		timer := time.NewTimer(r.nextInterval())
		select {
		case <-ctx.Done():
			timer.Stop()
			return
		case <-timer.C:
			r.Refresh(ctx)
		}
	}
}

// Snapshot returns the current report. Before the first successful refresh it
// is the zero Report, and Err explains any failure of the last attempt.
func (r *Reachability) Snapshot() Report {
	r.mu.RLock()
	defer r.mu.RUnlock()
	report := r.report
	report.Candidates = slices.Clone(r.report.Candidates)
	return report
}

// LANCandidates reports the interface addresses this machine is reachable on,
// paired with the shared socket's port. They need no probe, so a caller that has
// to advertise itself immediately — the path negotiator — does not have to wait
// for the first refresh, which can take as long as one probe timeout.
func (r *Reachability) LANCandidates() []Candidate { return r.lanCandidates() }

// Refresh probes the STUN endpoint once and stores the resulting report. A
// failed probe is part of the report, not an error returned to the caller:
// losing the mapping means "unknown", and the agent keeps forwarding envelopes
// over relayd exactly as before.
func (r *Reachability) Refresh(ctx context.Context) Report {
	report := Report{
		NATClass:    NATUnknown,
		Candidates:  r.lanCandidates(),
		RefreshedAt: time.Now(),
	}
	result, err := r.probe(ctx)
	switch {
	case err != nil:
		report.Err = err
		if ctx.Err() != nil {
			// The refresh was cancelled rather than the probe failing. Storing
			// this would replace a usable mapping with a shutdown artifact.
			return report
		}
		r.logger.Debug("fabric agent STUN probe failed", "error", err)
	default:
		report.Candidates = append(report.Candidates, Candidate{Kind: CandidateSTUN, Addr: result.Mapped.String()})
		report.NATClass = r.classify(result.Mapped)
	}
	r.mu.Lock()
	r.report = report
	r.mu.Unlock()
	return report
}

// probe resolves the STUN endpoint and performs one binding exchange on the
// shared socket.
func (r *Reachability) probe(ctx context.Context) (stunclient.Result, error) {
	server, err := r.stunEndpoint(ctx)
	if err != nil {
		return stunclient.Result{}, err
	}
	client, err := stunclient.New(r.config.Socket, server, r.config.Probe)
	if err != nil {
		return stunclient.Result{}, err
	}
	return client.Binding(ctx)
}

// stunEndpoint is the configured override, or the relay URL's host re-resolved
// to an address the probe can send to.
func (r *Reachability) stunEndpoint(ctx context.Context) (netip.AddrPort, error) {
	if r.override.IsValid() {
		return r.override, nil
	}
	if address, err := netip.ParseAddr(r.stunHost); err == nil {
		return netip.AddrPortFrom(address.Unmap(), r.stunPort), nil
	}
	resolveCtx, cancel := context.WithTimeout(ctx, endpointResolveTimeout)
	defer cancel()
	addresses, err := net.DefaultResolver.LookupNetIP(resolveCtx, "ip", r.stunHost)
	if err != nil {
		return netip.AddrPort{}, fmt.Errorf("agent: resolving STUN host %q: %w", r.stunHost, err)
	}
	if len(addresses) == 0 {
		return netip.AddrPort{}, fmt.Errorf("agent: STUN host %q has no addresses", r.stunHost)
	}
	return netip.AddrPortFrom(addresses[0].Unmap(), r.stunPort), nil
}

// lanCandidates lists one address per usable interface address, paired with the
// shared socket's port. Link-local IPv6 addresses are included and carry their
// interface zone: they are how two machines on the same LAN reach each other
// when neither has a globally routable address, and without the zone a peer
// cannot tell which of its interfaces to send on.
func (r *Reachability) lanCandidates() []Candidate {
	interfaces, err := net.Interfaces()
	if err != nil {
		r.logger.Debug("fabric agent cannot list interfaces", "error", err)
		return nil
	}
	candidates := make([]Candidate, 0, len(interfaces))
	for _, iface := range interfaces {
		if iface.Flags&net.FlagUp == 0 {
			continue
		}
		addresses, err := iface.Addrs()
		if err != nil {
			continue
		}
		for _, address := range addresses {
			ipNet, ok := address.(*net.IPNet)
			if !ok {
				continue
			}
			ip := ipNet.IP
			if ip.IsLoopback() || ip.IsUnspecified() || ip.IsMulticast() {
				continue
			}
			parsed, ok := netip.AddrFromSlice(ip)
			if !ok {
				continue
			}
			parsed = parsed.Unmap()
			if parsed.IsLoopback() || parsed.IsUnspecified() || parsed.IsMulticast() {
				continue
			}
			if parsed.IsLinkLocalUnicast() {
				parsed = parsed.WithZone(iface.Name)
			}
			candidates = append(candidates, Candidate{
				Kind: CandidateLAN,
				Addr: netip.AddrPortFrom(parsed, r.port).String(),
			})
		}
	}
	// A stable order keeps reports comparable between refreshes and logs, and
	// drops the duplicate a virtual interface often shares with its parent.
	sort.Slice(candidates, func(i, j int) bool { return candidates[i].Addr < candidates[j].Addr })
	return slices.CompactFunc(candidates, func(a, b Candidate) bool { return a.Addr == b.Addr })
}

// boundCandidate is the address the shared socket is explicitly bound to, when
// it is bound to one address rather than to the wildcard. It is not part of the
// report because a wildcard bind must not advertise loopback, but a socket the
// operator pinned to one address should advertise exactly that address.
func (r *Reachability) boundCandidate() (Candidate, bool) {
	udpAddr, ok := r.config.Socket.LocalAddr().(*net.UDPAddr)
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

// classify compares the observed mapping with this machine's own addresses.
func (r *Reachability) classify(mapped netip.AddrPort) NATClass {
	if mapped.Port() != r.port {
		return NATNatted
	}
	if r.localAddresses()[mapped.Addr().Unmap()] {
		return NATNone
	}
	return NATNatted
}

// localAddresses is the set of addresses this machine answers on, including
// loopback: a mapping that reports one of them is not translated, and treating
// loopback as local is what lets a same-host relay classify correctly.
func (r *Reachability) localAddresses() map[netip.Addr]bool {
	addresses := map[netip.Addr]bool{}
	add := func(ip net.IP) {
		if parsed, ok := netip.AddrFromSlice(ip); ok {
			addresses[parsed.Unmap()] = true
		}
	}
	if udpAddr, ok := r.config.Socket.LocalAddr().(*net.UDPAddr); ok && !udpAddr.IP.IsUnspecified() && udpAddr.IP != nil {
		add(udpAddr.IP)
	}
	interfaces, err := net.Interfaces()
	if err != nil {
		return addresses
	}
	for _, iface := range interfaces {
		ifaceAddrs, err := iface.Addrs()
		if err != nil {
			continue
		}
		for _, address := range ifaceAddrs {
			if ipNet, ok := address.(*net.IPNet); ok {
				add(ipNet.IP)
			}
		}
	}
	return addresses
}

// nextInterval is the refresh period with ±refreshJitter applied.
func (r *Reachability) nextInterval() time.Duration {
	interval := r.config.Interval
	spread := float64(interval) * refreshJitter
	return time.Duration(float64(interval) + (rand.Float64()*2-1)*spread)
}

// stunEndpointFromRelayURL derives the STUN endpoint from a relay base URL:
// relayd serves STUN on its HTTP port by default, so the host and the port come
// from the same URL the agent already dials for its WebSocket.
func stunEndpointFromRelayURL(relayURL string) (string, uint16, error) {
	trimmed := strings.TrimSpace(relayURL)
	if trimmed == "" {
		return "", 0, errors.New("agent: reachability needs a relay URL or a STUN endpoint")
	}
	parsed, err := url.Parse(trimmed)
	if err != nil {
		return "", 0, fmt.Errorf("agent: parsing relay URL for STUN: %w", err)
	}
	host := parsed.Hostname()
	if host == "" {
		return "", 0, fmt.Errorf("agent: relay URL %q has no host", relayURL)
	}
	if port := parsed.Port(); port != "" {
		number, err := net.LookupPort("udp", port)
		if err != nil {
			return "", 0, fmt.Errorf("agent: relay URL %q has an unusable port: %w", relayURL, err)
		}
		return host, uint16(number), nil
	}
	// An URL without a port means the scheme's default, which is what the
	// operator's relay listens on when it was reached with that scheme.
	switch strings.ToLower(parsed.Scheme) {
	case "https", "wss":
		return host, 443, nil
	case "http", "ws":
		return host, 80, nil
	default:
		return "", 0, fmt.Errorf("agent: relay URL %q has no port and an unknown scheme", relayURL)
	}
}
