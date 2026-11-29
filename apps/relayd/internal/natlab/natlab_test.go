package natlab

// Harness tests for the device itself: real loopback sockets on both sides of it,
// and assertions about what actually crossed.

import (
	"bytes"
	"context"
	"net"
	"net/netip"
	"testing"
	"time"

	"github.com/cradle/relayd/internal/stunclient"
)

const (
	// deviceTimeout bounds every wait in these tests. The device is in-process
	// and needs no network, so anything slower than this is a stuck loop rather
	// than a slow machine.
	deviceTimeout = 2 * time.Second
	// quietWindow is how long a test watches a socket to prove nothing arrived.
	quietWindow = 150 * time.Millisecond
)

// startDevice creates a device and closes it when the test ends.
func startDevice(t *testing.T, cfg Config) *Device {
	t.Helper()
	device, err := New(context.Background(), cfg)
	if err != nil {
		t.Fatalf("creating a device: %v", err)
	}
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), deviceTimeout)
		defer cancel()
		if err := device.Close(ctx); err != nil {
			t.Errorf("closing the device: %v", err)
		}
	})
	return device
}

// listen opens one loopback socket standing in for a private endpoint or an
// external peer.
func listen(t *testing.T) *net.UDPConn {
	t.Helper()
	conn, err := net.ListenUDP("udp", loopback())
	if err != nil {
		t.Fatalf("binding a test socket: %v", err)
	}
	t.Cleanup(func() { _ = conn.Close() })
	return conn
}

// addrOf reports a test socket's address.
func addrOf(conn *net.UDPConn) netip.AddrPort {
	return conn.LocalAddr().(*net.UDPAddr).AddrPort()
}

// send writes one datagram and fails the test if the socket refuses it.
func send(t *testing.T, conn *net.UDPConn, to netip.AddrPort, payload []byte) {
	t.Helper()
	if _, err := conn.WriteToUDPAddrPort(payload, to); err != nil {
		t.Fatalf("sending to %s: %v", to, err)
	}
}

// receive reads one datagram within the device timeout.
func receive(t *testing.T, conn *net.UDPConn) ([]byte, netip.AddrPort) {
	t.Helper()
	if err := conn.SetReadDeadline(time.Now().Add(deviceTimeout)); err != nil {
		t.Fatalf("setting a read deadline: %v", err)
	}
	buffer := make([]byte, 4096)
	n, from, err := conn.ReadFromUDPAddrPort(buffer)
	if err != nil {
		t.Fatalf("reading a datagram: %v", err)
	}
	return append([]byte(nil), buffer[:n]...), from
}

// expectSilence asserts nothing arrives inside the quiet window.
func expectSilence(t *testing.T, conn *net.UDPConn) {
	t.Helper()
	if err := conn.SetReadDeadline(time.Now().Add(quietWindow)); err != nil {
		t.Fatalf("setting a read deadline: %v", err)
	}
	buffer := make([]byte, 4096)
	if n, from, err := conn.ReadFromUDPAddrPort(buffer); err == nil {
		t.Fatalf("received %d bytes from %s, want nothing", n, from)
	}
	_ = conn.SetReadDeadline(time.Time{})
}

// byFirstByte routes an outbound datagram to the peer its first byte names, so a
// single private socket can open mappings toward two destinations.
func byFirstByte(a, b netip.AddrPort) func([]byte) (netip.AddrPort, bool) {
	return func(datagram []byte) (netip.AddrPort, bool) {
		if len(datagram) == 0 {
			return netip.AddrPort{}, false
		}
		switch datagram[0] {
		case 'a':
			return a, true
		case 'b':
			return b, true
		default:
			return netip.AddrPort{}, false
		}
	}
}

// waitForStats polls until the device reports the expected counters. The device
// forwards on its own goroutines, so a datagram that already arrived at the test
// socket may still be one scheduling step away from being counted.
func waitForStats(t *testing.T, device *Device, want func(Stats) bool) Stats {
	t.Helper()
	deadline := time.Now().Add(deviceTimeout)
	for {
		stats := device.Stats()
		if want(stats) {
			return stats
		}
		if time.Now().After(deadline) {
			t.Fatalf("device stats stayed at %+v", stats)
		}
		time.Sleep(time.Millisecond)
	}
}

// TestEndpointIndependentAdmitsUnsolicitedInbound covers the behaviour that makes
// an easy NAT punchable: once the private endpoint has sent anything at all, a
// destination it has never spoken to reaches it.
func TestEndpointIndependentAdmitsUnsolicitedInbound(t *testing.T) {
	private, peerA, peerB := listen(t), listen(t), listen(t)
	device := startDevice(t, Config{
		Mapping: EndpointIndependent,
		Route:   byFirstByte(addrOf(peerA), addrOf(peerB)),
	})

	send(t, private, device.GatewayAddr(), []byte("a-open"))
	if got, _ := receive(t, peerA); string(got) != "a-open" {
		t.Fatalf("peer A received %q", got)
	}
	mapped, ok := device.MappedAddrFor(addrOf(peerA))
	if !ok {
		t.Fatal("no mapping after the first outbound datagram")
	}

	// peer B never received anything and is not a destination of an outbound
	// datagram, yet the mapping exists, which is exactly what "endpoint
	// independent" means.
	send(t, peerB, mapped, []byte("b-hello"))
	got, from := receive(t, private)
	if string(got) != "b-hello" {
		t.Fatalf("private endpoint received %q, want the datagram peer B sent", got)
	}
	if from != mapped {
		t.Fatalf("private endpoint saw source %s, want the mapped address %s", from, mapped)
	}

	// And the answer takes the same route back: the private endpoint replies to
	// the address it saw, and the device translates it to peer B.
	send(t, private, from, []byte("pong"))
	if got, _ := receive(t, peerB); string(got) != "pong" {
		t.Fatalf("peer B received %q, want the answer", got)
	}
	if stats := waitForStats(t, device, func(s Stats) bool { return s.Forwarded == 1 }); stats.Mappings != 1 || stats.Dropped != 0 {
		t.Fatalf("stats %+v, want one forwarded datagram on one mapping", stats)
	}
}

// TestAddressDependentDropsUnsolicitedInbound covers the behaviour that makes a
// hard NAT unpunchable by a peer it has not spoken to: the mapping exists, but
// only for the destination that created it.
func TestAddressDependentDropsUnsolicitedInbound(t *testing.T) {
	private, peerA, peerB := listen(t), listen(t), listen(t)
	device := startDevice(t, Config{
		Mapping: AddressDependent,
		Route:   byFirstByte(addrOf(peerA), addrOf(peerB)),
	})

	send(t, private, device.GatewayAddr(), []byte("a-open"))
	if got, _ := receive(t, peerA); string(got) != "a-open" {
		t.Fatalf("peer A received %q", got)
	}
	mappedA, ok := device.MappedAddrFor(addrOf(peerA))
	if !ok {
		t.Fatal("no mapping after the first outbound datagram")
	}

	// The destination that opened the mapping reaches the private endpoint.
	send(t, peerA, mappedA, []byte("a-hello"))
	if got, _ := receive(t, private); string(got) != "a-hello" {
		t.Fatalf("private endpoint received %q", got)
	}

	// A destination that never did is refused, even though it addresses the same
	// external socket and the private endpoint is demonstrably alive.
	send(t, peerB, mappedA, []byte("b-hello"))
	expectSilence(t, private)
	if stats := waitForStats(t, device, func(s Stats) bool { return s.Dropped == 1 }); stats.Forwarded != 1 {
		t.Fatalf("stats %+v, want one drop and one forward", stats)
	}
}

// TestMappedAddressIsStableOrVariesWithTheDestination pins the one difference
// between the two behaviours from the outside: the source port two destinations
// observe for the same private endpoint.
func TestMappedAddressIsStableOrVariesWithTheDestination(t *testing.T) {
	for _, testCase := range []struct {
		name     string
		mapping  Mapping
		mappings int
		samePort bool
	}{
		{name: "endpoint independent", mapping: EndpointIndependent, mappings: 1, samePort: true},
		{name: "address dependent", mapping: AddressDependent, mappings: 2, samePort: false},
	} {
		t.Run(testCase.name, func(t *testing.T) {
			private, peerA, peerB := listen(t), listen(t), listen(t)
			device := startDevice(t, Config{
				Mapping: testCase.mapping,
				Route:   byFirstByte(addrOf(peerA), addrOf(peerB)),
			})

			send(t, private, device.GatewayAddr(), []byte("a-one"))
			_, firstFrom := receive(t, peerA)
			send(t, private, device.GatewayAddr(), []byte("b-one"))
			_, secondFrom := receive(t, peerB)
			// Repeating the first destination proves the mapping is reused rather
			// than re-allocated per datagram.
			send(t, private, device.GatewayAddr(), []byte("a-two"))
			if got, from := receive(t, peerA); string(got) != "a-two" || from != firstFrom {
				t.Fatalf("peer A saw %q from %s, want the same source as before (%s)", got, from, firstFrom)
			}

			if samePort := firstFrom.Port() == secondFrom.Port(); samePort != testCase.samePort {
				t.Fatalf("destinations saw ports %d and %d, same=%v, want same=%v",
					firstFrom.Port(), secondFrom.Port(), samePort, testCase.samePort)
			}
			if stats := device.Stats(); stats.Mappings != testCase.mappings {
				t.Fatalf("device holds %d mappings, want %d", stats.Mappings, testCase.mappings)
			}
		})
	}
}

// TestUnopenedDeviceForwardsNothing covers the two ways a datagram can arrive
// without belonging anywhere: at a device that has opened no mapping, and at the
// gateway, which is the private side's egress rather than an entry point.
func TestUnopenedDeviceForwardsNothing(t *testing.T) {
	first, second, third := listen(t), listen(t), listen(t)
	device := startDevice(t, Config{
		Mapping: EndpointIndependent,
		Route:   byFirstByte(addrOf(first), addrOf(second)),
	})

	// Nothing has been sent yet, so there is no mapping and nothing is reachable.
	if _, ok := device.MappedAddr(); ok {
		t.Fatal("a fresh device reported a mapping")
	}
	if stats := device.Stats(); stats.Mappings != 0 {
		t.Fatalf("a fresh device holds %d mappings", stats.Mappings)
	}

	// The gateway learns the private endpoint from its first datagram, and a
	// datagram with no route opens no mapping: there is nowhere to forward it to,
	// so it is dropped rather than sent somewhere invented.
	send(t, first, device.GatewayAddr(), []byte("unroutable"))
	if stats := waitForStats(t, device, func(s Stats) bool { return s.Dropped == 1 }); stats.Forwarded != 0 || stats.Mappings != 0 {
		t.Fatalf("stats %+v, want an unroutable datagram dropped and no mapping", stats)
	}

	// Only the learned private endpoint may use the gateway; a second sender is
	// refused even though its datagram would have routed.
	send(t, third, device.GatewayAddr(), []byte("a-hello"))
	if stats := waitForStats(t, device, func(s Stats) bool { return s.Dropped == 2 }); stats.Forwarded != 0 {
		t.Fatalf("stats %+v, want a foreign gateway sender dropped", stats)
	}
	if got, ok := device.PrivateAddr(); !ok || got != addrOf(first) {
		t.Fatalf("device learned private endpoint %s, want %s", got, addrOf(first))
	}
}

// TestForwardingIsByteIdenticalInBothDirections carries payloads that look like
// real traffic — larger than a minimum MTU, and different in both directions —
// and compares them byte for byte.
func TestForwardingIsByteIdenticalInBothDirections(t *testing.T) {
	private, peer := listen(t), listen(t)
	device := startDevice(t, Config{
		Mapping: EndpointIndependent,
		Route:   byFirstByte(addrOf(peer), addrOf(peer)),
	})
	outbound := bytes.Repeat([]byte("0123456789abcdef"), 90)

	send(t, private, device.GatewayAddr(), append([]byte("a"), outbound...))
	received, from := receive(t, peer)
	if !bytes.Equal(received[1:], outbound) {
		t.Fatalf("peer received %d bytes that differ from the %d sent", len(received)-1, len(outbound))
	}

	inbound := bytes.Repeat([]byte("fedcba9876543210"), 90)
	send(t, peer, from, append([]byte("z"), inbound...))
	answer, _ := receive(t, private)
	if !bytes.Equal(answer[1:], inbound) {
		t.Fatalf("private endpoint received %d bytes that differ from the %d sent", len(answer)-1, len(inbound))
	}
	if stats := waitForStats(t, device, func(s Stats) bool { return s.Forwarded == 1 }); stats.Outbound != 1 {
		t.Fatalf("stats %+v, want one datagram each way", stats)
	}
}

// TestReflexAnswerReportsTheMapping drives the device with the client the agent
// actually uses, which is the only way the mapping a NAT creates and the address
// a peer is told to punch stay the same fact.
func TestReflexAnswerReportsTheMapping(t *testing.T) {
	private := listen(t)
	device := startDevice(t, Config{Mapping: EndpointIndependent})
	client, err := stunclient.New(socketOf{private}, device.GatewayAddr(), stunclient.Config{})
	if err != nil {
		t.Fatalf("creating a STUN client: %v", err)
	}

	ctx, cancel := context.WithTimeout(context.Background(), deviceTimeout)
	defer cancel()
	result, err := client.Binding(ctx)
	if err != nil {
		t.Fatalf("probing the device: %v", err)
	}
	mapped, ok := device.MappedAddr()
	if !ok {
		t.Fatal("the probe opened no mapping")
	}
	if result.Mapped != mapped {
		t.Fatalf("the probe reported %s, the device maps to %s", result.Mapped, mapped)
	}
	if result.Mapped == addrOf(private) {
		t.Fatal("the probe reported the private endpoint's own address")
	}
	if got, ok := device.PrivateAddr(); !ok || got != addrOf(private) {
		t.Fatalf("device learned private endpoint %s, want %s", got, addrOf(private))
	}
}

// socketOf is stunclient.Socket over one test socket. A private endpoint in these
// tests owns its socket outright, so reading it directly is enough.
type socketOf struct{ conn *net.UDPConn }

func (s socketOf) LocalAddr() net.Addr { return s.conn.LocalAddr() }

func (s socketOf) WriteTo(b []byte, addr net.Addr) (int, error) {
	udpAddr, ok := addr.(*net.UDPAddr)
	if !ok {
		return 0, &net.OpError{Op: "write", Err: net.UnknownNetworkError(addr.Network())}
	}
	return s.conn.WriteToUDP(b, udpAddr)
}

func (s socketOf) ReadNonQUICPacket(ctx context.Context, b []byte) (int, net.Addr, error) {
	stop := context.AfterFunc(ctx, func() { _ = s.conn.SetReadDeadline(time.Now()) })
	defer stop()
	_ = s.conn.SetReadDeadline(time.Now().Add(deviceTimeout))
	n, from, err := s.conn.ReadFromUDP(b)
	if err != nil {
		if ctx.Err() != nil {
			return 0, nil, ctx.Err()
		}
		return 0, nil, err
	}
	return n, from, nil
}

// TestCloseIsIdempotentAndStopsForwarding covers both halves of the contract a
// test harness needs: closing twice is not an error, and closing means the loops
// are gone rather than merely unreferenced.
func TestCloseIsIdempotentAndStopsForwarding(t *testing.T) {
	private, peer := listen(t), listen(t)
	device := startDevice(t, Config{
		Mapping: EndpointIndependent,
		Route:   byFirstByte(addrOf(peer), addrOf(peer)),
	})
	send(t, private, device.GatewayAddr(), []byte("a-open"))
	receive(t, peer)

	ctx, cancel := context.WithTimeout(context.Background(), deviceTimeout)
	defer cancel()
	if err := device.Close(ctx); err != nil {
		t.Fatalf("closing: %v", err)
	}
	if err := device.Close(ctx); err != nil {
		t.Fatalf("closing twice: %v", err)
	}

	// Close returns only once every read loop has exited, so a datagram sent
	// afterwards cannot be forwarded by a loop that is still running.
	send(t, private, device.GatewayAddr(), []byte("a-late"))
	expectSilence(t, peer)
}
