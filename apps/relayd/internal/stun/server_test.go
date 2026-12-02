package stun

import (
	"bytes"
	"context"
	"net"
	"testing"
	"time"
)

const responseTimeout = 2 * time.Second

// startServer runs a responder on addr over a real loopback socket: the STUN
// contract resumes UDP framing, source observation, and socket lifecycle, none
// of which an in-process call can exercise.
func startServer(t *testing.T, addr string) *Server {
	t.Helper()
	server, err := Listen(addr)
	if err != nil {
		t.Fatalf("listen %s: %v", addr, err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	served := make(chan error, 1)
	go func() { served <- server.Serve(ctx) }()
	t.Cleanup(func() {
		cancel()
		if err := server.Shutdown(context.Background()); err != nil {
			t.Errorf("shutdown: %v", err)
		}
		select {
		case err := <-served:
			if err != nil {
				t.Errorf("serve: %v", err)
			}
		case <-time.After(responseTimeout):
			t.Error("serve did not return after shutdown")
		}
	})
	return server
}

func dialServer(t *testing.T, addr string) net.Conn {
	t.Helper()
	conn, err := net.Dial("udp", addr)
	if err != nil {
		t.Fatalf("dial %s: %v", addr, err)
	}
	t.Cleanup(func() { _ = conn.Close() })
	return conn
}

func TestBindingRequestRoundTripOverIPv4(t *testing.T) {
	server := startServer(t, "127.0.0.1:0")
	conn := dialServer(t, server.Addr().String())
	transactionID := [transactionIDBytes]byte{0xde, 0xad, 0xbe, 0xef, 1, 2, 3, 4, 5, 6, 7, 8}

	if _, err := conn.Write(testBindingRequest(transactionID)); err != nil {
		t.Fatalf("write request: %v", err)
	}
	response := readResponse(t, conn)
	if !bytes.Equal(response[8:headerBytes], transactionID[:]) {
		t.Fatalf("transaction id = %x, want %x", response[8:headerBytes], transactionID)
	}
	// The answer must be the address the server observed, not anything the
	// client claimed, so the test compares against the client's own socket.
	want := conn.LocalAddr().(*net.UDPAddr).AddrPort()
	if got := decodeXORMappedAddress(t, response); got != want {
		t.Fatalf("mapped address = %s, want %s", got, want)
	}
}

func TestBindingRequestRoundTripOverIPv6(t *testing.T) {
	server, err := Listen("[::1]:0")
	if err != nil {
		t.Skipf("IPv6 loopback unavailable: %v", err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	served := make(chan error, 1)
	go func() { served <- server.Serve(ctx) }()
	t.Cleanup(func() {
		cancel()
		_ = server.Shutdown(context.Background())
		<-served
	})
	conn, err := net.Dial("udp", server.Addr().String())
	if err != nil {
		t.Skipf("dialing IPv6 loopback failed: %v", err)
	}
	defer conn.Close()

	if _, err := conn.Write(testBindingRequest([transactionIDBytes]byte{7, 7, 7})); err != nil {
		t.Fatalf("write request: %v", err)
	}
	response := readResponse(t, conn)
	want := conn.LocalAddr().(*net.UDPAddr).AddrPort()
	if got := decodeXORMappedAddress(t, response); got != want {
		t.Fatalf("mapped address = %s, want %s", got, want)
	}
}

// Malformed and non-binding datagrams must be dropped silently and must not
// disturb the loop: a reflected answer would turn relayd into an amplifier.
func TestMalformedAndNonBindingDatagramsAreIgnored(t *testing.T) {
	server := startServer(t, "127.0.0.1:0")
	conn := dialServer(t, server.Addr().String())
	valid := testBindingRequest([transactionIDBytes]byte{1, 1, 1})
	cases := map[string][]byte{
		"short datagram":   valid[:10],
		"bad magic cookie": withCookie(valid, 0x11223344),
		"non-binding type": withType(valid, 0x0003),
		"success response": withType(valid, messageTypeBindingSuccess),
		"unaligned length": withLength(valid, 3),
		"oversized length": withLength(valid, 4096),
		"garbage":          {0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff},
	}
	for name, datagram := range cases {
		if _, err := conn.Write(datagram); err != nil {
			t.Fatalf("%s: write: %v", name, err)
		}
		expectNoResponse(t, conn, name)
	}

	// The responder is still serving the same socket.
	if _, err := conn.Write(valid); err != nil {
		t.Fatalf("write valid request: %v", err)
	}
	readResponse(t, conn)
}

func TestShutdownClosesListener(t *testing.T) {
	server, err := Listen("127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen: %v", err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	served := make(chan error, 1)
	go func() { served <- server.Serve(ctx) }()
	conn := dialServer(t, server.Addr().String())

	if _, err := conn.Write(testBindingRequest([transactionIDBytes]byte{4, 4})); err != nil {
		t.Fatalf("write request: %v", err)
	}
	readResponse(t, conn)

	shutdownCtx, cancelShutdown := context.WithTimeout(context.Background(), responseTimeout)
	defer cancelShutdown()
	if err := server.Shutdown(shutdownCtx); err != nil {
		t.Fatalf("shutdown: %v", err)
	}
	select {
	case err := <-served:
		if err != nil {
			t.Fatalf("serve returned %v after a graceful shutdown", err)
		}
	case <-time.After(responseTimeout):
		t.Fatal("serve did not return after shutdown")
	}
	// The UDP listener is gone, so the port answers nothing. A closed port can
	// report either a timeout or a refused write; both mean "no response".
	if _, err := conn.Write(testBindingRequest([transactionIDBytes]byte{5, 5})); err == nil {
		expectNoResponse(t, conn, "after shutdown")
	}
	if err := server.Shutdown(shutdownCtx); err != nil {
		t.Fatalf("second shutdown: %v", err)
	}
}

// Cancelling the serve context is the second way relayd stops the responder,
// so it must reach the same clean exit.
func TestServeStopsOnContextCancel(t *testing.T) {
	server, err := Listen("127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen: %v", err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	served := make(chan error, 1)
	go func() { served <- server.Serve(ctx) }()
	conn := dialServer(t, server.Addr().String())
	if _, err := conn.Write(testBindingRequest([transactionIDBytes]byte{6})); err != nil {
		t.Fatalf("write request: %v", err)
	}
	readResponse(t, conn)

	cancel()
	select {
	case err := <-served:
		if err != nil {
			t.Fatalf("serve returned %v after context cancel", err)
		}
	case <-time.After(responseTimeout):
		t.Fatal("serve did not return after context cancel")
	}
	if err := server.Shutdown(context.Background()); err != nil {
		t.Fatalf("shutdown: %v", err)
	}
}

// Shutdown before Serve must not block waiting for a loop that never ran.
func TestShutdownBeforeServeDoesNotBlock(t *testing.T) {
	server, err := Listen("127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen: %v", err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), responseTimeout)
	defer cancel()
	if err := server.Shutdown(ctx); err != nil {
		t.Fatalf("shutdown: %v", err)
	}
}

func readResponse(t *testing.T, conn net.Conn) []byte {
	t.Helper()
	if err := conn.SetReadDeadline(time.Now().Add(responseTimeout)); err != nil {
		t.Fatalf("set read deadline: %v", err)
	}
	buf := make([]byte, maxPacketBytes)
	n, err := conn.Read(buf)
	if err != nil {
		t.Fatalf("reading response: %v", err)
	}
	return buf[:n]
}

func expectNoResponse(t *testing.T, conn net.Conn, label string) {
	t.Helper()
	if err := conn.SetReadDeadline(time.Now().Add(150 * time.Millisecond)); err != nil {
		t.Fatalf("%s: set read deadline: %v", label, err)
	}
	buf := make([]byte, maxPacketBytes)
	if n, err := conn.Read(buf); err == nil {
		t.Fatalf("%s: got a %d-byte response, want silence", label, n)
	}
	_ = conn.SetReadDeadline(time.Time{})
}
