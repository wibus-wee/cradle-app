package stunclient

import (
	"context"
	"encoding/binary"
	"errors"
	"net"
	"net/netip"
	"strings"
	"sync"
	"testing"
	"time"
)

const testTimeout = 5 * time.Second

// testSocket plays the shared-socket role for these tests: one UDP socket that
// the client reads from directly, because no QUIC transport exists here to
// claim QUIC packets first. It applies ctx as a read deadline the way a
// transport-backed socket does, so cancellation and timeouts behave the same.
type testSocket struct {
	conn *net.UDPConn
}

func newTestSocket(t *testing.T) *testSocket {
	t.Helper()
	conn, err := net.ListenUDP("udp", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatalf("listening: %v", err)
	}
	t.Cleanup(func() { _ = conn.Close() })
	return &testSocket{conn: conn}
}

func (s *testSocket) LocalAddr() net.Addr { return s.conn.LocalAddr() }

func (s *testSocket) WriteTo(b []byte, addr net.Addr) (int, error) { return s.conn.WriteTo(b, addr) }

func (s *testSocket) ReadNonQUICPacket(ctx context.Context, b []byte) (int, net.Addr, error) {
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

func (s *testSocket) addr(t *testing.T) netip.AddrPort {
	t.Helper()
	udpAddr, ok := s.conn.LocalAddr().(*net.UDPAddr)
	if !ok {
		t.Fatalf("socket address %s is not UDP", s.conn.LocalAddr())
	}
	return udpAddr.AddrPort()
}

// responderMode selects how the test STUN endpoint answers a binding request.
type responderMode int

const (
	// respondObserved reports the source address it saw, which is what relayd
	// does and what an untranslated mapping looks like.
	respondObserved responderMode = iota
	// respondFixed reports one fixed address, standing in for a NAT.
	respondFixed
	// respondSilent drops every request, standing in for a filtered or absent
	// STUN endpoint.
	respondSilent
	// respondError answers with an RFC 5389 error response.
	respondError
	// respondMappedOnly answers with the deprecated MAPPED-ADDRESS attribute.
	respondMappedOnly
	// respondForeignFirst sends a reply for another transaction before the real
	// one, which is what concurrent probes on one socket produce.
	respondForeignFirst
	// respondCorrupt answers with a body length that overruns the datagram.
	respondCorrupt
)

// stunResponder is a minimal RFC 5389 endpoint. It is deliberately written
// from the contract rather than reusing this package's decoder, so a wrong
// encoder and a wrong decoder cannot agree with each other.
type stunResponder struct {
	conn   *net.UDPConn
	mode   responderMode
	mapped netip.AddrPort
	done   chan struct{}
	wg     sync.WaitGroup
}

func startResponder(t *testing.T, mode responderMode, mapped netip.AddrPort) *stunResponder {
	t.Helper()
	conn, err := net.ListenUDP("udp", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatalf("listening for STUN: %v", err)
	}
	responder := &stunResponder{conn: conn, mode: mode, mapped: mapped, done: make(chan struct{})}
	responder.wg.Add(1)
	go func() {
		defer responder.wg.Done()
		responder.serve()
	}()
	t.Cleanup(func() {
		close(responder.done)
		_ = conn.Close()
		responder.wg.Wait()
	})
	return responder
}

func (r *stunResponder) endpoint() netip.AddrPort {
	return r.conn.LocalAddr().(*net.UDPAddr).AddrPort()
}

func (r *stunResponder) serve() {
	buffer := make([]byte, 1500)
	for {
		if err := r.conn.SetReadDeadline(time.Now().Add(testTimeout)); err != nil {
			return
		}
		n, from, err := r.conn.ReadFrom(buffer)
		if err != nil {
			select {
			case <-r.done:
				return
			default:
				continue
			}
		}
		request := buffer[:n]
		if len(request) < headerBytes || binary.BigEndian.Uint16(request[0:2]) != messageTypeBindingRequest {
			continue
		}
		var transactionID [transactionIDBytes]byte
		copy(transactionID[:], request[8:headerBytes])

		mapped := r.mapped
		if r.mode == respondObserved {
			mapped = from.(*net.UDPAddr).AddrPort()
		}
		switch r.mode {
		case respondSilent:
		case respondError:
			_, _ = r.conn.WriteTo(encodeBindingError(transactionID, 401, "Unauthorized"), from)
		case respondMappedOnly:
			_, _ = r.conn.WriteTo(encodeBindingSuccess(transactionID, mapped, false), from)
		case respondForeignFirst:
			foreign := transactionID
			foreign[0] ^= 0xff
			_, _ = r.conn.WriteTo(encodeBindingSuccess(foreign, mapped, true), from)
			_, _ = r.conn.WriteTo(encodeBindingSuccess(transactionID, mapped, true), from)
		case respondCorrupt:
			response := encodeBindingSuccess(transactionID, mapped, true)
			binary.BigEndian.PutUint16(response[2:4], 0x7ffc)
			_, _ = r.conn.WriteTo(response, from)
		default:
			_, _ = r.conn.WriteTo(encodeBindingSuccess(transactionID, mapped, true), from)
		}
	}
}

// encodeBindingSuccess builds a binding success response with one mapped
// address attribute, XOR-obfuscated when requested.
func encodeBindingSuccess(transactionID [transactionIDBytes]byte, mapped netip.AddrPort, obfuscated bool) []byte {
	address := mapped.Addr().Unmap()
	family := familyIPv4
	var addressBytes []byte
	if address.Is6() {
		family = familyIPv6
		sixteen := address.As16()
		addressBytes = sixteen[:]
	} else {
		four := address.As4()
		addressBytes = four[:]
	}

	value := make([]byte, 4+len(addressBytes))
	value[1] = family
	encoded := []byte{0x21, 0x12, 0xA4, 0x42}
	if family == familyIPv6 {
		encoded = append(encoded, transactionID[:]...)
	}
	if !obfuscated {
		encoded = make([]byte, len(encoded))
	}
	for i, b := range addressBytes {
		value[4+i] = b ^ encoded[i]
	}
	port := mapped.Port()
	if obfuscated {
		port ^= uint16(magicCookie >> 16)
	}
	binary.BigEndian.PutUint16(value[2:4], port)

	attribute := make([]byte, 4, 4+len(value))
	binary.BigEndian.PutUint16(attribute[0:2], attributeXORMappedAddress)
	if !obfuscated {
		binary.BigEndian.PutUint16(attribute[0:2], attributeMappedAddress)
	}
	binary.BigEndian.PutUint16(attribute[2:4], uint16(len(value)))
	attribute = append(attribute, value...)
	for len(attribute)%4 != 0 {
		attribute = append(attribute, 0)
	}

	response := make([]byte, headerBytes, headerBytes+len(attribute))
	binary.BigEndian.PutUint16(response[0:2], messageTypeBindingSuccess)
	binary.BigEndian.PutUint16(response[2:4], uint16(len(attribute)))
	binary.BigEndian.PutUint32(response[4:8], magicCookie)
	copy(response[8:headerBytes], transactionID[:])
	return append(response, attribute...)
}

// encodeBindingError builds a binding error response with an ERROR-CODE
// attribute.
func encodeBindingError(transactionID [transactionIDBytes]byte, code int, reason string) []byte {
	value := make([]byte, 4, 4+len(reason))
	value[2] = byte(code / 100)
	value[3] = byte(code % 100)
	value = append(value, reason...)

	attribute := make([]byte, 4, 4+len(value))
	binary.BigEndian.PutUint16(attribute[0:2], attributeErrorCode)
	binary.BigEndian.PutUint16(attribute[2:4], uint16(len(value)))
	attribute = append(attribute, value...)
	for len(attribute)%4 != 0 {
		attribute = append(attribute, 0)
	}

	response := make([]byte, headerBytes, headerBytes+len(attribute))
	binary.BigEndian.PutUint16(response[0:2], messageTypeBindingError)
	binary.BigEndian.PutUint16(response[2:4], uint16(len(attribute)))
	binary.BigEndian.PutUint32(response[4:8], magicCookie)
	copy(response[8:headerBytes], transactionID[:])
	return append(response, attribute...)
}

// TestBindingLearnsObservedMapping covers the ordinary exchange: the mapping
// the endpoint reports is the socket's own address here, and the probe reports
// it with a measured round-trip time.
func TestBindingLearnsObservedMapping(t *testing.T) {
	socket := newTestSocket(t)
	responder := startResponder(t, respondObserved, netip.AddrPort{})

	client, err := New(socket, responder.endpoint(), Config{})
	if err != nil {
		t.Fatalf("creating client: %v", err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), testTimeout)
	defer cancel()
	result, err := client.Binding(ctx)
	if err != nil {
		t.Fatalf("binding: %v", err)
	}
	if want := socket.addr(t); result.Mapped != want {
		t.Fatalf("mapped = %s, want the local socket address %s", result.Mapped, want)
	}
	if result.RTT <= 0 {
		t.Fatalf("rtt = %s, want a positive measurement", result.RTT)
	}
}

// TestBindingReportsNATedMapping covers the translated case: the endpoint
// reports an address that is not this socket's, which is exactly the
// information a peer needs to punch toward.
func TestBindingReportsNATedMapping(t *testing.T) {
	cases := map[string]netip.AddrPort{
		"ipv4": netip.MustParseAddrPort("203.0.113.7:41234"),
		"ipv6": netip.MustParseAddrPort("[2001:db8::7]:41234"),
	}
	for name, mapped := range cases {
		t.Run(name, func(t *testing.T) {
			socket := newTestSocket(t)
			responder := startResponder(t, respondFixed, mapped)
			client, err := New(socket, responder.endpoint(), Config{})
			if err != nil {
				t.Fatalf("creating client: %v", err)
			}
			ctx, cancel := context.WithTimeout(context.Background(), testTimeout)
			defer cancel()
			result, err := client.Binding(ctx)
			if err != nil {
				t.Fatalf("binding: %v", err)
			}
			if result.Mapped != mapped {
				t.Fatalf("mapped = %s, want %s", result.Mapped, mapped)
			}
		})
	}
}

// TestBindingAcceptsMappedAddressFallback covers the deprecated attribute a
// conventional STUN server may send instead of the XOR form.
func TestBindingAcceptsMappedAddressFallback(t *testing.T) {
	socket := newTestSocket(t)
	mapped := netip.MustParseAddrPort("198.51.100.4:5000")
	responder := startResponder(t, respondMappedOnly, mapped)

	client, err := New(socket, responder.endpoint(), Config{})
	if err != nil {
		t.Fatalf("creating client: %v", err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), testTimeout)
	defer cancel()
	result, err := client.Binding(ctx)
	if err != nil {
		t.Fatalf("binding: %v", err)
	}
	if result.Mapped != mapped {
		t.Fatalf("mapped = %s, want %s", result.Mapped, mapped)
	}
}

// TestBindingRetriesUntilDeadline covers an endpoint that never answers: the
// probe gives up after its attempts instead of blocking, and the refresh timer
// can run again.
func TestBindingRetriesUntilDeadline(t *testing.T) {
	socket := newTestSocket(t)
	responder := startResponder(t, respondSilent, netip.AddrPort{})

	client, err := New(socket, responder.endpoint(), Config{Attempts: 2, Timeout: 40 * time.Millisecond})
	if err != nil {
		t.Fatalf("creating client: %v", err)
	}
	startedAt := time.Now()
	_, err = client.Binding(context.Background())
	elapsed := time.Since(startedAt)
	if err == nil {
		t.Fatal("binding succeeded without a responder")
	}
	if !strings.Contains(err.Error(), "after 2 attempts") {
		t.Fatalf("error = %v, want the attempt count", err)
	}
	if elapsed > time.Second {
		t.Fatalf("probe took %s, want it to respect its own deadlines", elapsed)
	}
}

// TestBindingHonorsContextCancellation covers the shutdown path: a cancelled
// caller is released immediately and sees its own context error, not a probe
// timeout.
func TestBindingHonorsContextCancellation(t *testing.T) {
	socket := newTestSocket(t)
	responder := startResponder(t, respondSilent, netip.AddrPort{})

	client, err := New(socket, responder.endpoint(), Config{Attempts: 5, Timeout: time.Second})
	if err != nil {
		t.Fatalf("creating client: %v", err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Millisecond)
	defer cancel()
	startedAt := time.Now()
	if _, err := client.Binding(ctx); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("error = %v, want context.DeadlineExceeded", err)
	}
	if elapsed := time.Since(startedAt); elapsed > time.Second {
		t.Fatalf("cancellation took %s", elapsed)
	}
}

// TestBindingSurfacesResponderError covers a STUN endpoint that refuses the
// request: its code and reason reach the caller instead of being retried as a
// lost datagram.
func TestBindingSurfacesResponderError(t *testing.T) {
	socket := newTestSocket(t)
	responder := startResponder(t, respondError, netip.AddrPort{})

	client, err := New(socket, responder.endpoint(), Config{Attempts: 3, Timeout: testTimeout})
	if err != nil {
		t.Fatalf("creating client: %v", err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), testTimeout)
	defer cancel()
	_, err = client.Binding(ctx)
	var responderErr bindingError
	if !errors.As(err, &responderErr) {
		t.Fatalf("error = %v, want a binding error", err)
	}
	if responderErr.Code != 401 || responderErr.Reason != "Unauthorized" {
		t.Fatalf("error = %+v, want 401 Unauthorized", responderErr)
	}
}

// TestBindingSkipsForeignTransactions covers the shared socket: replies for
// other transactions arrive on the same port and must be ignored rather than
// decoded as this probe's answer.
func TestBindingSkipsForeignTransactions(t *testing.T) {
	socket := newTestSocket(t)
	mapped := netip.MustParseAddrPort("203.0.113.9:6000")
	responder := startResponder(t, respondForeignFirst, mapped)

	client, err := New(socket, responder.endpoint(), Config{})
	if err != nil {
		t.Fatalf("creating client: %v", err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), testTimeout)
	defer cancel()
	result, err := client.Binding(ctx)
	if err != nil {
		t.Fatalf("binding: %v", err)
	}
	if result.Mapped != mapped {
		t.Fatalf("mapped = %s, want %s", result.Mapped, mapped)
	}
}

// TestBindingRejectsMalformedResponse covers a responder whose body length
// overruns the datagram: the probe fails as malformed instead of retrying a
// responder that cannot answer correctly.
func TestBindingRejectsMalformedResponse(t *testing.T) {
	socket := newTestSocket(t)
	responder := startResponder(t, respondCorrupt, netip.MustParseAddrPort("203.0.113.9:6000"))

	client, err := New(socket, responder.endpoint(), Config{Attempts: 3, Timeout: testTimeout})
	if err != nil {
		t.Fatalf("creating client: %v", err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), testTimeout)
	defer cancel()
	if _, err := client.Binding(ctx); !errors.Is(err, ErrMalformedResponse) {
		t.Fatalf("error = %v, want ErrMalformedResponse", err)
	}
}

// TestNewRejectsUnusableEndpoint covers the construction contract: probing a
// zero port or nothing at all cannot produce a mapping.
func TestNewRejectsUnusableEndpoint(t *testing.T) {
	socket := newTestSocket(t)
	if _, err := New(nil, netip.MustParseAddrPort("127.0.0.1:3478"), Config{}); err == nil {
		t.Fatal("a client without a socket was accepted")
	}
	if _, err := New(socket, netip.AddrPort{}, Config{}); err == nil {
		t.Fatal("a client without an endpoint was accepted")
	}
}
