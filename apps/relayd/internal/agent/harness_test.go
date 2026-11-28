package agent

import (
	"bufio"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"

	"github.com/cradle/relayd/internal/fabricwire"
)

const (
	// testToken is the shared secret every authenticated pipe presents.
	testToken = "agent-test-token"
	// testTimeout bounds every test read so a stuck agent fails instead of
	// hanging the package.
	testTimeout = 5 * time.Second
)

// startAgent runs an agent on an ephemeral loopback port and returns its
// address. Zero Config fields select the production defaults.
func startAgent(t *testing.T, cfg Config) string {
	t.Helper()
	_, addr := startAgentWithConfig(t, cfg)
	return addr
}

// startAgentWithConfig is startAgent for tests that also need the running agent,
// for instance to observe or break its direct-path runtime.
func startAgentWithConfig(t *testing.T, cfg Config) (*Agent, string) {
	t.Helper()
	cfg.Token = []byte(testToken)
	if cfg.Logger == nil {
		cfg.Logger = slog.New(slog.NewTextHandler(io.Discard, nil))
	}
	runner, err := New(cfg)
	if err != nil {
		t.Fatalf("creating agent: %v", err)
	}
	listener, err := Listen()
	if err != nil {
		t.Fatalf("listening: %v", err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- runner.Serve(ctx, listener) }()
	t.Cleanup(func() {
		cancel()
		select {
		case err := <-done:
			if err != nil {
				t.Errorf("agent serve: %v", err)
			}
		case <-time.After(testTimeout):
			t.Error("agent did not shut down")
		}
	})
	return runner, listener.Addr().String()
}

// nodeAuth is the authentication frame a Node pipe carries.
func nodeAuth(relayURL string, headers map[string]string) authFrame {
	return authFrame{
		Version:  protocolVersion,
		Token:    testToken,
		Role:     roleNode,
		RelayURL: relayURL,
		FabricID: "fab-a",
		NodeID:   "node-a",
		Headers:  headers,
	}
}

// controllerAuth is the authentication frame a Controller pipe carries.
func controllerAuth(relayURL, linkID string, headers map[string]string) authFrame {
	auth := nodeAuth(relayURL, headers)
	auth.Role = roleController
	auth.LinkID = linkID
	return auth
}

// ipcClient drives one pipe the way the Cradle Server does.
type ipcClient struct {
	t    *testing.T
	conn net.Conn
	r    *bufio.Reader
}

// dialIPC connects to the agent and closes the socket when the test ends.
func dialIPC(t *testing.T, addr string) *ipcClient {
	t.Helper()
	conn, err := net.Dial("tcp", addr)
	if err != nil {
		t.Fatalf("dialing agent: %v", err)
	}
	t.Cleanup(func() { _ = conn.Close() })
	return &ipcClient{t: t, conn: conn, r: bufio.NewReader(conn)}
}

// authenticate sends the pipe's single JSON frame.
func (c *ipcClient) authenticate(auth authFrame) {
	c.t.Helper()
	c.sendJSON(auth)
}

// sendJSON writes one framed JSON body.
func (c *ipcClient) sendJSON(value any) {
	c.t.Helper()
	body, err := json.Marshal(value)
	if err != nil {
		c.t.Fatalf("encoding authentication frame: %v", err)
	}
	c.send(body)
}

// send writes one framed envelope.
func (c *ipcClient) send(envelope []byte) {
	c.t.Helper()
	c.writeRaw(encodeFrame(envelope))
}

// writeRaw writes already-framed bytes.
func (c *ipcClient) writeRaw(frame []byte) {
	c.t.Helper()
	if err := c.conn.SetWriteDeadline(time.Now().Add(testTimeout)); err != nil {
		c.t.Fatalf("setting write deadline: %v", err)
	}
	if _, err := c.conn.Write(frame); err != nil {
		c.t.Fatalf("writing frame: %v", err)
	}
}

// readWithin reads one frame body within timeout.
func (c *ipcClient) readWithin(timeout time.Duration) ([]byte, error) {
	if err := c.conn.SetReadDeadline(time.Now().Add(timeout)); err != nil {
		return nil, err
	}
	var header [LengthPrefixBytes]byte
	if _, err := io.ReadFull(c.r, header[:]); err != nil {
		return nil, err
	}
	body := make([]byte, binary.BigEndian.Uint32(header[:]))
	if _, err := io.ReadFull(c.r, body); err != nil {
		return nil, err
	}
	return body, nil
}

// expect reads one frame body.
func (c *ipcClient) expect() []byte {
	c.t.Helper()
	body, err := c.readWithin(testTimeout)
	if err != nil {
		c.t.Fatalf("reading frame: %v", err)
	}
	return body
}

// expectClosed asserts the agent closed the pipe without sending a frame.
func (c *ipcClient) expectClosed() {
	c.t.Helper()
	body, err := c.readWithin(testTimeout)
	if err == nil {
		c.t.Fatalf("pipe stayed open; read %x", body)
	}
	var timeout net.Error
	if errors.As(err, &timeout) && timeout.Timeout() {
		c.t.Fatalf("pipe stayed open: %v", err)
	}
}

// relayRequest records what a fake relayd saw on an upgrade.
type relayRequest struct {
	path       string
	requestURI string
	header     http.Header
}

// fakeRelay stands in for relayd: it records upgrade requests and hands the
// accepted socket to the test, which owns every read and write afterwards.
type fakeRelay struct {
	server *httptest.Server
	conns  chan *websocket.Conn

	mu       sync.Mutex
	requests []relayRequest
	accepted []*websocket.Conn
}

// newFakeRelay starts a relayd stand-in. Create it after startAgent so the
// cleanup order closes relay sockets before the agent stops.
func newFakeRelay(t *testing.T) *fakeRelay {
	t.Helper()
	relay := &fakeRelay{conns: make(chan *websocket.Conn, 4)}
	relay.server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		relay.mu.Lock()
		relay.requests = append(relay.requests, relayRequest{
			path: r.URL.Path, requestURI: r.RequestURI, header: r.Header.Clone(),
		})
		relay.mu.Unlock()
		ws, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		// The default read limit is 32 KiB; the agent forwards envelopes up to
		// its own 1 MiB cap.
		ws.SetReadLimit(MaxFrameBytes)
		relay.mu.Lock()
		relay.accepted = append(relay.accepted, ws)
		relay.mu.Unlock()
		relay.conns <- ws
	}))
	t.Cleanup(func() {
		relay.mu.Lock()
		for _, ws := range relay.accepted {
			_ = ws.CloseNow()
		}
		relay.mu.Unlock()
		relay.server.Close()
	})
	return relay
}

// url is the base relay URL an authentication frame should name.
func (r *fakeRelay) url() string { return r.server.URL }

// nextConn waits for the socket the agent dialed.
func (r *fakeRelay) nextConn(t *testing.T) *websocket.Conn {
	t.Helper()
	select {
	case ws := <-r.conns:
		return ws
	case <-time.After(testTimeout):
		t.Fatal("agent did not dial the relay")
		return nil
	}
}

// request returns the n-th recorded upgrade request.
func (r *fakeRelay) request(t *testing.T, n int) relayRequest {
	t.Helper()
	r.mu.Lock()
	defer r.mu.Unlock()
	if n >= len(r.requests) {
		t.Fatalf("relay saw %d upgrade requests, want at least %d", len(r.requests), n+1)
	}
	return r.requests[n]
}

// requestCount reports how many upgrades the relay saw.
func (r *fakeRelay) requestCount() int {
	r.mu.Lock()
	defer r.mu.Unlock()
	return len(r.requests)
}

// testEnvelope encodes one v3 data envelope with an explicit route.
func testEnvelope(t *testing.T, fabricID, nodeID, linkID, streamID string, payload []byte) []byte {
	t.Helper()
	frame, err := fabricwire.Encode(fabricwire.Envelope{
		Version:  fabricwire.ProtocolVersion,
		FabricID: fabricID,
		NodeID:   nodeID,
		LinkID:   linkID,
		StreamID: streamID,
		Seq:      1,
		Kind:     fabricwire.KindData,
		Priority: fabricwire.PriorityData,
		Payload:  payload,
	}, MaxFrameBytes)
	if err != nil {
		t.Fatalf("encoding envelope: %v", err)
	}
	return frame
}

// readRelayFrame reads one binary message from the agent's relay socket.
func readRelayFrame(t *testing.T, ws *websocket.Conn) []byte {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), testTimeout)
	defer cancel()
	messageType, data, err := ws.Read(ctx)
	if err != nil {
		t.Fatalf("reading relay frame: %v", err)
	}
	if messageType != websocket.MessageBinary {
		t.Fatalf("relay message type = %v, want binary", messageType)
	}
	return data
}

// writeRelayFrame writes one binary message on the agent's relay socket.
func writeRelayFrame(t *testing.T, ws *websocket.Conn, data []byte) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), testTimeout)
	defer cancel()
	if err := ws.Write(ctx, websocket.MessageBinary, data); err != nil {
		t.Fatalf("writing relay frame: %v", err)
	}
}

// probe sends one bare HTTP request on the shared loopback port and returns
// the raw response.
func probe(t *testing.T, addr, path string) string {
	t.Helper()
	conn, err := net.Dial("tcp", addr)
	if err != nil {
		t.Fatalf("dialing agent: %v", err)
	}
	defer conn.Close()
	if err := conn.SetDeadline(time.Now().Add(testTimeout)); err != nil {
		t.Fatalf("setting deadline: %v", err)
	}
	if _, err := fmt.Fprintf(conn, "GET %s HTTP/1.1\r\nhost: 127.0.0.1\r\n\r\n", path); err != nil {
		t.Fatalf("writing probe: %v", err)
	}
	response, err := io.ReadAll(conn)
	if err != nil && !errors.Is(err, io.EOF) {
		t.Fatalf("reading probe response: %v", err)
	}
	return string(response)
}

// depthRecorder is a fabricwire.QueueMetrics that tracks queue occupancy so a
// test can assert the agent blocks instead of dropping.
type depthRecorder struct {
	mu       sync.Mutex
	live     int
	peak     int
	enqueued int
	dequeued int
	blocked  int
}

// QueueEnqueued records one accepted envelope.
func (r *depthRecorder) QueueEnqueued(string, int64) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.live++
	r.enqueued++
	if r.live > r.peak {
		r.peak = r.live
	}
}

// QueueDequeued records one envelope handed to its socket.
func (r *depthRecorder) QueueDequeued(string, int64) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.live--
	r.dequeued++
}

// QueueBackpressure records one blocked producer.
func (r *depthRecorder) QueueBackpressure(string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.blocked++
}

// ObserveQueueWait satisfies the metrics surface; the test does not use it.
func (r *depthRecorder) ObserveQueueWait(string, time.Duration) {}

// stats returns a snapshot of the counters.
func (r *depthRecorder) stats() (live, peak, enqueued, dequeued, blocked int) {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.live, r.peak, r.enqueued, r.dequeued, r.blocked
}
