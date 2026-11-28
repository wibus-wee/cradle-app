package agent

import (
	"context"
	"encoding/binary"
	"io"
	"log/slog"
	"net"
	"net/netip"
	"testing"
	"time"

	"github.com/cradle/relayd/internal/stunclient"
)

// reachabilitySocket is the shared-socket role for these tests: one UDP socket
// the probe reads directly, because no QUIC transport exists here to claim QUIC
// packets first.
type reachabilitySocket struct {
	conn *net.UDPConn
}

func newReachabilitySocket(t *testing.T) *reachabilitySocket {
	t.Helper()
	conn, err := net.ListenUDP("udp", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatalf("listening: %v", err)
	}
	t.Cleanup(func() { _ = conn.Close() })
	return &reachabilitySocket{conn: conn}
}

func (s *reachabilitySocket) LocalAddr() net.Addr { return s.conn.LocalAddr() }

func (s *reachabilitySocket) WriteTo(b []byte, addr net.Addr) (int, error) {
	return s.conn.WriteTo(b, addr)
}

func (s *reachabilitySocket) ReadNonQUICPacket(ctx context.Context, b []byte) (int, net.Addr, error) {
	deadline, _ := ctx.Deadline()
	if err := s.conn.SetReadDeadline(deadline); err != nil {
		return 0, nil, err
	}
	stop := context.AfterFunc(ctx, func() { _ = s.conn.SetReadDeadline(time.Now()) })
	defer stop()
	n, from, err := s.conn.ReadFrom(b)
	if err != nil {
		if ctxErr := ctx.Err(); ctxErr != nil {
			return 0, nil, ctxErr
		}
		return 0, nil, err
	}
	return n, from, nil
}

func (s *reachabilitySocket) port(t *testing.T) uint16 {
	t.Helper()
	return uint16(s.conn.LocalAddr().(*net.UDPAddr).Port)
}

// stunclientProbeConfig keeps a failed probe from adding seconds to a test.
func stunclientProbeConfig() stunclient.Config {
	return stunclient.Config{Attempts: 2, Timeout: 50 * time.Millisecond}
}

// stunEndpoint is a minimal RFC 5389 responder that reports a fixed mapping. It
// is written from the contract instead of reusing the client's codec so a wrong
// encoder cannot agree with a wrong decoder.
type stunEndpoint struct {
	conn   *net.UDPConn
	mapped netip.AddrPort // zero reports the observed source address
}

func startSTUNEndpoint(t *testing.T, mapped netip.AddrPort) *stunEndpoint {
	t.Helper()
	conn, err := net.ListenUDP("udp", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatalf("listening for STUN: %v", err)
	}
	endpoint := &stunEndpoint{conn: conn, mapped: mapped}
	done := make(chan struct{})
	go func() {
		buffer := make([]byte, 1500)
		for {
			if err := conn.SetReadDeadline(time.Now().Add(5 * time.Second)); err != nil {
				return
			}
			n, from, err := conn.ReadFrom(buffer)
			if err != nil {
				select {
				case <-done:
					return
				default:
					continue
				}
			}
			request := buffer[:n]
			if n < 20 || binary.BigEndian.Uint16(request[0:2]) != 0x0001 {
				continue
			}
			var transactionID [12]byte
			copy(transactionID[:], request[8:20])
			observed := endpoint.mapped
			if !observed.IsValid() {
				observed = from.(*net.UDPAddr).AddrPort()
			}
			_, _ = conn.WriteTo(bindingSuccess(transactionID, observed), from)
		}
	}()
	t.Cleanup(func() {
		close(done)
		_ = conn.Close()
	})
	return endpoint
}

func (e *stunEndpoint) addr() netip.AddrPort {
	return e.conn.LocalAddr().(*net.UDPAddr).AddrPort()
}

// bindingSuccess encodes a binding success response with one XOR-MAPPED-ADDRESS
// attribute.
func bindingSuccess(transactionID [12]byte, mapped netip.AddrPort) []byte {
	address := mapped.Addr().Unmap().As4()
	value := make([]byte, 8)
	value[1] = 0x01
	binary.BigEndian.PutUint16(value[2:4], mapped.Port()^0x2112)
	cookie := []byte{0x21, 0x12, 0xA4, 0x42}
	for i, b := range address {
		value[4+i] = b ^ cookie[i]
	}
	attribute := []byte{0x00, 0x20, 0x00, 0x08}
	response := make([]byte, 20, 20+len(attribute)+len(value))
	binary.BigEndian.PutUint16(response[0:2], 0x0101)
	binary.BigEndian.PutUint16(response[2:4], uint16(len(attribute)+len(value)))
	binary.BigEndian.PutUint32(response[4:8], 0x2112A442)
	copy(response[8:20], transactionID[:])
	response = append(response, attribute...)
	return append(response, value...)
}

func newTestReachability(t *testing.T, socket *reachabilitySocket, server netip.AddrPort, interval time.Duration) *Reachability {
	t.Helper()
	reachability, err := NewReachability(ReachabilityConfig{
		Socket:     socket,
		STUNServer: server,
		Interval:   interval,
		Probe:      stunclientProbeConfig(),
		Logger:     slog.New(slog.NewTextHandler(io.Discard, nil)),
	})
	if err != nil {
		t.Fatalf("creating reachability: %v", err)
	}
	return reachability
}

// TestReachabilityReportsAnUntranslatedMapping covers the same-host case: the
// STUN endpoint observes the socket's own address, the report says no
// translation happens, and the candidate is that address.
func TestReachabilityReportsAnUntranslatedMapping(t *testing.T) {
	socket := newReachabilitySocket(t)
	endpoint := startSTUNEndpoint(t, netip.AddrPort{})
	reachability := newTestReachability(t, socket, endpoint.addr(), time.Hour)

	report := reachability.Refresh(context.Background())
	if report.Err != nil {
		t.Fatalf("refresh: %v", report.Err)
	}
	if report.NATClass != NATNone {
		t.Fatalf("nat class = %q, want %q", report.NATClass, NATNone)
	}
	observed := netip.AddrPortFrom(netip.MustParseAddr("127.0.0.1"), socket.port(t))
	if !hasCandidate(report.Candidates, CandidateSTUN, observed.String()) {
		t.Fatalf("candidates = %v, want a STUN candidate %s", report.Candidates, observed)
	}
	// Interface addresses are paired with the shared socket's port, never with
	// a port of their own: the mapping was probed on that port.
	for _, candidate := range report.Candidates {
		if candidate.Kind != CandidateLAN {
			continue
		}
		addrPort, err := netip.ParseAddrPort(candidate.Addr)
		if err != nil {
			t.Fatalf("candidate %q does not parse: %v", candidate.Addr, err)
		}
		if addrPort.Port() != socket.port(t) {
			t.Fatalf("lan candidate %s uses port %d, want the socket port %d", candidate.Addr, addrPort.Port(), socket.port(t))
		}
		if addrPort.Addr().IsLoopback() {
			t.Fatalf("lan candidate %s is a loopback address", candidate.Addr)
		}
	}
}

// TestReachabilityClassifiesATranslatedMapping covers a NAT: the observed
// mapping differs from the socket address, so the report classifies the
// machine as natted and advertises the observed address.
func TestReachabilityClassifiesATranslatedMapping(t *testing.T) {
	socket := newReachabilitySocket(t)
	translated := netip.MustParseAddrPort("203.0.113.7:40000")
	endpoint := startSTUNEndpoint(t, translated)
	reachability := newTestReachability(t, socket, endpoint.addr(), time.Hour)

	report := reachability.Refresh(context.Background())
	if report.Err != nil {
		t.Fatalf("refresh: %v", report.Err)
	}
	if report.NATClass != NATNatted {
		t.Fatalf("nat class = %q, want %q", report.NATClass, NATNatted)
	}
	if !hasCandidate(report.Candidates, CandidateSTUN, translated.String()) {
		t.Fatalf("candidates = %v, want a STUN candidate %s", report.Candidates, translated)
	}
}

// TestReachabilityStaysUnknownWithoutASTUNEndpoint covers a failed probe: the
// class is unknown, the failure is reported, and the LAN candidates a peer can
// still use are unaffected.
func TestReachabilityStaysUnknownWithoutASTUNEndpoint(t *testing.T) {
	socket := newReachabilitySocket(t)
	closed := startSTUNEndpoint(t, netip.AddrPort{})
	server := closed.addr()
	// Close the responder's socket so nothing answers on that port.
	_ = closed.conn.Close()

	reachability := newTestReachability(t, socket, server, time.Hour)
	report := reachability.Refresh(context.Background())
	if report.NATClass != NATUnknown {
		t.Fatalf("nat class = %q, want %q", report.NATClass, NATUnknown)
	}
	if report.Err == nil {
		t.Fatal("report has no error after a failed probe")
	}
	if hasCandidate(report.Candidates, CandidateSTUN, "") {
		t.Fatalf("candidates = %v, want no STUN candidate", report.Candidates)
	}
	if snapshot := reachability.Snapshot(); snapshot.NATClass != NATUnknown {
		t.Fatalf("snapshot nat class = %q, want %q", snapshot.NATClass, NATUnknown)
	}
}

// TestReachabilityRunRefreshesOnTimerAndStops covers the lifecycle: the report
// is produced at start, refreshed on the interval, and Run returns when the
// context ends instead of leaving a timer or a probe behind.
func TestReachabilityRunRefreshesOnTimerAndStops(t *testing.T) {
	socket := newReachabilitySocket(t)
	endpoint := startSTUNEndpoint(t, netip.AddrPort{})
	reachability := newTestReachability(t, socket, endpoint.addr(), 20*time.Millisecond)

	ctx, cancel := context.WithCancel(context.Background())
	stopped := make(chan struct{})
	go func() {
		defer close(stopped)
		reachability.Run(ctx)
	}()

	var first Report
	for {
		first = reachability.Snapshot()
		if !first.RefreshedAt.IsZero() {
			break
		}
		time.Sleep(5 * time.Millisecond)
	}
	if first.NATClass != NATNone {
		t.Fatalf("initial refresh nat class = %q, want %q", first.NATClass, NATNone)
	}
	deadline := time.Now().Add(5 * time.Second)
	for {
		if time.Now().After(deadline) {
			t.Fatal("the refresh timer never fired")
		}
		if !reachability.Snapshot().RefreshedAt.Equal(first.RefreshedAt) {
			break
		}
		time.Sleep(5 * time.Millisecond)
	}

	cancel()
	select {
	case <-stopped:
	case <-time.After(5 * time.Second):
		t.Fatal("Run did not return after cancellation")
	}
}

// TestReachabilityKeepsTheLastReportWhenRefreshIsCancelled covers shutdown
// during a probe: a cancelled refresh must not overwrite a good mapping with a
// cancellation error.
func TestReachabilityKeepsTheLastReportWhenRefreshIsCancelled(t *testing.T) {
	socket := newReachabilitySocket(t)
	endpoint := startSTUNEndpoint(t, netip.AddrPort{})
	reachability := newTestReachability(t, socket, endpoint.addr(), time.Hour)

	if report := reachability.Refresh(context.Background()); report.Err != nil {
		t.Fatalf("refresh: %v", report.Err)
	}
	refreshedAt := reachability.Snapshot().RefreshedAt

	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if report := reachability.Refresh(ctx); report.Err == nil {
		t.Fatal("a cancelled refresh reported success")
	}
	snapshot := reachability.Snapshot()
	if !snapshot.RefreshedAt.Equal(refreshedAt) {
		t.Fatalf("snapshot was replaced at %s, want the earlier report at %s", snapshot.RefreshedAt, refreshedAt)
	}
	if snapshot.NATClass != NATNone {
		t.Fatalf("snapshot nat class = %q, want the earlier %q", snapshot.NATClass, NATNone)
	}
}

// TestNewReachabilityDerivesTheSTUNEndpoint covers endpoint derivation from the
// relay URL, including the explicit override that replaces host and port, and
// the configurations that cannot produce an endpoint at all.
func TestNewReachabilityDerivesTheSTUNEndpoint(t *testing.T) {
	socket := newReachabilitySocket(t)
	cases := []struct {
		name    string
		relay   string
		server  netip.AddrPort
		want    netip.AddrPort
		wantErr bool
	}{
		{name: "explicit port", relay: "http://127.0.0.1:8787", want: netip.MustParseAddrPort("127.0.0.1:8787")},
		{name: "https default port", relay: "https://127.0.0.1", want: netip.MustParseAddrPort("127.0.0.1:443")},
		{name: "http default port", relay: "http://127.0.0.1", want: netip.MustParseAddrPort("127.0.0.1:80")},
		{name: "websocket scheme", relay: "ws://127.0.0.1:8787/fabric", want: netip.MustParseAddrPort("127.0.0.1:8787")},
		{name: "override wins", relay: "http://127.0.0.1:8787", server: netip.MustParseAddrPort("127.0.0.1:3478"), want: netip.MustParseAddrPort("127.0.0.1:3478")},
		{name: "no relay url", wantErr: true},
		{name: "no host", relay: "http://", wantErr: true},
		{name: "unknown scheme without port", relay: "ftp://relay.example", wantErr: true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			reachability, err := NewReachability(ReachabilityConfig{
				Socket:     socket,
				RelayURL:   tc.relay,
				STUNServer: tc.server,
			})
			if tc.wantErr {
				if err == nil {
					t.Fatal("configuration was accepted, want an error")
				}
				return
			}
			if err != nil {
				t.Fatalf("creating reachability: %v", err)
			}
			endpoint, err := reachability.stunEndpoint(context.Background())
			if err != nil {
				t.Fatalf("deriving endpoint: %v", err)
			}
			if endpoint != tc.want {
				t.Fatalf("endpoint = %s, want %s", endpoint, tc.want)
			}
		})
	}
}

// hasCandidate reports whether the report contains a matching candidate.
func hasCandidate(candidates []Candidate, kind CandidateKind, addr string) bool {
	for _, candidate := range candidates {
		if candidate.Kind == kind && (addr == "" || candidate.Addr == addr) {
			return true
		}
	}
	return false
}
