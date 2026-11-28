package relay

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"time"

	"github.com/coder/websocket"

	"github.com/cradle/relayd/internal/fabricwire"
)

var (
	ErrNodeNotConnected = errors.New("relay: node not connected")
	ErrLinkNotFound     = errors.New("relay: link not found")
	ErrLinkConnected    = errors.New("relay: link already connected")
	ErrNodeConnected    = errors.New("relay: node already connected")
)

const (
	// DefaultLinkClaimTimeout is how long a link minted by the directory may
	// wait for its Controller connection. When the deadline passes without a
	// Controller attached, relayd drops the link: the Node receives a
	// relay_peer_closed envelope and a later Controller connection is rejected
	// with ErrLinkNotFound.
	DefaultLinkClaimTimeout = 30 * time.Second

	// DefaultLinkIdleTimeout is how long a claimed link may carry no envelope in
	// either direction. When the deadline passes, relayd closes the link the
	// same way a revocation closes it. Any valid envelope from either peer
	// restarts the deadline, so an active session never expires.
	DefaultLinkIdleTimeout = 5 * time.Minute

	// linkExpiredReason is delivered to the Node in the relay_peer_closed
	// envelope and used as the Controller close reason when a link deadline
	// passes.
	linkExpiredReason = "fabric_link_expired"

	// Metric reasons reported to Metrics.LinkClosed.
	linkClosedClaimExpired = "claim_expired"
	linkClosedIdleExpired  = "idle_expired"
)

// linkPhase records which deadline a link is running: the claim deadline before
// (or between) Controller connections, or the idle deadline while a Controller
// is attached.
type linkPhase int

const (
	linkPhaseClaim linkPhase = iota
	linkPhaseIdle
)

// FabricHubConfig bounds the opaque envelope queues and link lifetime of one
// FabricHub.
type FabricHubConfig struct {
	MaxFrameBytes      int64
	MaxQueuedEnvelopes int
	MaxQueuedBytes     int64
	// LinkClaimTimeout is how long a link minted by POST
	// /v1/nodes/{nodeId}/links may wait for the Controller to connect. When it
	// passes without a Controller attached, the link is expired and the Node is
	// told the peer closed. Zero selects DefaultLinkClaimTimeout; negative is
	// rejected by Validate.
	LinkClaimTimeout time.Duration
	// LinkIdleTimeout is how long a claimed link may carry no envelope in either
	// direction before relayd closes it, which frees a Controller connection
	// that went silent without closing its socket. Every forwarded envelope
	// restarts it. Zero selects DefaultLinkIdleTimeout; negative is rejected by
	// Validate.
	LinkIdleTimeout time.Duration
	Metrics         Metrics
}

// Validate reports link lifetime settings that cannot be used. Zero selects the
// documented default, so only negative values are errors.
func (cfg FabricHubConfig) Validate() error {
	if cfg.LinkClaimTimeout < 0 {
		return fmt.Errorf("relay: link claim timeout %s must not be negative", cfg.LinkClaimTimeout)
	}
	if cfg.LinkIdleTimeout < 0 {
		return fmt.Errorf("relay: link idle timeout %s must not be negative", cfg.LinkIdleTimeout)
	}
	return nil
}

// FabricHub replaces one permanent room with a durable Node socket and many
// Controller links that live only while their Controller is connected. It
// receives authorization decisions from the directory; it never evaluates
// certificates itself.
type FabricHub struct {
	mu    sync.RWMutex
	cfg   FabricHubConfig
	nodes map[string]*fabricNode
	links map[string]*fabricLink
}

type fabricNode struct {
	fabricID string
	nodeID   string
	conn     *fabricConn
}

type fabricLink struct {
	fabricID     string
	nodeID       string
	linkID       string
	controllerID string
	// controller is guarded by FabricHub.mu. A non-nil controller means the
	// link is claimed and running its idle deadline.
	controller *fabricConn

	// timerMu guards the lifetime timer so the forwarding path can restart the
	// idle deadline without taking FabricHub.mu for writing. Lock order is
	// FabricHub.mu before timerMu; expireLink releases timerMu before it takes
	// FabricHub.mu. gen identifies the timer that may expire this link, so a
	// deadline superseded by traffic or by a phase change cannot revoke it
	// later.
	timerMu sync.Mutex
	timer   *time.Timer
	gen     uint64
	phase   linkPhase
}

type FabricLinkInfo struct {
	FabricID     string
	NodeID       string
	LinkID       string
	ControllerID string
}

type fabricConn struct {
	ws        *websocket.Conn
	scheduler *fabricwire.Queue
	done      chan struct{}
	closeOnce sync.Once
	writeMu   sync.Mutex
}

// NewFabricHub builds a hub from cfg. An invalid cfg panics: link lifetime
// settings are deployment constants, and a hub that silently ignored them would
// either expire healthy links or keep dead ones forever.
func NewFabricHub(cfg FabricHubConfig) *FabricHub {
	if err := cfg.Validate(); err != nil {
		panic(err)
	}
	if cfg.LinkClaimTimeout == 0 {
		cfg.LinkClaimTimeout = DefaultLinkClaimTimeout
	}
	if cfg.LinkIdleTimeout == 0 {
		cfg.LinkIdleTimeout = DefaultLinkIdleTimeout
	}
	if cfg.Metrics == nil {
		cfg.Metrics = noopMetrics{}
	}
	return &FabricHub{cfg: cfg, nodes: map[string]*fabricNode{}, links: map[string]*fabricLink{}}
}

// OpenLink creates one Controller link and starts its claim deadline. The link
// lives until the Controller claims it and then closes, revocation, Node
// removal, or an expired deadline. controllerCertificate is opaque to relayd
// after directory authorization, but is delivered to the Node in a control
// envelope so the Node can independently verify the owner signature before it
// accepts the Controller's encrypted hello.
func (h *FabricHub) OpenLink(fabricID, nodeID, linkID, controllerID string, certificates ...[]byte) error {
	if fabricID == "" || nodeID == "" || linkID == "" || controllerID == "" {
		return fabricwire.ErrInvalidEnvelope
	}
	h.mu.Lock()
	if _, exists := h.links[linkID]; exists {
		h.mu.Unlock()
		return ErrLinkConnected
	}
	node := h.nodes[nodeKey(fabricID, nodeID)]
	if node == nil {
		h.mu.Unlock()
		return ErrNodeNotConnected
	}
	link := &fabricLink{fabricID: fabricID, nodeID: nodeID, linkID: linkID, controllerID: controllerID}
	// Arm the deadline while holding h.mu so a Controller that claims the link
	// as soon as it is published cannot have its idle deadline overwritten.
	h.armLifetimeLocked(link, h.cfg.LinkClaimTimeout, linkPhaseClaim, linkClosedClaimExpired)
	h.links[linkID] = link
	h.mu.Unlock()
	h.cfg.Metrics.LinkOpened()
	if len(certificates) > 0 && len(certificates[0]) > 0 {
		h.enqueueControl(node.conn, link, fabricwire.KindLinkOpen, certificates[0])
	}
	return nil
}

func (h *FabricHub) HandleNode(ctx context.Context, fabricID, nodeID string, ws *websocket.Conn) error {
	conn := h.newConn(ws)
	h.mu.Lock()
	key := nodeKey(fabricID, nodeID)
	if h.nodes[key] != nil {
		h.mu.Unlock()
		conn.close(websocket.StatusPolicyViolation, ErrNodeConnected.Error())
		return ErrNodeConnected
	}
	h.nodes[key] = &fabricNode{fabricID: fabricID, nodeID: nodeID, conn: conn}
	h.mu.Unlock()
	h.cfg.Metrics.ConnectionOpened("node")
	defer h.cfg.Metrics.ConnectionClosed("node")
	defer h.dropNode(fabricID, nodeID, conn)
	err := h.serve(ctx, conn, func(data []byte, env fabricwire.Envelope) error {
		if env.FabricID != fabricID || env.NodeID != nodeID {
			return fabricwire.ErrInvalidEnvelope
		}
		return h.forwardFromNode(ctx, conn, data, env)
	})
	if err != nil {
		h.cfg.Metrics.ConnectionError("node", classifyConnectionError(err))
	}
	return err
}

func (h *FabricHub) HandleController(ctx context.Context, linkID, controllerID string, ws *websocket.Conn) error {
	conn := h.newConn(ws)
	h.mu.Lock()
	link := h.links[linkID]
	if link == nil {
		h.mu.Unlock()
		conn.close(websocket.StatusPolicyViolation, ErrLinkNotFound.Error())
		return ErrLinkNotFound
	}
	if link.controllerID != controllerID {
		h.mu.Unlock()
		conn.close(websocket.StatusPolicyViolation, fabricwire.ErrInvalidEnvelope.Error())
		return fabricwire.ErrInvalidEnvelope
	}
	if link.controller != nil {
		h.mu.Unlock()
		conn.close(websocket.StatusPolicyViolation, ErrLinkConnected.Error())
		return ErrLinkConnected
	}
	link.controller = conn
	// Claiming replaces the claim deadline with the idle deadline: a connected
	// link is only dropped once both peers stay silent.
	h.armLifetimeLocked(link, h.cfg.LinkIdleTimeout, linkPhaseIdle, linkClosedIdleExpired)
	h.mu.Unlock()
	h.cfg.Metrics.ConnectionOpened("controller")
	defer h.cfg.Metrics.ConnectionClosed("controller")
	defer h.dropController(linkID, conn)
	err := h.serve(ctx, conn, func(data []byte, env fabricwire.Envelope) error {
		if env.LinkID != linkID || env.FabricID != link.fabricID || env.NodeID != link.nodeID {
			return fabricwire.ErrInvalidEnvelope
		}
		return h.forwardFromController(ctx, conn, data, env)
	})
	if err != nil {
		h.cfg.Metrics.ConnectionError("controller", classifyConnectionError(err))
	}
	return err
}

func (h *FabricHub) RevokeLink(linkID string) error {
	return h.revokeLink(linkID, "revoked")
}

func (h *FabricHub) revokeLink(linkID, reason string) error {
	h.mu.Lock()
	link := h.links[linkID]
	if link == nil {
		h.mu.Unlock()
		return ErrLinkNotFound
	}
	delete(h.links, linkID)
	node := h.nodes[nodeKey(link.fabricID, link.nodeID)]
	h.mu.Unlock()
	h.closeLink(link, node, reason, websocket.StatusPolicyViolation, "fabric_grant_revoked")
	return nil
}

// expireLink runs when a link deadline passes. Both the timer generation and
// the hub entry identity are re-checked, so a deadline that traffic refreshed,
// or one that belongs to a link id that a new link reused, expires nothing.
func (h *FabricHub) expireLink(link *fabricLink, gen uint64, metricReason string) {
	link.timerMu.Lock()
	stale := link.gen != gen
	link.timerMu.Unlock()
	if stale {
		return
	}
	h.mu.Lock()
	if h.links[link.linkID] != link {
		h.mu.Unlock()
		return
	}
	delete(h.links, link.linkID)
	node := h.nodes[nodeKey(link.fabricID, link.nodeID)]
	h.mu.Unlock()
	h.closeLink(link, node, metricReason, websocket.StatusPolicyViolation, linkExpiredReason)
}

// closeLink tears down the shared part of every ending link: the metric, the
// deadline, the Controller socket, and the Node's relay_peer_closed envelope.
// notify is the Node that must learn the link ended; it is nil when that Node is
// already gone.
func (h *FabricHub) closeLink(link *fabricLink, notify *fabricNode, metricReason string, status websocket.StatusCode, reason string) {
	h.cfg.Metrics.LinkClosed(metricReason)
	link.stopLifetime()
	if link.controller != nil {
		link.controller.close(status, reason)
	}
	if notify != nil {
		h.enqueueControl(notify.conn, link, fabricwire.KindPeerClosed, []byte(reason))
	}
}

// armLifetimeLocked replaces the link deadline. The caller must hold h.mu and
// must not hold link.timerMu.
func (h *FabricHub) armLifetimeLocked(link *fabricLink, after time.Duration, phase linkPhase, metricReason string) {
	link.timerMu.Lock()
	defer link.timerMu.Unlock()
	link.armLocked(h, after, phase, metricReason)
}

// refreshLiveness restarts a claimed link's idle deadline after a valid
// envelope from either peer. A link without a Controller is between Controller
// connections and keeps its claim deadline, so node chatter cannot extend the
// window in which a Controller may still claim it.
func (h *FabricHub) refreshLiveness(link *fabricLink) {
	link.timerMu.Lock()
	defer link.timerMu.Unlock()
	if link.phase != linkPhaseIdle {
		return
	}
	link.armLocked(h, h.cfg.LinkIdleTimeout, linkPhaseIdle, linkClosedIdleExpired)
}

// armLocked installs a new deadline. The caller must hold link.timerMu.
func (link *fabricLink) armLocked(h *FabricHub, after time.Duration, phase linkPhase, metricReason string) {
	link.gen++
	gen := link.gen
	if link.timer != nil {
		link.timer.Stop()
	}
	link.phase = phase
	link.timer = time.AfterFunc(after, func() { h.expireLink(link, gen, metricReason) })
}

// stopLifetime cancels the deadline and invalidates a timer that is already
// running.
func (link *fabricLink) stopLifetime() {
	link.timerMu.Lock()
	defer link.timerMu.Unlock()
	link.gen++
	if link.timer != nil {
		link.timer.Stop()
		link.timer = nil
	}
}

func (h *FabricHub) LinkInfo(linkID string) (FabricLinkInfo, error) {
	h.mu.RLock()
	defer h.mu.RUnlock()
	link := h.links[linkID]
	if link == nil {
		return FabricLinkInfo{}, ErrLinkNotFound
	}
	return FabricLinkInfo{FabricID: link.fabricID, NodeID: link.nodeID, LinkID: link.linkID, ControllerID: link.controllerID}, nil
}

func (h *FabricHub) RevokeControllerNode(fabricID, nodeID, controllerID string) {
	h.mu.RLock()
	linkIDs := []string{}
	for linkID, link := range h.links {
		if link.fabricID == fabricID && link.nodeID == nodeID && link.controllerID == controllerID {
			linkIDs = append(linkIDs, linkID)
		}
	}
	h.mu.RUnlock()
	for _, linkID := range linkIDs {
		_ = h.RevokeLink(linkID)
	}
}

// RevokeController terminates every live link owned by one Controller.
func (h *FabricHub) RevokeController(fabricID, controllerID string) {
	h.mu.RLock()
	linkIDs := []string{}
	for linkID, link := range h.links {
		if link.fabricID == fabricID && link.controllerID == controllerID {
			linkIDs = append(linkIDs, linkID)
		}
	}
	h.mu.RUnlock()
	for _, linkID := range linkIDs {
		_ = h.RevokeLink(linkID)
	}
}

// RemoveNode terminates the device's persistent socket and every live link in
// which it participates as either the target Node or the Controller.
func (h *FabricHub) RemoveNode(fabricID, nodeID string) {
	h.mu.Lock()
	removedNode := h.nodes[nodeKey(fabricID, nodeID)]
	delete(h.nodes, nodeKey(fabricID, nodeID))
	links := []*fabricLink{}
	peerNodes := map[*fabricLink]*fabricNode{}
	for linkID, link := range h.links {
		if link.fabricID != fabricID || (link.nodeID != nodeID && link.controllerID != nodeID) {
			continue
		}
		links = append(links, link)
		if link.nodeID != nodeID {
			peerNodes[link] = h.nodes[nodeKey(fabricID, link.nodeID)]
		}
		delete(h.links, linkID)
	}
	h.mu.Unlock()
	for _, link := range links {
		h.closeLink(link, peerNodes[link], "node_removed", websocket.StatusPolicyViolation, "fabric_node_removed")
	}
	if removedNode != nil {
		removedNode.conn.close(websocket.StatusPolicyViolation, "fabric_node_removed")
	}
}

func (h *FabricHub) newConn(ws *websocket.Conn) *fabricConn {
	return &fabricConn{
		ws:        ws,
		scheduler: fabricwire.NewQueue(h.cfg.MaxQueuedEnvelopes, h.cfg.MaxQueuedBytes, h.cfg.MaxFrameBytes, h.cfg.Metrics),
		done:      make(chan struct{}),
	}
}

func (h *FabricHub) serve(ctx context.Context, conn *fabricConn, forward func([]byte, fabricwire.Envelope) error) error {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	go h.writeLoop(ctx, conn)
	conn.ws.SetReadLimit(h.cfg.MaxFrameBytes)
	for {
		messageType, data, err := conn.ws.Read(ctx)
		if err != nil {
			if websocket.CloseStatus(err) == websocket.StatusNormalClosure {
				return nil
			}
			return err
		}
		if messageType != websocket.MessageBinary {
			return fabricwire.ErrInvalidEnvelope
		}
		env, err := fabricwire.ParseEnvelope(data, h.cfg.MaxFrameBytes)
		if err != nil {
			return err
		}
		if err := forward(data, env); err != nil {
			return err
		}
	}
}

func (h *FabricHub) writeLoop(ctx context.Context, conn *fabricConn) {
	for {
		item, err := conn.scheduler.Next(ctx)
		if err != nil {
			return
		}
		writeCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
		startedAt := time.Now()
		err = conn.write(writeCtx, item.Data)
		cancel()
		h.cfg.Metrics.ObserveWrite(time.Since(startedAt), err)
		if err != nil {
			conn.close(websocket.StatusPolicyViolation, err.Error())
			return
		}
	}
}

func (h *FabricHub) forwardFromNode(ctx context.Context, from *fabricConn, data []byte, env fabricwire.Envelope) error {
	h.mu.RLock()
	link := h.links[env.LinkID]
	if link == nil || link.controller == nil {
		h.mu.RUnlock()
		return fabricwire.ErrPeerNotConnected
	}
	peer := link.controller
	h.mu.RUnlock()
	h.refreshLiveness(link)
	if err := peer.enqueue(ctx, data, env.Priority, env.StreamID); err != nil {
		return err
	}
	h.cfg.Metrics.FrameForwarded("node_to_controller", env.Priority, len(data))
	return nil
}

func (h *FabricHub) forwardFromController(ctx context.Context, from *fabricConn, data []byte, env fabricwire.Envelope) error {
	h.mu.RLock()
	link := h.links[env.LinkID]
	node := h.nodes[nodeKey(env.FabricID, env.NodeID)]
	if link == nil || link.controller != from || node == nil {
		h.mu.RUnlock()
		return fabricwire.ErrPeerNotConnected
	}
	peer := node.conn
	h.mu.RUnlock()
	h.refreshLiveness(link)
	if err := peer.enqueue(ctx, data, env.Priority, env.StreamID); err != nil {
		return err
	}
	h.cfg.Metrics.FrameForwarded("controller_to_node", env.Priority, len(data))
	return nil
}

func (h *FabricHub) dropNode(fabricID, nodeID string, conn *fabricConn) {
	conn.close(websocket.StatusNormalClosure, "node disconnected")
	h.mu.Lock()
	if node := h.nodes[nodeKey(fabricID, nodeID)]; node != nil && node.conn == conn {
		delete(h.nodes, nodeKey(fabricID, nodeID))
	}
	links := []*fabricLink{}
	for linkID, link := range h.links {
		if link.fabricID != fabricID || link.nodeID != nodeID {
			continue
		}
		links = append(links, link)
		delete(h.links, linkID)
	}
	h.mu.Unlock()
	// The Node socket is already gone, so only the Controllers need closing.
	for _, link := range links {
		h.closeLink(link, nil, "node_disconnected", websocket.StatusTryAgainLater, "fabric_node_offline")
	}
}

func (h *FabricHub) dropController(linkID string, conn *fabricConn) {
	conn.close(websocket.StatusNormalClosure, "controller disconnected")
	h.mu.Lock()
	link := h.links[linkID]
	if link != nil && link.controller == conn {
		link.controller = nil
		// The link stays claimable: a reconnecting Controller takes it over
		// without a new POST, but only within the claim deadline.
		h.armLifetimeLocked(link, h.cfg.LinkClaimTimeout, linkPhaseClaim, linkClosedClaimExpired)
	}
	h.mu.Unlock()
}

func (h *FabricHub) enqueueControl(conn *fabricConn, link *fabricLink, kind string, payload []byte) {
	encoded, err := fabricwire.Encode(fabricwire.Envelope{Version: fabricwire.ProtocolVersion, FabricID: link.fabricID, NodeID: link.nodeID, LinkID: link.linkID, Kind: kind, Priority: fabricwire.PriorityControl, Payload: payload}, h.cfg.MaxFrameBytes)
	if err == nil {
		ctx, cancel := context.WithTimeout(context.Background(), time.Second)
		defer cancel()
		_ = conn.enqueue(ctx, encoded, fabricwire.PriorityControl, "")
	}
}

func (conn *fabricConn) enqueue(ctx context.Context, data []byte, priority, streamID string) error {
	return conn.scheduler.EnqueueWait(ctx, conn.done, fabricwire.NewItem(data), priority, streamID)
}

func (conn *fabricConn) write(ctx context.Context, data []byte) error {
	conn.writeMu.Lock()
	defer conn.writeMu.Unlock()
	return conn.ws.Write(ctx, websocket.MessageBinary, data)
}

func (conn *fabricConn) close(status websocket.StatusCode, reason string) {
	conn.closeOnce.Do(func() {
		_ = conn.ws.Close(status, reason)
		conn.scheduler.Close()
		close(conn.done)
	})
}

func nodeKey(fabricID, nodeID string) string { return fabricID + "\x00" + nodeID }
