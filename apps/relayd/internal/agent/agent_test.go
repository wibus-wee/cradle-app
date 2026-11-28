package agent

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"

	"github.com/cradle/relayd/internal/fabricwire"
)

// TestNodePipeCopiesEnvelopesVerbatimBothWays covers the Node topology: one
// pipe multiplexing two links, envelopes unchanged in both directions, and
// per-link order preserved while the links interleave.
func TestNodePipeCopiesEnvelopesVerbatimBothWays(t *testing.T) {
	addr := startAgent(t, Config{})
	relay := newFakeRelay(t)
	ipc := dialIPC(t, addr)
	ipc.authenticate(nodeAuth(relay.url(), map[string]string{"X-Cradle-Fabric-Proof": "proof-value"}))
	ws := relay.nextConn(t)

	request := relay.request(t, 0)
	if request.path != "/v1/ws/nodes" {
		t.Fatalf("relay path = %q, want /v1/ws/nodes", request.path)
	}
	if got := request.header.Get("X-Cradle-Fabric-Proof"); got != "proof-value" {
		t.Fatalf("forwarded proof header = %q", got)
	}

	first := testEnvelope(t, "fab-a", "node-a", "link-one", "stream-a", []byte("first"))
	other := testEnvelope(t, "fab-a", "node-a", "link-two", "stream-b", []byte("other"))
	second := testEnvelope(t, "fab-a", "node-a", "link-one", "stream-a", []byte("second"))
	sent := [][]byte{first, other, second}
	for _, frame := range sent {
		ipc.send(frame)
	}
	for i, want := range sent {
		if got := readRelayFrame(t, ws); !bytes.Equal(got, want) {
			t.Fatalf("relay frame %d = %x, want %x", i, got, want)
		}
	}

	back := testEnvelope(t, "fab-a", "node-a", "link-two", "stream-b", []byte("back"))
	writeRelayFrame(t, ws, back)
	if got := ipc.expect(); !bytes.Equal(got, back) {
		t.Fatalf("ipc frame = %x, want %x", got, back)
	}
}

// TestControllerPipeUsesEscapedLinkPathAndForwardsHeaders covers the
// Controller topology: one pipe per link, the link id path-escaped in the
// relay URL, and the signed headers forwarded on the upgrade.
func TestControllerPipeUsesEscapedLinkPathAndForwardsHeaders(t *testing.T) {
	const linkID = "link a/b"
	addr := startAgent(t, Config{})
	relay := newFakeRelay(t)
	ipc := dialIPC(t, addr)
	ipc.authenticate(controllerAuth(relay.url(), linkID, map[string]string{
		"X-Cradle-Fabric-Certificate": "certificate-value",
		"X-Cradle-Fabric-Proof":       "proof-value",
	}))
	ws := relay.nextConn(t)

	request := relay.request(t, 0)
	if request.path != "/v1/ws/controllers/"+linkID {
		t.Fatalf("relay path = %q, want the escaped link id", request.path)
	}
	if !strings.Contains(request.requestURI, "/v1/ws/controllers/link%20a%2Fb") {
		t.Fatalf("relay request target = %q, want the path-escaped link id", request.requestURI)
	}
	if got := request.header.Get("X-Cradle-Fabric-Certificate"); got != "certificate-value" {
		t.Fatalf("forwarded certificate header = %q", got)
	}
	if got := request.header.Get("X-Cradle-Fabric-Proof"); got != "proof-value" {
		t.Fatalf("forwarded proof header = %q", got)
	}

	outbound := testEnvelope(t, "fab-a", "node-a", linkID, "stream-a", []byte("request"))
	ipc.send(outbound)
	if got := readRelayFrame(t, ws); !bytes.Equal(got, outbound) {
		t.Fatalf("relay frame = %x, want %x", got, outbound)
	}

	inbound := testEnvelope(t, "fab-a", "node-a", linkID, "stream-a", []byte("response"))
	writeRelayFrame(t, ws, inbound)
	if got := ipc.expect(); !bytes.Equal(got, inbound) {
		t.Fatalf("ipc frame = %x, want %x", got, inbound)
	}
}

// TestWrongTokenClosesWithoutReply covers the fallback contract: a wrong token
// is indistinguishable from an absent agent.
func TestWrongTokenClosesWithoutReply(t *testing.T) {
	relay := newFakeRelay(t)
	addr := startAgent(t, Config{})
	auth := nodeAuth(relay.url(), nil)
	auth.Token = "wrong-token"

	ipc := dialIPC(t, addr)
	ipc.authenticate(auth)
	ipc.expectClosed()

	if count := relay.requestCount(); count != 0 {
		t.Fatalf("relay saw %d upgrades after a rejected token", count)
	}
}

// TestUnusableAuthFrameClosesWithoutReply covers every authentication
// rejection the contract defines: no error frame, no upgrade, just a close.
func TestUnusableAuthFrameClosesWithoutReply(t *testing.T) {
	relay := newFakeRelay(t)
	addr := startAgent(t, Config{})

	withRole := func(role string) authFrame {
		auth := nodeAuth(relay.url(), nil)
		auth.Role = role
		return auth
	}
	cases := map[string][]byte{
		"unsupported version": mustJSON(t, func() authFrame {
			auth := nodeAuth(relay.url(), nil)
			auth.Version = protocolVersion + 1
			return auth
		}()),
		"unknown role":   mustJSON(t, withRole("peer")),
		"missing fabric": mustJSON(t, func() authFrame { auth := nodeAuth(relay.url(), nil); auth.FabricID = ""; return auth }()),
		"missing node":   mustJSON(t, func() authFrame { auth := nodeAuth(relay.url(), nil); auth.NodeID = ""; return auth }()),
		"missing relay":  mustJSON(t, func() authFrame { auth := nodeAuth("", nil); return auth }()),
		"controller without link": mustJSON(t, func() authFrame {
			auth := controllerAuth(relay.url(), "", nil)
			return auth
		}()),
		"malformed json": []byte("not json at all"),
		"empty frame":    {},
	}
	for name, body := range cases {
		t.Run(name, func(t *testing.T) {
			ipc := dialIPC(t, addr)
			if len(body) > 0 {
				ipc.send(body)
			} else {
				// A zero-length frame, which the contract closes on.
				ipc.writeRaw([]byte{0, 0, 0, 0})
			}
			ipc.expectClosed()
		})
	}
	if count := relay.requestCount(); count != 0 {
		t.Fatalf("relay saw %d upgrades for rejected authentication frames", count)
	}
}

// TestRouteMismatchClosesThePipe covers route enforcement: an envelope whose
// route contradicts the authenticated role ends the pipe in both directions.
func TestRouteMismatchClosesThePipe(t *testing.T) {
	cases := map[string]struct {
		auth     func(relayURL string) authFrame
		envelope func(t *testing.T) []byte
	}{
		"node pipe, other fabric": {
			auth:     func(relayURL string) authFrame { return nodeAuth(relayURL, nil) },
			envelope: func(t *testing.T) []byte { return testEnvelope(t, "fab-b", "node-a", "link-one", "s", []byte("x")) },
		},
		"node pipe, other node": {
			auth:     func(relayURL string) authFrame { return nodeAuth(relayURL, nil) },
			envelope: func(t *testing.T) []byte { return testEnvelope(t, "fab-a", "node-b", "link-one", "s", []byte("x")) },
		},
		"controller pipe, other link": {
			auth:     func(relayURL string) authFrame { return controllerAuth(relayURL, "link-one", nil) },
			envelope: func(t *testing.T) []byte { return testEnvelope(t, "fab-a", "node-a", "link-two", "s", []byte("x")) },
		},
	}
	for name, tc := range cases {
		t.Run(name, func(t *testing.T) {
			addr := startAgent(t, Config{})
			relay := newFakeRelay(t)
			ipc := dialIPC(t, addr)
			ipc.authenticate(tc.auth(relay.url()))
			ws := relay.nextConn(t)

			ipc.send(tc.envelope(t))
			ipc.expectClosed()

			ctx, cancel := context.WithTimeout(context.Background(), testTimeout)
			defer cancel()
			if _, _, err := ws.Read(ctx); err == nil {
				t.Fatal("relay socket stayed open after a route mismatch")
			}
		})
	}
}

// TestFrameBoundsAreEnforced covers both ends of the length contract: zero and
// above the cap close the pipe, and a frame at exactly the cap is carried.
func TestFrameBoundsAreEnforced(t *testing.T) {
	addr := startAgent(t, Config{})

	empty := dialIPC(t, addr)
	empty.writeRaw([]byte{0, 0, 0, 0})
	empty.expectClosed()

	oversized := dialIPC(t, addr)
	var header [LengthPrefixBytes]byte
	binary.BigEndian.PutUint32(header[:], uint32(MaxFrameBytes+1))
	oversized.writeRaw(header[:])
	oversized.expectClosed()

	// A frame at exactly the cap must still be forwarded unchanged.
	relay := newFakeRelay(t)
	ipc := dialIPC(t, addr)
	ipc.authenticate(nodeAuth(relay.url(), nil))
	ws := relay.nextConn(t)

	const identifiers = len("fab-a") + len("node-a") + len("link-a") + len("s")
	payload := make([]byte, MaxFrameBytes-fabricwire.HeaderBytes-identifiers)
	envelope := testEnvelope(t, "fab-a", "node-a", "link-a", "s", payload)
	if len(envelope) != MaxFrameBytes {
		t.Fatalf("envelope is %d bytes, want exactly %d", len(envelope), MaxFrameBytes)
	}
	ipc.send(envelope)
	if got := readRelayFrame(t, ws); !bytes.Equal(got, envelope) {
		t.Fatalf("relay frame differs from the frame at the cap (%d bytes)", len(got))
	}
}

// TestHealthProbeSharesTheListener covers discovery-time supervision: GET
// /healthz answers on the same port as a live pipe, other paths 404, and the
// pipe keeps working across probes.
func TestHealthProbeSharesTheListener(t *testing.T) {
	addr := startAgent(t, Config{})
	relay := newFakeRelay(t)
	ipc := dialIPC(t, addr)
	ipc.authenticate(nodeAuth(relay.url(), nil))
	ws := relay.nextConn(t)

	ipc.send(testEnvelope(t, "fab-a", "node-a", "link-one", "s", []byte("first")))
	readRelayFrame(t, ws)

	healthy := probe(t, addr, "/healthz")
	if !strings.HasPrefix(healthy, "HTTP/1.1 200 OK\r\n") {
		t.Fatalf("healthz response = %q", healthy)
	}
	if !strings.Contains(healthy, "content-length: 2") || !strings.Contains(healthy, "connection: close") {
		t.Fatalf("healthz headers = %q", healthy)
	}
	if !strings.HasSuffix(healthy, "\r\n\r\nok") {
		t.Fatalf("healthz body = %q, want ok", healthy)
	}

	if missing := probe(t, addr, "/nope"); !strings.HasPrefix(missing, "HTTP/1.1 404 Not Found\r\n") {
		t.Fatalf("unknown path response = %q", missing)
	}

	ipc.send(testEnvelope(t, "fab-a", "node-a", "link-one", "s", []byte("second")))
	readRelayFrame(t, ws)
}

// TestBackpressureBlocksWithoutDropping covers flow control: with a relay that
// stops reading, the agent stops accepting IPC frames instead of dropping or
// disconnecting, and every frame survives once the relay reads again.
func TestBackpressureBlocksWithoutDropping(t *testing.T) {
	const (
		envelopeBound = 8
		total         = 128
	)
	recorder := &depthRecorder{}
	addr := startAgent(t, Config{
		MaxQueuedEnvelopes: envelopeBound,
		MaxQueuedBytes:     2 << 20,
		Metrics:            recorder,
	})
	relay := newFakeRelay(t)
	ipc := dialIPC(t, addr)
	ipc.authenticate(nodeAuth(relay.url(), nil))
	ws := relay.nextConn(t)

	// 16 MiB in total: far beyond the queue bound and any socket buffer, so a
	// stalled relay cannot absorb the stream without the agent blocking its
	// producer.
	payload := make([]byte, 128<<10)
	frames := make([][]byte, total)
	for i := range frames {
		binary.BigEndian.PutUint32(payload, uint32(i))
		frames[i] = testEnvelope(t, "fab-a", "node-a", "link-a", "stream-a", payload)
	}

	type writeResult struct {
		written int
		err     error
	}
	written := make(chan writeResult, 1)
	go func() {
		for i, frame := range frames {
			if err := ipc.conn.SetWriteDeadline(time.Now().Add(testTimeout)); err != nil {
				written <- writeResult{written: i, err: err}
				return
			}
			if _, err := ipc.conn.Write(encodeFrame(frame)); err != nil {
				written <- writeResult{written: i, err: err}
				return
			}
		}
		written <- writeResult{written: total}
	}()

	// The data budget holds at most envelopeBound-1 envelopes because control
	// traffic reserves one slot; reaching it means the agent stopped reading.
	dataBound := envelopeBound - envelopeBound/8
	waitFor(t, "queue saturation", func() bool {
		_, peak, _, _, _ := recorder.stats()
		return peak >= dataBound
	})

	select {
	case result := <-written:
		t.Fatalf("agent drained %d of %d frames without backpressure (err %v)", result.written, total, result.err)
	case <-time.After(100 * time.Millisecond):
	}

	drained := make(chan error, 1)
	go func() {
		for i := 0; i < total; i++ {
			ctx, cancel := context.WithTimeout(context.Background(), testTimeout)
			messageType, data, err := ws.Read(ctx)
			cancel()
			if err != nil {
				drained <- fmt.Errorf("relay frame %d: %w", i, err)
				return
			}
			if messageType != websocket.MessageBinary {
				drained <- fmt.Errorf("relay frame %d: message type %v", i, messageType)
				return
			}
			envelope, err := fabricwire.ParseEnvelope(data, MaxFrameBytes)
			if err != nil {
				drained <- fmt.Errorf("relay frame %d: %w", i, err)
				return
			}
			if binary.BigEndian.Uint32(envelope.Payload) != uint32(i) {
				drained <- fmt.Errorf("relay frame %d carries frame %d", i, binary.BigEndian.Uint32(envelope.Payload))
				return
			}
		}
		drained <- nil
	}()

	select {
	case result := <-written:
		if result.err != nil {
			live, peak, enqueued, dequeued, blocked := recorder.stats()
			t.Fatalf("writer failed after %d of %d frames (live %d, peak %d, enqueued %d, dequeued %d, blocked %d): %v",
				result.written, total, live, peak, enqueued, dequeued, blocked, result.err)
		}
		if result.written != total {
			t.Fatalf("writer finished with %d of %d frames", result.written, total)
		}
	case <-time.After(testTimeout):
		t.Fatal("writer did not resume once the relay read again")
	}
	select {
	case err := <-drained:
		if err != nil {
			t.Fatalf("relay drain: %v", err)
		}
	case <-time.After(testTimeout):
		t.Fatal("relay did not receive every frame")
	}

	waitFor(t, "queue drain", func() bool {
		live, _, enqueued, dequeued, _ := recorder.stats()
		return live == 0 && enqueued == total && dequeued == total
	})
	_, peak, _, _, blocked := recorder.stats()
	if peak > envelopeBound {
		t.Fatalf("queue held %d envelopes, above the bound of %d", peak, envelopeBound)
	}
	if blocked == 0 {
		t.Fatal("agent never blocked a producer while the relay was stalled")
	}
}

// TestServeClosesPipesOnShutdown covers graceful shutdown: cancellation closes
// every live pipe and Serve returns cleanly.
func TestServeClosesPipesOnShutdown(t *testing.T) {
	runner, err := New(Config{Token: []byte(testToken), Logger: slog.New(slog.NewTextHandler(io.Discard, nil))})
	if err != nil {
		t.Fatalf("creating agent: %v", err)
	}
	listener, err := Listen()
	if err != nil {
		t.Fatalf("listening: %v", err)
	}
	relay := newFakeRelay(t)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	served := make(chan error, 1)
	go func() { served <- runner.Serve(ctx, listener) }()

	ipc := dialIPC(t, listener.Addr().String())
	ipc.authenticate(nodeAuth(relay.url(), nil))
	relay.nextConn(t)
	ipc.send(testEnvelope(t, "fab-a", "node-a", "link-one", "s", []byte("live")))

	cancel()
	ipc.expectClosed()
	select {
	case err := <-served:
		if err != nil {
			t.Fatalf("serve: %v", err)
		}
	case <-time.After(testTimeout):
		t.Fatal("serve did not return after shutdown")
	}
}

// mustJSON encodes an authentication frame for a test case.
func mustJSON(t *testing.T, value any) []byte {
	t.Helper()
	body, err := json.Marshal(value)
	if err != nil {
		t.Fatalf("encoding authentication frame: %v", err)
	}
	return body
}

// waitFor polls condition until it holds or the test deadline expires.
func waitFor(t *testing.T, what string, condition func() bool) {
	t.Helper()
	deadline := time.Now().Add(testTimeout)
	for !condition() {
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for %s", what)
		}
		time.Sleep(time.Millisecond)
	}
}
