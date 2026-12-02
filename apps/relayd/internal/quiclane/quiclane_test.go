package quiclane

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"net"
	"net/netip"
	"strings"
	"testing"
	"time"

	"github.com/cradle/relayd/internal/fabricwire"
	"github.com/cradle/relayd/internal/stunclient"
)

const testTimeout = 10 * time.Second

// testEndpoint is one agent's endpoint on its own loopback UDP socket. Every
// test uses real sockets because the properties under test — pinning, framing,
// ordering, and sharing the socket with STUN — are properties of the transport,
// not of a mock.
type testEndpoint struct {
	*Endpoint

	conn *net.UDPConn
}

func newTestEndpoint(t *testing.T) *testEndpoint {
	t.Helper()
	conn, err := net.ListenUDP("udp", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatalf("listening: %v", err)
	}
	identity, err := NewIdentity()
	if err != nil {
		t.Fatalf("generating identity: %v", err)
	}
	endpoint, err := NewEndpoint(conn, identity)
	if err != nil {
		t.Fatalf("creating endpoint: %v", err)
	}
	t.Cleanup(func() {
		_ = endpoint.Close()
		_ = conn.Close()
	})
	return &testEndpoint{Endpoint: endpoint, conn: conn}
}

// candidate is the ip:port another endpoint dials for this one.
func (e *testEndpoint) candidate() string { return e.conn.LocalAddr().String() }

// acceptLane starts an Accept call for peerKey and reports the result later.
func acceptLane(ctx context.Context, listener *Listener, peerKey string) <-chan acceptResult {
	results := make(chan acceptResult, 1)
	go func() {
		lane, err := listener.Accept(ctx, peerKey)
		results <- acceptResult{lane: lane, err: err}
	}()
	return results
}

type acceptResult struct {
	lane *Lane
	err  error
}

// dialConnected establishes a lane from one endpoint to the other and returns
// both of its ends.
//
// Dialing is retried because a rejected connection is indistinguishable from a
// not-yet-registered Accept call: the listener refuses a connection whose peer
// key nobody waits for, which is exactly what happens when the punch wins the
// race against the negotiation that announced it.
func dialConnected(t *testing.T, ctx context.Context, from, to *testEndpoint) (*Lane, *Lane) {
	t.Helper()
	listener, err := to.Listen()
	if err != nil {
		t.Fatalf("listening: %v", err)
	}
	accepted := acceptLane(ctx, listener, from.Key())
	var dialErr error
	for {
		lane, err := from.Dial(ctx, to.candidate(), to.Key())
		if err == nil {
			select {
			case result := <-accepted:
				if result.err != nil {
					t.Fatalf("accepting: %v", result.err)
				}
				t.Cleanup(func() {
					_ = lane.CloseWithError(nil)
					_ = result.lane.CloseWithError(nil)
				})
				return lane, result.lane
			case <-time.After(250 * time.Millisecond):
				// The dial won the race against the Accept registration, so the
				// listener refused this connection. The registration is in place
				// now; dial again and let this one go.
				_ = lane.CloseWithError(nil)
				continue
			case <-ctx.Done():
				t.Fatalf("accepting never returned: %v (dial error: %v)", ctx.Err(), dialErr)
			}
		}
		if ctx.Err() != nil {
			t.Fatalf("dialing %s: %v", to.candidate(), err)
		}
		dialErr = err
		time.Sleep(5 * time.Millisecond)
	}
}

// TestLaneCarriesFramesBothWays covers the transport's whole job: one stream,
// length-prefixed frames, byte-identical payloads, both directions.
func TestLaneCarriesFramesBothWays(t *testing.T) {
	server := newTestEndpoint(t)
	client := newTestEndpoint(t)
	ctx, cancel := context.WithTimeout(context.Background(), testTimeout)
	defer cancel()

	initiator, accepted := dialConnected(t, ctx, client, server)
	if initiator.PeerKey() != server.Key() {
		t.Fatalf("initiator peer key = %s, want %s", initiator.PeerKey(), server.Key())
	}
	if accepted.PeerKey() != client.Key() {
		t.Fatalf("accepted peer key = %s, want %s", accepted.PeerKey(), client.Key())
	}

	outbound := [][]byte{
		[]byte("first frame"),
		[]byte("second frame with a different length"),
		{0x00, 0xff, 0x7f, 0x80},
	}
	for _, frame := range outbound {
		if err := initiator.Send(frame); err != nil {
			t.Fatalf("sending %q: %v", frame, err)
		}
	}
	for i, want := range outbound {
		got, err := accepted.Receive(ctx)
		if err != nil {
			t.Fatalf("receiving frame %d: %v", i, err)
		}
		if !bytes.Equal(got, want) {
			t.Fatalf("frame %d = %x, want %x", i, got, want)
		}
	}

	reply := []byte("reply")
	if err := accepted.Send(reply); err != nil {
		t.Fatalf("sending reply: %v", err)
	}
	got, err := initiator.Receive(ctx)
	if err != nil {
		t.Fatalf("receiving reply: %v", err)
	}
	if !bytes.Equal(got, reply) {
		t.Fatalf("reply = %x, want %x", got, reply)
	}
}

// TestDialFailsOnWrongPinnedKey covers the pin: a certificate whose key is not
// the advertised one must fail the handshake, so the path is abandoned without
// the link ever noticing.
func TestDialFailsOnWrongPinnedKey(t *testing.T) {
	server := newTestEndpoint(t)
	client := newTestEndpoint(t)
	impostor, err := NewIdentity()
	if err != nil {
		t.Fatalf("generating identity: %v", err)
	}
	listener, err := server.Listen()
	if err != nil {
		t.Fatalf("listening: %v", err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), testTimeout)
	defer cancel()

	waitCtx, waitCancel := context.WithTimeout(ctx, 300*time.Millisecond)
	defer waitCancel()
	accepted := acceptLane(waitCtx, listener, client.Key())

	_, dialErr := client.Dial(ctx, server.candidate(), impostor.Key())
	if dialErr == nil {
		t.Fatal("dial succeeded against a key the server does not hold")
	}
	if !strings.Contains(dialErr.Error(), "does not match") {
		t.Fatalf("dial error = %v, want a pin mismatch", dialErr)
	}
	// The handshake never completed, so the waiting Accept call gets nothing.
	result := <-accepted
	if result.err == nil {
		_ = result.lane.CloseWithError(nil)
		t.Fatal("a mismatched handshake produced a lane")
	}
}

// TestAcceptRefusesUnnegotiatedPeerKey covers the other half of the pin: a
// listener only hands over a lane whose certificate key an Accept call is
// waiting for, so a connection from an unexpected peer never becomes a link.
func TestAcceptRefusesUnnegotiatedPeerKey(t *testing.T) {
	server := newTestEndpoint(t)
	client := newTestEndpoint(t)
	impostor, err := NewIdentity()
	if err != nil {
		t.Fatalf("generating identity: %v", err)
	}
	listener, err := server.Listen()
	if err != nil {
		t.Fatalf("listening: %v", err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), testTimeout)
	defer cancel()

	// Wait for a key the client will never present.
	waitCtx, waitCancel := context.WithTimeout(ctx, 300*time.Millisecond)
	defer waitCancel()
	accepted := acceptLane(waitCtx, listener, impostor.Key())

	lane, err := client.Dial(ctx, server.candidate(), server.Key())
	if err != nil {
		t.Fatalf("dialing: %v", err)
	}
	t.Cleanup(func() { _ = lane.CloseWithError(nil) })

	result := <-accepted
	if result.err == nil {
		_ = result.lane.CloseWithError(nil)
		t.Fatal("an unexpected peer was accepted")
	}
	if !errors.Is(result.err, context.DeadlineExceeded) {
		t.Fatalf("accept error = %v, want the wait to expire", result.err)
	}

	// The refused connection is unusable: the listener aborted it instead of
	// leaving a half-open path to the wrong link.
	if err := lane.Send([]byte("too late")); err != nil {
		return
	}
	receiveCtx, receiveCancel := context.WithTimeout(ctx, 5*time.Second)
	defer receiveCancel()
	if _, err := lane.Receive(receiveCtx); err == nil {
		t.Fatal("the refused lane still delivered frames")
	}
}

// TestOversizedFrameIsRejected covers the frame cap in Send, and that a
// rejected frame leaves the lane usable: an oversized frame is a caller bug,
// not a path failure.
func TestOversizedFrameIsRejected(t *testing.T) {
	server := newTestEndpoint(t)
	client := newTestEndpoint(t)
	ctx, cancel := context.WithTimeout(context.Background(), testTimeout)
	defer cancel()
	initiator, accepted := dialConnected(t, ctx, client, server)

	oversized := make([]byte, fabricwire.MaxFrameBytes+1)
	if err := initiator.Send(oversized); err == nil {
		t.Fatal("an oversized frame was accepted")
	}
	if err := initiator.Send(nil); err == nil {
		t.Fatal("an empty frame was accepted")
	}
	if err := initiator.Err(); err != nil {
		t.Fatalf("lane died on a rejected frame: %v", err)
	}

	frame := []byte("after the rejection")
	if err := initiator.Send(frame); err != nil {
		t.Fatalf("sending after a rejection: %v", err)
	}
	got, err := accepted.Receive(ctx)
	if err != nil {
		t.Fatalf("receiving after a rejection: %v", err)
	}
	if !bytes.Equal(got, frame) {
		t.Fatalf("frame = %x, want %x", got, frame)
	}
}

// TestPeerCloseSurfacesAsReceiveError covers death detection: a peer that
// closes the lane ends the caller's Receive with the peer's reason, and sending
// on the dead lane fails instead of silently buffering.
func TestPeerCloseSurfacesAsReceiveError(t *testing.T) {
	server := newTestEndpoint(t)
	client := newTestEndpoint(t)
	ctx, cancel := context.WithTimeout(context.Background(), testTimeout)
	defer cancel()
	initiator, accepted := dialConnected(t, ctx, client, server)

	if err := accepted.CloseWithError(errors.New("test teardown")); err != nil {
		t.Fatalf("closing: %v", err)
	}
	_, err := initiator.Receive(ctx)
	if err == nil {
		t.Fatal("receive succeeded after the peer closed the lane")
	}
	if !strings.Contains(err.Error(), "test teardown") {
		t.Fatalf("receive error = %v, want the peer's reason", err)
	}
	if err := initiator.Send([]byte("after close")); err == nil {
		t.Fatal("send succeeded on a dead lane")
	}
	if err := initiator.Err(); err == nil {
		t.Fatal("a dead lane reported no error")
	}
}

// TestSTUNProbeSharesTheSocketWithALiveLane covers the shared-socket
// arrangement the agent relies on: while a lane is carrying frames, a STUN
// binding exchange on the same UDP socket still gets its answer, and the lane
// keeps working afterwards.
func TestSTUNProbeSharesTheSocketWithALiveLane(t *testing.T) {
	server := newTestEndpoint(t)
	client := newTestEndpoint(t)
	ctx, cancel := context.WithTimeout(context.Background(), testTimeout)
	defer cancel()
	initiator, accepted := dialConnected(t, ctx, client, server)

	if err := initiator.Send([]byte("before the probe")); err != nil {
		t.Fatalf("sending before the probe: %v", err)
	}
	if _, err := accepted.Receive(ctx); err != nil {
		t.Fatalf("receiving before the probe: %v", err)
	}

	responder := startSTUNResponder(t)
	prober, err := stunclient.New(client.Endpoint, responder.addr(), stunclient.Config{Attempts: 3, Timeout: 500 * time.Millisecond})
	if err != nil {
		t.Fatalf("creating STUN client: %v", err)
	}
	result, err := prober.Binding(ctx)
	if err != nil {
		t.Fatalf("STUN binding on the live lane's socket: %v", err)
	}
	want := netip.MustParseAddrPort(client.candidate())
	if result.Mapped != want {
		t.Fatalf("mapped = %s, want the shared socket address %s", result.Mapped, want)
	}

	// The probe must not have disturbed the transport: the same lane still
	// carries frames in both directions.
	if err := accepted.Send([]byte("after the probe")); err != nil {
		t.Fatalf("sending after the probe: %v", err)
	}
	got, err := initiator.Receive(ctx)
	if err != nil {
		t.Fatalf("receiving after the probe: %v", err)
	}
	if string(got) != "after the probe" {
		t.Fatalf("frame = %q, want %q", got, "after the probe")
	}
}

// stunResponder is a minimal RFC 5389 endpoint that reports the address it saw.
type stunResponder struct {
	conn *net.UDPConn
}

func startSTUNResponder(t *testing.T) *stunResponder {
	t.Helper()
	conn, err := net.ListenUDP("udp", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatalf("listening for STUN: %v", err)
	}
	responder := &stunResponder{conn: conn}
	done := make(chan struct{})
	go func() {
		buffer := make([]byte, 1500)
		for {
			if err := conn.SetReadDeadline(time.Now().Add(testTimeout)); err != nil {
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
			_, _ = conn.WriteTo(bindingSuccess(transactionID, from.(*net.UDPAddr).AddrPort()), from)
		}
	}()
	t.Cleanup(func() {
		close(done)
		_ = conn.Close()
	})
	return responder
}

func (r *stunResponder) addr() netip.AddrPort {
	return r.conn.LocalAddr().(*net.UDPAddr).AddrPort()
}

// bindingSuccess encodes a binding success response with one
// XOR-MAPPED-ADDRESS attribute. It is written from the contract rather than
// from the client's decoder so the two cannot agree on a mistake.
func bindingSuccess(transactionID [12]byte, mapped netip.AddrPort) []byte {
	address := mapped.Addr().Unmap().As4()
	value := make([]byte, 8)
	value[1] = 0x01
	binary.BigEndian.PutUint16(value[2:4], mapped.Port()^0x2112)
	cookie := []byte{0x21, 0x12, 0xA4, 0x42}
	for i, b := range address {
		value[4+i] = b ^ cookie[i]
	}
	response := make([]byte, 24, 24+len(value))
	binary.BigEndian.PutUint16(response[0:2], 0x0101)
	binary.BigEndian.PutUint16(response[2:4], uint16(4+len(value)))
	binary.BigEndian.PutUint32(response[4:8], 0x2112A442)
	copy(response[8:20], transactionID[:])
	binary.BigEndian.PutUint16(response[20:22], 0x0020)
	binary.BigEndian.PutUint16(response[22:24], uint16(len(value)))
	return append(response, value...)
}
