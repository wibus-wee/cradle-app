package relay

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"

	"github.com/cradle/relayd/internal/fabricwire"
)

func TestFabricHubMultiplexesIndependentControllerLinks(t *testing.T) {
	hub := NewFabricHub(FabricHubConfig{
		MaxFrameBytes: 1024, MaxQueuedEnvelopes: 8, MaxQueuedBytes: 4096,
	})
	mux := http.NewServeMux()
	mux.HandleFunc("/node", func(w http.ResponseWriter, r *http.Request) {
		ws, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		_ = hub.HandleNode(r.Context(), "fab-a", "node-a", ws)
	})
	mux.HandleFunc("/controller/{linkId}", func(w http.ResponseWriter, r *http.Request) {
		ws, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		_ = hub.HandleController(r.Context(), r.PathValue("linkId"), "controller-a", ws)
	})
	server := httptest.NewServer(mux)
	defer server.Close()
	wsURL := "ws" + strings.TrimPrefix(server.URL, "http")
	node, _, err := websocket.Dial(t.Context(), wsURL+"/node", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer node.Close(websocket.StatusNormalClosure, "done")
	for deadline := time.Now().Add(time.Second); ; time.Sleep(10 * time.Millisecond) {
		err = hub.OpenLink("fab-a", "node-a", "link-one", "controller-a")
		if !errors.Is(err, ErrNodeNotConnected) {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("node did not become available")
		}
	}
	if err != nil {
		t.Fatal(err)
	}
	if err := hub.OpenLink("fab-a", "node-a", "link-two", "controller-a"); err != nil {
		t.Fatal(err)
	}
	controllerOne := dialFabricController(t, wsURL, "link-one")
	defer controllerOne.Close(websocket.StatusNormalClosure, "done")
	controllerTwo := dialFabricController(t, wsURL, "link-two")
	defer controllerTwo.Close(websocket.StatusNormalClosure, "done")

	frameOne := fabricFrame(t, "link-one", "stream-a", []byte("one"))
	if err := controllerOne.Write(t.Context(), websocket.MessageBinary, frameOne); err != nil {
		t.Fatal(err)
	}
	got := readFabricFrame(t, node)
	if string(got.Payload) != "one" || got.LinkID != "link-one" {
		t.Fatalf("node frame = %#v", got)
	}
	frameTwo := fabricFrame(t, "link-two", "stream-b", []byte("two"))
	if err := controllerTwo.Write(t.Context(), websocket.MessageBinary, frameTwo); err != nil {
		t.Fatal(err)
	}
	got = readFabricFrame(t, node)
	if string(got.Payload) != "two" || got.LinkID != "link-two" {
		t.Fatalf("node frame = %#v", got)
	}

	if err := hub.RevokeLink("link-one"); err != nil {
		t.Fatal(err)
	}
	if _, _, err := controllerOne.Read(context.Background()); websocket.CloseStatus(err) != websocket.StatusPolicyViolation {
		t.Fatalf("revoked controller close = %v", err)
	}
	closed := readFabricFrame(t, node)
	if closed.LinkID != "link-one" || closed.Kind != fabricwire.KindPeerClosed {
		t.Fatalf("node did not receive isolated link close: %#v", closed)
	}
	if err := controllerTwo.Write(t.Context(), websocket.MessageBinary, fabricFrame(t, "link-two", "stream-b", []byte("still-live"))); err != nil {
		t.Fatal(err)
	}
	got = readFabricFrame(t, node)
	if string(got.Payload) != "still-live" {
		t.Fatalf("second controller was affected by revocation: %#v", got)
	}
	hub.RevokeController("fab-a", "controller-a")
	if _, _, err := controllerTwo.Read(context.Background()); websocket.CloseStatus(err) != websocket.StatusPolicyViolation {
		t.Fatalf("revoked Controller close = %v", err)
	}
}

func TestFabricHubRemoveNodeClosesNodeAndBothLinkDirections(t *testing.T) {
	hub := NewFabricHub(FabricHubConfig{
		MaxFrameBytes: 1024, MaxQueuedEnvelopes: 8, MaxQueuedBytes: 4096,
	})
	mux := http.NewServeMux()
	mux.HandleFunc("/node/{nodeId}", func(w http.ResponseWriter, r *http.Request) {
		ws, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		_ = hub.HandleNode(r.Context(), "fab-a", r.PathValue("nodeId"), ws)
	})
	mux.HandleFunc("/controller/{linkId}", func(w http.ResponseWriter, r *http.Request) {
		ws, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		controllerID := "node-b"
		if r.PathValue("linkId") == "from-node-a" {
			controllerID = "node-a"
		}
		_ = hub.HandleController(r.Context(), r.PathValue("linkId"), controllerID, ws)
	})
	server := httptest.NewServer(mux)
	defer server.Close()
	wsURL := "ws" + strings.TrimPrefix(server.URL, "http")
	nodeA, _, err := websocket.Dial(t.Context(), wsURL+"/node/node-a", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer nodeA.Close(websocket.StatusNormalClosure, "done")
	nodeB, _, err := websocket.Dial(t.Context(), wsURL+"/node/node-b", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer nodeB.Close(websocket.StatusNormalClosure, "done")
	for deadline := time.Now().Add(time.Second); ; time.Sleep(10 * time.Millisecond) {
		err = hub.OpenLink("fab-a", "node-a", "to-node-a", "node-b")
		if !errors.Is(err, ErrNodeNotConnected) {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("node-a did not become available")
		}
	}
	if err != nil {
		t.Fatal(err)
	}
	for deadline := time.Now().Add(time.Second); ; time.Sleep(10 * time.Millisecond) {
		err = hub.OpenLink("fab-a", "node-b", "from-node-a", "node-a")
		if !errors.Is(err, ErrNodeNotConnected) {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("node-b did not become available")
		}
	}
	if err != nil {
		t.Fatal(err)
	}
	toNodeA := dialFabricController(t, wsURL, "to-node-a")
	defer toNodeA.Close(websocket.StatusNormalClosure, "done")
	fromNodeA := dialFabricController(t, wsURL, "from-node-a")
	defer fromNodeA.Close(websocket.StatusNormalClosure, "done")

	hub.RemoveNode("fab-a", "node-a")
	if _, _, err := nodeA.Read(context.Background()); websocket.CloseStatus(err) != websocket.StatusPolicyViolation {
		t.Fatalf("removed Node close = %v", err)
	}
	if _, _, err := toNodeA.Read(context.Background()); websocket.CloseStatus(err) != websocket.StatusPolicyViolation {
		t.Fatalf("targeting Controller close = %v", err)
	}
	if _, _, err := fromNodeA.Read(context.Background()); websocket.CloseStatus(err) != websocket.StatusPolicyViolation {
		t.Fatalf("removed Controller close = %v", err)
	}
	closed := readFabricFrame(t, nodeB)
	if closed.LinkID != "from-node-a" || closed.Kind != fabricwire.KindPeerClosed {
		t.Fatalf("remaining Node peer close = %#v", closed)
	}
}

// The path-switch barrier is an ordinary control envelope to relayd: it routes
// by link and the payload must reach the Node byte for byte, because only the
// two agents are allowed to read it.
func TestFabricHubForwardsPathSwitchEnvelopeUnchanged(t *testing.T) {
	h := newFabricLifetimeHarness(t, FabricHubConfig{})
	node := h.connectNode(t)
	h.openLink(t, "link-switch")
	controller := h.claimLink(t, "link-switch")

	payload := []byte(`{"version":1,"switchingFromSeq":1024}`)
	frame, err := fabricwire.Encode(fabricwire.Envelope{
		Version: fabricwire.ProtocolVersion, FabricID: "fab-a", NodeID: "node-a", LinkID: "link-switch",
		Seq: 1024, Kind: fabricwire.KindLinkSwitch, Priority: fabricwire.PriorityControl, Payload: payload,
	}, 1024)
	if err != nil {
		t.Fatalf("encoding path switch: %v", err)
	}
	if err := controller.Write(t.Context(), websocket.MessageBinary, frame); err != nil {
		t.Fatalf("controller write: %v", err)
	}

	got := readFabricFrame(t, node)
	if got.Kind != fabricwire.KindLinkSwitch {
		t.Fatalf("kind = %q, want %q", got.Kind, fabricwire.KindLinkSwitch)
	}
	if got.Priority != fabricwire.PriorityControl {
		t.Fatalf("priority = %q, want %q", got.Priority, fabricwire.PriorityControl)
	}
	if got.LinkID != "link-switch" || got.Seq != 1024 {
		t.Fatalf("envelope = %#v", got)
	}
	if string(got.Payload) != string(payload) {
		t.Fatalf("payload = %q, want %q", got.Payload, payload)
	}
	h.requireLinkAlive(t, "link-switch")
}

func dialFabricController(t *testing.T, baseURL, linkID string) *websocket.Conn {
	t.Helper()
	ws, _, err := websocket.Dial(t.Context(), baseURL+"/controller/"+linkID, nil)
	if err != nil {
		t.Fatal(err)
	}
	return ws
}

func fabricFrame(t *testing.T, linkID, streamID string, payload []byte) []byte {
	t.Helper()
	frame, err := fabricwire.Encode(fabricwire.Envelope{
		Version: fabricwire.ProtocolVersion, FabricID: "fab-a", NodeID: "node-a", LinkID: linkID,
		StreamID: streamID, Seq: 1, Kind: fabricwire.KindData, Priority: fabricwire.PriorityData, Payload: payload,
	}, 1024)
	if err != nil {
		t.Fatal(err)
	}
	return frame
}

func readFabricFrame(t *testing.T, ws *websocket.Conn) fabricwire.Envelope {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), time.Second)
	defer cancel()
	_, data, err := ws.Read(ctx)
	if err != nil {
		t.Fatal(err)
	}
	frame, err := fabricwire.ParseEnvelope(data, 1024)
	if err != nil {
		t.Fatal(err)
	}
	return frame
}

// fabricLifetimeHarness serves one Node socket and many Controller sockets for
// the link lifetime tests. Controller handlers report when HandleController has
// returned, which is also when the hub has finished detaching that Controller.
type fabricLifetimeHarness struct {
	hub               *FabricHub
	server            *httptest.Server
	wsURL             string
	controllerHandled chan string
}

func newFabricLifetimeHarness(t *testing.T, cfg FabricHubConfig) *fabricLifetimeHarness {
	t.Helper()
	if cfg.MaxFrameBytes == 0 {
		cfg.MaxFrameBytes = 1024
	}
	if cfg.MaxQueuedEnvelopes == 0 {
		cfg.MaxQueuedEnvelopes = 8
	}
	if cfg.MaxQueuedBytes == 0 {
		cfg.MaxQueuedBytes = 4096
	}
	h := &fabricLifetimeHarness{hub: NewFabricHub(cfg), controllerHandled: make(chan string, 64)}
	mux := http.NewServeMux()
	mux.HandleFunc("/node", func(w http.ResponseWriter, r *http.Request) {
		ws, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		_ = h.hub.HandleNode(r.Context(), "fab-a", "node-a", ws)
	})
	mux.HandleFunc("/controller/{linkId}", func(w http.ResponseWriter, r *http.Request) {
		ws, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		linkID := r.PathValue("linkId")
		_ = h.hub.HandleController(r.Context(), linkID, "controller-a", ws)
		select {
		case h.controllerHandled <- linkID:
		default:
		}
	})
	h.server = httptest.NewServer(mux)
	t.Cleanup(h.server.Close)
	h.wsURL = "ws" + strings.TrimPrefix(h.server.URL, "http")
	return h
}

// connectNode dials the Node socket. Registration races the first openLink
// call, which retries until the hub knows the Node.
func (h *fabricLifetimeHarness) connectNode(t *testing.T) *websocket.Conn {
	t.Helper()
	node, _, err := websocket.Dial(t.Context(), h.wsURL+"/node", nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = node.Close(websocket.StatusNormalClosure, "done") })
	return node
}

// openLink mints linkID once the Node socket is registered, mirroring the
// directory retrying a mint that races the Node connection.
func (h *fabricLifetimeHarness) openLink(t *testing.T, linkID string) {
	t.Helper()
	for deadline := time.Now().Add(2 * time.Second); ; time.Sleep(2 * time.Millisecond) {
		err := h.hub.OpenLink("fab-a", "node-a", linkID, "controller-a")
		if errors.Is(err, ErrNodeNotConnected) {
			if time.Now().After(deadline) {
				t.Fatal("node did not become available")
			}
			continue
		}
		if err != nil {
			t.Fatal(err)
		}
		return
	}
}

func (h *fabricLifetimeHarness) claimLink(t *testing.T, linkID string) *websocket.Conn {
	t.Helper()
	ws := dialFabricController(t, h.wsURL, linkID)
	t.Cleanup(func() { _ = ws.Close(websocket.StatusNormalClosure, "done") })
	return ws
}

// waitControllerHandled blocks until the server finished serving one Controller
// socket, which means the hub already detached it from its link.
func (h *fabricLifetimeHarness) waitControllerHandled(t *testing.T) {
	t.Helper()
	select {
	case <-h.controllerHandled:
	case <-time.After(2 * time.Second):
		t.Fatal("controller handler did not finish")
	}
}

// waitLinkGone blocks until the hub no longer knows linkID.
func (h *fabricLifetimeHarness) waitLinkGone(t *testing.T, linkID string) {
	t.Helper()
	for deadline := time.Now().Add(2 * time.Second); ; time.Sleep(2 * time.Millisecond) {
		if _, err := h.hub.LinkInfo(linkID); errors.Is(err, ErrLinkNotFound) {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("link %s is still present", linkID)
		}
	}
}

func (h *fabricLifetimeHarness) requireLinkAlive(t *testing.T, linkID string) {
	t.Helper()
	if _, err := h.hub.LinkInfo(linkID); err != nil {
		t.Fatalf("link %s should still be alive: %v", linkID, err)
	}
}

// requireControllerRejected asserts the link no longer exists, so a Controller
// dialing it is closed with a policy violation.
func (h *fabricLifetimeHarness) requireControllerRejected(t *testing.T, linkID string) {
	t.Helper()
	ws, _, err := websocket.Dial(t.Context(), h.wsURL+"/controller/"+linkID, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer ws.Close(websocket.StatusNormalClosure, "done")
	ctx, cancel := context.WithTimeout(t.Context(), 2*time.Second)
	defer cancel()
	if _, _, err := ws.Read(ctx); websocket.CloseStatus(err) != websocket.StatusPolicyViolation {
		t.Fatalf("controller of expired link close = %v, want %v", err, websocket.StatusPolicyViolation)
	}
}

func TestFabricHubLinkLifetimeDefaults(t *testing.T) {
	hub := NewFabricHub(FabricHubConfig{MaxFrameBytes: 1024, MaxQueuedEnvelopes: 8, MaxQueuedBytes: 4096})
	if hub.cfg.LinkClaimTimeout != DefaultLinkClaimTimeout || hub.cfg.LinkIdleTimeout != DefaultLinkIdleTimeout {
		t.Fatalf("defaults = %s/%s", hub.cfg.LinkClaimTimeout, hub.cfg.LinkIdleTimeout)
	}
	if DefaultLinkIdleTimeout <= 0 || DefaultLinkClaimTimeout <= 0 {
		t.Fatalf("defaults must be positive, got %s/%s", DefaultLinkClaimTimeout, DefaultLinkIdleTimeout)
	}
	if err := (FabricHubConfig{LinkIdleTimeout: -time.Second}).Validate(); err == nil {
		t.Fatal("negative idle timeout was accepted")
	}
	if err := (FabricHubConfig{LinkClaimTimeout: -time.Second}).Validate(); err == nil {
		t.Fatal("negative claim timeout was accepted")
	}
	defer func() {
		if recover() == nil {
			t.Fatal("NewFabricHub accepted an invalid idle timeout")
		}
	}()
	NewFabricHub(FabricHubConfig{LinkIdleTimeout: -time.Second})
}

func TestFabricHubUnclaimedLinkExpiresAfterClaimDeadline(t *testing.T) {
	h := newFabricLifetimeHarness(t, FabricHubConfig{LinkClaimTimeout: 40 * time.Millisecond, LinkIdleTimeout: time.Minute})
	node := h.connectNode(t)
	h.openLink(t, "link-unclaimed")

	closed := readFabricFrame(t, node)
	if closed.LinkID != "link-unclaimed" || closed.Kind != fabricwire.KindPeerClosed || string(closed.Payload) != "fabric_link_expired" {
		t.Fatalf("node peer close = %#v", closed)
	}
	h.waitLinkGone(t, "link-unclaimed")
	h.requireControllerRejected(t, "link-unclaimed")
}

func TestFabricHubClaimedLinkOutlivesClaimDeadline(t *testing.T) {
	h := newFabricLifetimeHarness(t, FabricHubConfig{LinkClaimTimeout: 40 * time.Millisecond, LinkIdleTimeout: 10 * time.Second})
	node := h.connectNode(t)
	h.openLink(t, "link-claimed")
	controller := h.claimLink(t, "link-claimed")

	// Ten claim deadlines pass with no traffic at all. Before this change the
	// link would instead die at a fixed wall-clock deadline.
	for deadline := time.Now().Add(400 * time.Millisecond); time.Now().Before(deadline); time.Sleep(10 * time.Millisecond) {
		h.requireLinkAlive(t, "link-claimed")
	}

	if err := controller.Write(t.Context(), websocket.MessageBinary, fabricFrame(t, "link-claimed", "stream-a", []byte("still-here"))); err != nil {
		t.Fatalf("claimed link write: %v", err)
	}
	if got := readFabricFrame(t, node); string(got.Payload) != "still-here" {
		t.Fatalf("node frame = %#v", got)
	}
	h.requireLinkAlive(t, "link-claimed")
}

func TestFabricHubClaimedLinkExpiresAfterIdleWindow(t *testing.T) {
	h := newFabricLifetimeHarness(t, FabricHubConfig{LinkClaimTimeout: time.Minute, LinkIdleTimeout: 80 * time.Millisecond})
	node := h.connectNode(t)
	h.openLink(t, "link-idle")
	controller := h.claimLink(t, "link-idle")

	// Reading the Controller socket first lets the client answer the close
	// handshake, which is what unblocks relayd's close before the Node
	// envelope is enqueued.
	ctx, cancel := context.WithTimeout(t.Context(), 2*time.Second)
	defer cancel()
	if _, _, err := controller.Read(ctx); websocket.CloseStatus(err) != websocket.StatusPolicyViolation {
		t.Fatalf("idle controller close = %v", err)
	}
	closed := readFabricFrame(t, node)
	if closed.LinkID != "link-idle" || closed.Kind != fabricwire.KindPeerClosed || string(closed.Payload) != "fabric_link_expired" {
		t.Fatalf("node peer close = %#v", closed)
	}
	h.waitLinkGone(t, "link-idle")
}

func TestFabricHubTrafficRefreshesIdleWindow(t *testing.T) {
	const idleWindow = 100 * time.Millisecond
	h := newFabricLifetimeHarness(t, FabricHubConfig{LinkClaimTimeout: time.Minute, LinkIdleTimeout: idleWindow})
	node := h.connectNode(t)
	h.openLink(t, "link-traffic")
	controller := h.claimLink(t, "link-traffic")

	// Four idle windows of steady traffic: every read fails if the link expired
	// mid-stream.
	for i := range 8 {
		payload := []byte("tick-" + strconv.Itoa(i))
		if err := controller.Write(t.Context(), websocket.MessageBinary, fabricFrame(t, "link-traffic", "stream-a", payload)); err != nil {
			t.Fatalf("write %d: %v", i, err)
		}
		if got := readFabricFrame(t, node); string(got.Payload) != string(payload) {
			t.Fatalf("frame %d = %#v", i, got)
		}
		time.Sleep(idleWindow / 2)
	}
	h.requireLinkAlive(t, "link-traffic")

	// Traffic stops: the link now expires one idle window later.
	ctx, cancel := context.WithTimeout(t.Context(), 2*time.Second)
	defer cancel()
	if _, _, err := controller.Read(ctx); websocket.CloseStatus(err) != websocket.StatusPolicyViolation {
		t.Fatalf("idle controller close = %v", err)
	}
	closed := readFabricFrame(t, node)
	if closed.LinkID != "link-traffic" || closed.Kind != fabricwire.KindPeerClosed {
		t.Fatalf("node peer close = %#v", closed)
	}
	h.waitLinkGone(t, "link-traffic")
}

func TestFabricHubControllerDisconnectKeepsLinkWithinClaimWindow(t *testing.T) {
	h := newFabricLifetimeHarness(t, FabricHubConfig{LinkClaimTimeout: 200 * time.Millisecond, LinkIdleTimeout: time.Minute})
	node := h.connectNode(t)
	h.openLink(t, "link-reclaim")
	first := h.claimLink(t, "link-reclaim")
	if err := first.Write(t.Context(), websocket.MessageBinary, fabricFrame(t, "link-reclaim", "stream-a", []byte("first"))); err != nil {
		t.Fatal(err)
	}
	readFabricFrame(t, node)
	if err := first.Close(websocket.StatusNormalClosure, "done"); err != nil {
		t.Fatal(err)
	}
	h.waitControllerHandled(t)

	// The link is unclaimed again but still minted: a new Controller takes it
	// over without a new POST.
	second := h.claimLink(t, "link-reclaim")
	if err := second.Write(t.Context(), websocket.MessageBinary, fabricFrame(t, "link-reclaim", "stream-a", []byte("second"))); err != nil {
		t.Fatalf("reclaimed link write: %v", err)
	}
	if got := readFabricFrame(t, node); string(got.Payload) != "second" {
		t.Fatalf("reclaimed link node frame = %#v", got)
	}

	// Without a third Controller, the link falls to the claim deadline again.
	if err := second.Close(websocket.StatusNormalClosure, "done"); err != nil {
		t.Fatal(err)
	}
	h.waitControllerHandled(t)
	closed := readFabricFrame(t, node)
	if closed.LinkID != "link-reclaim" || closed.Kind != fabricwire.KindPeerClosed || string(closed.Payload) != "fabric_link_expired" {
		t.Fatalf("unclaimed link peer close = %#v", closed)
	}
	h.waitLinkGone(t, "link-reclaim")
}
