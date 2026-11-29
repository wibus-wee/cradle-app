package agent

// A mesh of real agents, driven through their IPC pipes the way Cradle Servers
// drive them, with a relayd stand-in between their WebSockets.
//
// The harness plays the three things the agents talk to:
//
//   - relayd, which forwards whole envelopes between the Node and Controller
//     sockets and counts what it forwards;
//   - the Cradle Servers, which carry path-control frames from one pipe to the
//     other, answer relay-requests with signed allocations, and hand envelopes
//     to and from the tests;
//   - relayd's allocation authority, which mints the grants a relayed path
//     runs on.
//
// Everything else is production code on loopback.

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"

	"github.com/cradle/relayd/internal/fabricwire"
	"github.com/cradle/relayd/internal/relayalloc"
)

const (
	// meshFabricID and meshNodeID are the route every harness envelope uses.
	meshFabricID = "fab-a"
	meshNodeID   = "node-a"
	// meshLinkID is the one link the harness opens.
	meshLinkID = "link-one"
	// meshDonorNodeID is the identity of the volunteering node, which is the
	// relayNodeId every grant for it must name.
	meshDonorNodeID = "node-donor"
	// meshWaitTimeout bounds a mesh test's waits. It is longer than the harness's
	// own timeout because a mesh test drives three agents and a negotiation over
	// real sockets, and the whole repository's suite runs these in parallel with
	// other packages' work.
	meshWaitTimeout = 20 * time.Second
)

// meshRelay is relayd's forwarding half, with the two behaviours the tests need
// to observe or inject: counters per direction, an optional delay on switch
// barriers, and an optional idle window that ends a socket the way relayd's
// link expiry does.
type meshRelay struct {
	server *httptest.Server

	// barrierDelay holds a kind-6 switch barrier back, so a test can force the
	// lane to deliver frames before the barrier does.
	barrierDelay time.Duration
	// idleWindow closes both sockets when neither carries a message for this
	// long, mirroring relayd's link idle expiry. Zero disables it.
	idleWindow time.Duration

	mu           sync.Mutex
	conns        map[string]*websocket.Conn
	envelopes    map[string]int
	barriers     map[string]int
	keepalives   int
	lastActivity time.Time
	wired        bool
	closed       bool
}

// newMeshRelay starts the relayd stand-in.
func newMeshRelay(t *testing.T) *meshRelay {
	t.Helper()
	relay := &meshRelay{
		conns:     map[string]*websocket.Conn{},
		envelopes: map[string]int{},
		barriers:  map[string]int{},
	}
	relay.server = httptest.NewServer(http.HandlerFunc(relay.handle))
	t.Cleanup(func() {
		relay.mu.Lock()
		for _, ws := range relay.conns {
			_ = ws.CloseNow()
		}
		relay.mu.Unlock()
		relay.server.Close()
	})
	return relay
}

// url is the base relay URL both agents authenticate against.
func (r *meshRelay) url() string { return r.server.URL }

// handle upgrades one agent socket and, once a Node and a Controller socket
// exist, wires those two together.
//
// A mesh may carry a third socket — a donor Node that relays for the other two —
// and that one is deliberately left unwired: it relays UDP, it does not carry
// the link. Tests name their pipes with X-Test-Pipe because two Node pipes are
// otherwise indistinguishable on the wire.
func (r *meshRelay) handle(w http.ResponseWriter, req *http.Request) {
	name := "controller"
	if strings.HasSuffix(req.URL.Path, "/v1/ws/nodes") {
		name = "node"
	}
	if named := req.Header.Get("X-Test-Pipe"); named != "" {
		name = named
	}
	ws, err := websocket.Accept(w, req, nil)
	if err != nil {
		return
	}
	ws.SetReadLimit(MaxFrameBytes)

	r.mu.Lock()
	r.conns[name] = ws
	r.lastActivity = time.Now()
	node, controller := r.conns["node"], r.conns["controller"]
	ready := node != nil && controller != nil && !r.wired && !r.closed
	r.wired = ready || r.wired
	idleWindow := r.idleWindow
	r.mu.Unlock()
	if !ready {
		return
	}
	go r.forward("node", node, controller)
	go r.forward("controller", controller, node)
	if idleWindow > 0 {
		go r.reapIdle(idleWindow)
	}
}

// forward copies one direction's messages.
func (r *meshRelay) forward(fromRole string, from, to *websocket.Conn) {
	for {
		_, data, err := from.Read(context.Background())
		if err != nil {
			return
		}
		kind, keepalive := classifyRelayMessage(data)
		r.mu.Lock()
		r.lastActivity = time.Now()
		switch {
		case kind != fabricwire.KindLinkSwitch:
			r.envelopes[fromRole]++
		case keepalive:
			r.keepalives++
		default:
			r.barriers[fromRole]++
			delay := r.barrierDelay
			r.mu.Unlock()
			if delay > 0 {
				// Holding the barrier here is exactly the race the contract
				// describes: the new path delivers first, the old path catches
				// up. Blocking this direction cannot reorder anything, because
				// the sender has no more envelopes for the old path.
				time.Sleep(delay)
			}
			writeCtx, cancel := context.WithTimeout(context.Background(), testTimeout)
			err := to.Write(writeCtx, websocket.MessageBinary, data)
			cancel()
			if err != nil {
				return
			}
			continue
		}
		r.mu.Unlock()

		writeCtx, cancel := context.WithTimeout(context.Background(), testTimeout)
		err = to.Write(writeCtx, websocket.MessageBinary, data)
		cancel()
		if err != nil {
			return
		}
	}
}

// reapIdle ends both sockets once neither has carried a message for the window,
// which is what relayd does to a claimed link that goes quiet.
func (r *meshRelay) reapIdle(window time.Duration) {
	ticker := time.NewTicker(window / 4)
	defer ticker.Stop()
	for range ticker.C {
		r.mu.Lock()
		idle := time.Since(r.lastActivity)
		expire := idle > window && !r.closed
		if expire {
			r.closed = true
			for _, ws := range r.conns {
				_ = ws.CloseNow()
			}
		}
		r.mu.Unlock()
		if expire {
			return
		}
	}
}

// counts reports the envelopes, barriers, and keepalives seen so far.
func (r *meshRelay) counts() (controllerEnvelopes, nodeEnvelopes, barriers, keepalives int) {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.envelopes["controller"], r.envelopes["node"], r.barriers["controller"] + r.barriers["node"], r.keepalives
}

// switchBarriers reports how many switch barriers the given role's agent wrote.
// A test that waits for the Controller's barrier knows the Controller's own
// outbound direction is switched, which the sum cannot tell it.
func (r *meshRelay) switchBarriers(role string) int {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.barriers[role]
}

// classifyRelayMessage reports the envelope kind and whether a kind-6 payload is
// a keepalive rather than a switch barrier.
func classifyRelayMessage(data []byte) (string, bool) {
	env, err := fabricwire.ParseEnvelope(data, MaxFrameBytes)
	if err != nil {
		return "", false
	}
	if env.Kind != fabricwire.KindLinkSwitch {
		return env.Kind, false
	}
	var message pathSwitchMessage
	if err := json.Unmarshal(env.Payload, &message); err != nil {
		return env.Kind, false
	}
	return env.Kind, message.Keepalive
}

// meshSide is one Cradle Server's half of one agent pipe.
type meshSide struct {
	name string
	conn net.Conn

	writeMu sync.Mutex
	close   sync.Once

	// envelopes receives every envelope the agent delivered to this pipe.
	envelopes chan []byte
	// paths receives every path-control frame the agent wrote to this pipe, in
	// wire form, for assertions.
	paths chan pathMessage
	gone  chan struct{}
}

// mesh is a negotiated pair of agents, optionally a donor, plus the pipes a test
// drives.
type mesh struct {
	t *testing.T

	relay *meshRelay
	// controllerAddr and nodeAddr are the agents' IPC listeners.
	controllerAddr string
	nodeAddr       string
	// controller is the Controller-role pipe, node the Node-role one. The
	// Controller's agent negotiates; the Node's agent answers.
	controller     *meshSide
	node           *meshSide
	controllerAuth authFrame
	nodeAuth       authFrame
	// controllerAgent and nodeAgent are the running agents, so a test can
	// observe or break their direct-path runtime.
	controllerAgent *Agent
	nodeAgent       *Agent

	// donor is a third node that volunteers relay capacity, when a test asked
	// for one. It carries no link.
	donor     *meshSide
	donorAuth authFrame
	// donorAgent is the volunteering agent.
	donorAgent *Agent

	// rewrite, when set, can change a path message on its way from one pipe to
	// the other: the harness is the Cradle Server that carries it.
	rewrite func(*pathMessage)
	// dropRelayedOffers makes the peer silent on relayed rounds, which is how a
	// test exercises a peer that never answers.
	dropRelayedOffers bool

	// authority is relayd's allocation key, so the harness can mint the grants
	// a real Cradle Server would obtain. relayKey is its published form.
	authority *relayalloc.Authority
	relayKey  string

	mu            sync.Mutex
	relayRequests map[string]int
	// droppedOffers counts relayed offers the harness swallowed, which is how a
	// test proves the negotiating side kept retrying.
	droppedOffers int
	// onRelayRequest answers the agent's relay-request, exactly as a Cradle
	// Server would: mint an allocation or refuse by returning ok false.
	onRelayRequest func(linkID string) (grant string, endpoints []string, ok bool)
	// relayStatuses is every donor accounting frame the harness read, in order.
	relayStatuses []relayStatusFrame
}

// startMesh brings up two agents with the given configurations. Zero fields
// select production defaults, except the UDP listen address, which is loopback
// so candidates stay reachable on a machine with no usable interface.
func startMesh(t *testing.T, controllerCfg, nodeCfg Config) *mesh {
	t.Helper()
	m := newMesh(t, controllerCfg, nodeCfg)
	m.controller = m.openSide(t, "controller", m.controllerAddr)
	m.controllerAuth = controllerAuth(m.relay.url(), meshLinkID, nil)
	m.node = m.openSide(t, "node", m.nodeAddr)
	m.nodeAuth = nodeAuth(m.relay.url(), nil)
	return m
}

// startDonorMesh is startMesh plus a third agent that volunteers relay
// capacity for the other two.
func startDonorMesh(t *testing.T, controllerCfg, nodeCfg Config) *mesh {
	t.Helper()
	m := newMesh(t, controllerCfg, nodeCfg)
	donorCfg := meshConfig(Config{UDPListenAddr: "127.0.0.1:0"})
	donorAgent, donorAddr := startAgentWithConfig(t, donorCfg)
	m.donorAgent = donorAgent
	// The donor's pipe carries no link; it only receives relay-config.
	m.donor = m.openSide(t, "donor", donorAddr)
	m.donorAuth = nodeAuth(m.relay.url(), map[string]string{"X-Test-Pipe": "donor"})
	m.donorAuth.NodeID = meshDonorNodeID

	m.controller = m.openSide(t, "controller", m.controllerAddr)
	m.controllerAuth = controllerAuth(m.relay.url(), meshLinkID, nil)
	m.node = m.openSide(t, "node", m.nodeAddr)
	m.nodeAuth = nodeAuth(m.relay.url(), nil)
	return m
}

// newMesh prepares the relayd stand-in and the two agents behind a mesh.
func newMesh(t *testing.T, controllerCfg, nodeCfg Config) *mesh {
	t.Helper()
	controllerCfg, nodeCfg = meshConfig(controllerCfg), meshConfig(nodeCfg)
	controllerAgent, controllerAddr := startAgentWithConfig(t, controllerCfg)
	nodeAgent, nodeAddr := startAgentWithConfig(t, nodeCfg)

	authority, err := relayalloc.NewAuthority(relayalloc.Config{})
	if err != nil {
		t.Fatalf("minting the relay authority: %v", err)
	}
	relay := newMeshRelay(t)
	return &mesh{
		t:               t,
		relay:           relay,
		controllerAgent: controllerAgent,
		nodeAgent:       nodeAgent,
		controllerAddr:  controllerAddr,
		nodeAddr:        nodeAddr,
		authority:       authority,
		relayKey:        authority.PublicKey(),
		relayRequests:   map[string]int{},
	}
}

// meshConfig prepares one agent's test configuration.
func meshConfig(cfg Config) Config {
	cfg.Token = []byte(testToken)
	if cfg.Logger == nil {
		cfg.Logger = slog.New(slog.NewTextHandler(io.Discard, nil))
	}
	if cfg.UDPListenAddr == "" {
		cfg.UDPListenAddr = "127.0.0.1:0"
	}
	return cfg
}

// openSide dials one agent and starts the goroutine that reads its pipe.
func (m *mesh) openSide(t *testing.T, name, addr string) *meshSide {
	t.Helper()
	conn, err := net.Dial("tcp", addr)
	if err != nil {
		t.Fatalf("dialing %s agent: %v", name, err)
	}
	side := &meshSide{
		name:      name,
		conn:      conn,
		envelopes: make(chan []byte, 256),
		paths:     make(chan pathMessage, 64),
		gone:      make(chan struct{}),
	}
	t.Cleanup(func() { _ = conn.Close() })
	go m.pump(side)
	return side
}

// pump is the Cradle Server's reader: path frames go to the peer's agent,
// envelopes go to the test.
func (m *mesh) pump(side *meshSide) {
	defer close(side.gone)
	for {
		body, err := readFrameBody(side.conn)
		if err != nil {
			return
		}
		if body[0] == pathFrameType {
			m.handleControl(m.t, side, body)
			continue
		}
		side.envelopes <- body
	}
}

// handleControl plays the Cradle Server's half of one path-control frame: a
// path message is relayed to the peer, and a relay-request is answered with a
// signed allocation the test defines.
func (m *mesh) handleControl(t *testing.T, side *meshSide, body []byte) {
	t.Helper()
	frame, err := decodePathFrame(body)
	if err != nil {
		t.Errorf("%s agent wrote an invalid path frame: %v", side.name, err)
		return
	}
	var control meshControl
	if err := json.Unmarshal(frame.JSON, &control); err != nil {
		return
	}
	switch control.Type {
	case pathMessageType:
		payload, err := base64.RawURLEncoding.DecodeString(control.Payload)
		if err != nil {
			return
		}
		var message pathMessage
		if err := json.Unmarshal(payload, &message); err != nil {
			return
		}
		select {
		case side.paths <- message:
		default:
		}
		if m.dropRelayedOffers && message.Relay != nil {
			m.mu.Lock()
			m.droppedOffers++
			m.mu.Unlock()
			return
		}
		if m.rewrite != nil {
			m.rewrite(&message)
		}
		m.relayPath(side, message)
	case relayRequestType:
		m.mu.Lock()
		m.relayRequests[side.name]++
		handler := m.onRelayRequest
		m.mu.Unlock()
		if handler == nil {
			return
		}
		grant, endpoints, ok := handler(control.LinkID)
		if !ok {
			// A refusal is the Cradle Server's right; the agent stays on relayd.
			return
		}
		m.sendRelayGrant(t, side, control.LinkID, grant, endpoints)
	case relayStatusType:
		var status relayStatusFrame
		if err := json.Unmarshal(frame.JSON, &status); err != nil {
			t.Errorf("%s agent wrote an unreadable relay-status: %v", side.name, err)
			return
		}
		m.mu.Lock()
		m.relayStatuses = append(m.relayStatuses, status)
		m.mu.Unlock()
	default:
		// relay-config and relay-grant are server-to-agent; an agent that sends
		// one is a defect, and the pipe is the wrong place to fail it.
	}
}

// relayStatusFrames reports every donor accounting frame the harness read.
func (m *mesh) relayStatusFrames() []relayStatusFrame {
	m.mu.Lock()
	defer m.mu.Unlock()
	return append([]relayStatusFrame(nil), m.relayStatuses...)
}

// meshControl is any control frame the harness may have to read. The agent and
// its Cradle Server share one frame type byte, so the JSON body decides.
type meshControl struct {
	Type           string         `json:"type"`
	LinkID         string         `json:"linkId"`
	Payload        string         `json:"payload"`
	Enabled        bool           `json:"enabled"`
	RelayPublicKey string         `json:"relayPublicKey"`
	Caps           relayCapsFrame `json:"caps"`
	Grant          string         `json:"grant"`
	Endpoints      []string       `json:"endpoints"`
}

// sendRelayGrant hands one allocation to a pipe, as the Cradle Server does on
// behalf of an agent that asked for it.
func (m *mesh) sendRelayGrant(t *testing.T, side *meshSide, linkID, grant string, endpoints []string) {
	t.Helper()
	m.writeControl(t, side, relayGrantFrame{Type: relayGrantType, LinkID: linkID, Grant: grant, Endpoints: endpoints})
}

// configureDonor pushes one donor posture to the volunteering agent's pipe.
func (m *mesh) configureDonor(t *testing.T, enabled bool, caps relayCapsFrame) {
	t.Helper()
	m.writeControl(t, m.donor, relayConfigFrame{
		Type:           relayConfigType,
		Enabled:        enabled,
		RelayPublicKey: m.relayKey,
		Caps:           caps,
	})
}

// writeControl serializes one control frame onto a pipe.
func (m *mesh) writeControl(t *testing.T, side *meshSide, value any) {
	t.Helper()
	body, err := json.Marshal(value)
	if err != nil {
		t.Fatalf("encoding control frame: %v", err)
	}
	frame, err := encodePathFrameJSON(body)
	if err != nil {
		t.Fatalf("framing control message: %v", err)
	}
	side.writeMu.Lock()
	defer side.writeMu.Unlock()
	_ = side.conn.SetWriteDeadline(time.Now().Add(testTimeout))
	if _, err := side.conn.Write(encodeFrame(frame)); err != nil {
		t.Fatalf("writing control frame to the %s pipe: %v", side.name, err)
	}
}

// droppedRelayedOffers reports how many relayed offers the harness swallowed.
func (m *mesh) droppedRelayedOffers() int {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.droppedOffers
}

// relayRequestCount reports how many allocation requests a pipe sent.
func (m *mesh) relayRequestCount(side string) int {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.relayRequests[side]
}

// mintGrant signs one allocation the way relayd would, for the donor node the
// harness volunteers.
func (m *mesh) mintGrant(t *testing.T, mutate func(*relayalloc.Grant)) string {
	t.Helper()
	grant := relayalloc.Grant{
		Version:           relayalloc.GrantVersion,
		AllocationID:      "alr_harness_" + t.Name(),
		FabricID:          meshFabricID,
		LinkID:            meshLinkID,
		RelayNodeID:       meshDonorNodeID,
		RequesterNodeID:   meshNodeID,
		TargetNodeID:      meshNodeID,
		ExpiresAt:         time.Now().Add(time.Hour).Unix(),
		ByteCap:           8 << 20,
		DurationSeconds:   600,
		MaxBytesPerSecond: 8 << 20,
	}
	if mutate != nil {
		mutate(&grant)
	}
	encoded, err := m.authority.Sign(grant)
	if err != nil {
		t.Fatalf("signing an allocation: %v", err)
	}
	return encoded
}

// relayPath delivers one path message to the other agent's pipe.
func (m *mesh) relayPath(from *meshSide, message pathMessage) {
	target := m.node
	if from == m.node {
		target = m.controller
	}
	payload, err := json.Marshal(message)
	if err != nil {
		return
	}
	frame, err := encodePathFrame(pathControlFrame{
		Type:    pathMessageType,
		LinkID:  meshLinkID,
		Payload: base64.RawURLEncoding.EncodeToString(payload),
	})
	if err != nil {
		return
	}
	target.writeMu.Lock()
	defer target.writeMu.Unlock()
	_ = target.conn.SetWriteDeadline(time.Now().Add(testTimeout))
	if _, err := target.conn.Write(encodeFrame(frame)); err != nil {
		return
	}
}

// authenticate sends the pipe's authentication frame and waits for the agent's
// WebSocket to reach the relay.
func (m *mesh) authenticate(t *testing.T, side *meshSide, auth authFrame) {
	t.Helper()
	writeJSONFrame(t, side, auth)
	deadline := time.Now().Add(testTimeout)
	for {
		m.relay.mu.Lock()
		_, connected := m.relay.conns[side.name]
		m.relay.mu.Unlock()
		if connected {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("%s agent did not reach the relay", side.name)
		}
		time.Sleep(time.Millisecond)
	}
}

// start opens both pipes in the order the real system does: the Node's
// long-lived socket exists before a Controller can open a link over it.
func (m *mesh) start(t *testing.T) {
	t.Helper()
	m.authenticate(t, m.node, m.nodeAuth)
	m.authenticate(t, m.controller, m.controllerAuth)
}

// send writes one envelope into a pipe, as its Cradle Server would.
func (s *meshSide) send(t *testing.T, envelope []byte) {
	t.Helper()
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	if err := s.conn.SetWriteDeadline(time.Now().Add(testTimeout)); err != nil {
		t.Fatalf("setting write deadline: %v", err)
	}
	if _, err := s.conn.Write(encodeFrame(envelope)); err != nil {
		t.Fatalf("writing envelope to the %s pipe: %v", s.name, err)
	}
}

// next reads the next envelope the agent delivered within timeout.
func (s *meshSide) next(t *testing.T, timeout time.Duration) ([]byte, error) {
	t.Helper()
	select {
	case body := <-s.envelopes:
		return body, nil
	case <-s.gone:
		return nil, errors.New("pipe closed")
	case <-time.After(timeout):
		return nil, errors.New("no envelope")
	}
}

// expectEnvelope asserts the next delivered envelope is exactly want.
func (s *meshSide) expectEnvelope(t *testing.T, want []byte) {
	t.Helper()
	got, err := s.next(t, testTimeout)
	if err != nil {
		t.Fatalf("%s pipe: %v", s.name, err)
	}
	if string(got) != string(want) {
		t.Fatalf("%s pipe delivered a %d-byte envelope, want %d bytes", s.name, len(got), len(want))
	}
}

// expectNoEnvelope asserts nothing arrives for a while.
func (s *meshSide) expectNoEnvelope(t *testing.T, window time.Duration) {
	t.Helper()
	select {
	case body := <-s.envelopes:
		t.Fatalf("%s pipe delivered an unexpected %d-byte envelope", s.name, len(body))
	case <-s.gone:
		t.Fatal("pipe closed")
	case <-time.After(window):
	}
}

// expectClosed asserts the agent closed its end of the pipe.
func (s *meshSide) expectClosed(t *testing.T) {
	t.Helper()
	deadline := time.Now().Add(testTimeout)
	for {
		select {
		case <-s.gone:
			return
		default:
		}
		if time.Now().After(deadline) {
			t.Fatalf("%s pipe stayed open", s.name)
		}
		time.Sleep(5 * time.Millisecond)
	}
}

// readFrameBody reads one length-prefixed frame body.
func readFrameBody(conn net.Conn) ([]byte, error) {
	var header [LengthPrefixBytes]byte
	if _, err := io.ReadFull(conn, header[:]); err != nil {
		return nil, err
	}
	length := binary.BigEndian.Uint32(header[:])
	if length == 0 || length > MaxFrameBytes {
		return nil, errors.New("bad frame length")
	}
	body := make([]byte, length)
	if _, err := io.ReadFull(conn, body); err != nil {
		return nil, err
	}
	return body, nil
}

// writeJSONFrame writes one length-prefixed JSON body.
func writeJSONFrame(t *testing.T, side *meshSide, value any) {
	t.Helper()
	body, err := json.Marshal(value)
	if err != nil {
		t.Fatalf("encoding authentication frame: %v", err)
	}
	side.writeMu.Lock()
	defer side.writeMu.Unlock()
	if err := side.conn.SetWriteDeadline(time.Now().Add(testTimeout)); err != nil {
		t.Fatalf("setting write deadline: %v", err)
	}
	if _, err := side.conn.Write(encodeFrame(body)); err != nil {
		t.Fatalf("writing authentication frame: %v", err)
	}
}

// meshEnvelope encodes one data envelope with an explicit sequence number.
func meshEnvelope(t *testing.T, seq uint32, payload []byte) []byte {
	t.Helper()
	envelope, err := fabricwire.Encode(fabricwire.Envelope{
		Version:  fabricwire.ProtocolVersion,
		FabricID: meshFabricID,
		NodeID:   meshNodeID,
		LinkID:   meshLinkID,
		StreamID: "stream-a",
		Seq:      seq,
		Kind:     fabricwire.KindData,
		Priority: fabricwire.PriorityData,
		Payload:  payload,
	}, MaxFrameBytes)
	if err != nil {
		t.Fatalf("encoding envelope: %v", err)
	}
	return envelope
}

// meshPayload is a distinctive payload for sequence number seq.
func meshPayload(seq uint32) []byte {
	return []byte{byte(seq), byte(seq >> 8), byte(seq >> 16), byte(seq >> 24), 'p', 'a', 'y'}
}

// envelopeSeq reports the sequence number an envelope carries.
func envelopeSeq(t *testing.T, body []byte) uint32 {
	t.Helper()
	env, err := fabricwire.ParseEnvelope(body, MaxFrameBytes)
	if err != nil {
		t.Fatalf("delivered envelope does not parse: %v", err)
	}
	return env.Seq
}

// waitForMesh polls until condition holds.
func waitForMesh(t *testing.T, what string, condition func() bool) {
	t.Helper()
	deadline := time.Now().Add(meshWaitTimeout)
	for !condition() {
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for %s", what)
		}
		time.Sleep(2 * time.Millisecond)
	}
}

// unusedKey is a valid Ed25519 key in the contract's encoding, used to pin a
// handshake to a certificate the peer will not present.
func unusedKey(t *testing.T) string {
	t.Helper()
	public, _, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("generating a key: %v", err)
	}
	return base64.RawURLEncoding.EncodeToString(public)
}
