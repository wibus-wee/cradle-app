package agent

// Path negotiation and the lossless switch to a direct QUIC path.
//
// The contract is protocol/README.md § "Direct paths": kind-6 path-switch
// envelopes, the IPC path-control frame, the JSON path messages, and the QUIC
// profile. This file implements the state machine that contract describes; the
// transport underneath lives in internal/quiclane and is not negotiated here.
//
// # One state per link, in memory only
//
// Every IPC pipe owns a pathManager, and every link on that pipe owns one
// linkPath. Nothing is published to relayd: a candidate, a key, and a decision
// stay between the two agents and the two Cradle Servers that carry their path
// messages.
//
// # The outbound invariant
//
// A direction of a link is switched exactly once, by the side that owns it:
//
//  1. While the link is on the relay path, every envelope is queued for the
//     WebSocket and counted as outstanding until the writer has written it.
//  2. When a lane becomes ready the link enters phaseSwitching: new envelopes
//     go to the lane from then on, and the switch point — the next sequence
//     number this direction would have used — is frozen.
//  3. The barrier (one kind-6 envelope naming that switch point) is queued on
//     the relay path once the outstanding count reaches zero, so every envelope
//     with a lower sequence number is already written when the barrier is.
//  4. phaseDirect only changes where later envelopes go; the relayd socket
//     stays open for revocation and peer-close notification.
//
// The peer buffers what it receives on the lane until the barrier arrives on the
// relay path, then releases it in order. Nothing is replayed, deduplicated, or
// lost, and the two carriers never have to agree on a clock.
//
// # Failure never reaches a Cradle Server
//
// No candidate, a declined offer, a handshake that outlived its window, a key
// mismatch, or a QUIC error all leave the link on relayd. The Cradle Servers
// cannot tell the difference; only the data plane moves.

import (
	"context"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"sync"
	"time"

	"github.com/cradle/relayd/internal/fabricwire"
	"github.com/cradle/relayd/internal/quiclane"
)

const (
	// pathFrameType is the first body byte of an IPC path-control frame. A
	// Fabric v3 envelope starts with its version byte, 3, so the two frame
	// kinds are unambiguous on one connection.
	pathFrameType = 1

	// pathMessageType is the only `type` value the path-control frame carries.
	pathMessageType = "path-message"

	// maxPathPayloadBytes bounds one decoded path-message payload, as the
	// contract fixes it. A larger payload cannot be interpreted and is ignored:
	// it is a message the agent does not understand, not a framing defect.
	maxPathPayloadBytes = 8192
	// maxPathJSONBytes bounds the JSON body of one path-control frame. A path
	// message of the documented shape is at most ~11 KiB once its candidates
	// are base64ed, so this leaves room without accepting a 64 KiB frame.
	maxPathJSONBytes = 32 << 10

	// offerWindow bounds how long the negotiating agent keeps repeating its
	// offer. The Cradle Server silently drops path messages that arrive before
	// its Fabric session is ready, so an offer sent into that gap is lost by
	// design; repeating it for a bounded window is what makes a pre-ready offer
	// harmless instead of fatal. Eight seconds covers session setup several
	// times over and still ends long before a user would notice a path that
	// never materialises.
	offerWindow = 8 * time.Second

	// handshakeWindow bounds one QUIC handshake race. A candidate either
	// answers inside this window or the link stays on relayd; nothing waits on
	// a path that might still come up. It bounds a relayed race the same way:
	// the donor either forwards the handshake promptly or the path is not worth
	// having.
	handshakeWindow = 2 * time.Second

	// relayGrantWindow bounds how long the negotiating agent waits for its
	// Cradle Server to answer a relay-request with a relay-grant. The server may
	// refuse, and spending longer than this on a path that ranks below a direct
	// one is worse than staying on relayd.
	relayGrantWindow = 2 * time.Second

	// relayOfferWindow bounds the relayed offer round. The peer binds a slot
	// before it answers, so it is slower than a direct round and does not
	// deserve the direct round's eight seconds.
	relayOfferWindow = 4 * time.Second

	// defaultKeepaliveInterval is how often a switched link refreshes its relayd
	// path. relayd expires a claimed link that carries no envelope in either
	// direction for five minutes (FabricHubConfig.LinkIdleTimeout), and a link
	// whose envelopes all travel over QUIC sends the relayd socket nothing at
	// all. One minute leaves the floor refreshed five times inside the shortest
	// window an operator can configure before the default, and costs two tiny
	// control envelopes a minute.
	defaultKeepaliveInterval = time.Minute

	// maxPendingDirectFrames and maxPendingDirectBytes bound how much one link
	// may hold from the lane before the peer's barrier arrives. The barrier is
	// only milliseconds behind the first lane frame, so a link that exceeds this
	// is not slow — it is one whose barrier is never coming. Exceeding the bound
	// therefore fails the link closed instead of growing: the session tolerates
	// no loss, so holding more would only defer the same decision.
	maxPendingDirectFrames = 64
	maxPendingDirectBytes  = 4 << 20
)

// offerBackoffs is the retry schedule inside offerWindow: 250ms, 500ms, 1s, then
// every 2s until the window closes.
var offerBackoffs = []time.Duration{250 * time.Millisecond, 500 * time.Millisecond, time.Second, 2 * time.Second}

// Path-message types and the NAT classes of the contract's JSON.
const (
	pathMessageOffer   = "offer"
	pathMessageAccept  = "accept"
	pathMessageDecline = "decline"
)

// pathControlFrame is the JSON body of one IPC path-control frame. A path
// message carries its opaque payload base64url-encoded; the peer-relay control
// messages have their own fields, so every handler reads JSON, the raw body of
// the frame it was decoded from.
type pathControlFrame struct {
	Type    string `json:"type"`
	LinkID  string `json:"linkId"`
	Payload string `json:"payload"`
	// JSON is the frame body as it arrived. It is not encoded.
	JSON []byte `json:"-"`
}

// pathCandidate is one address a peer may dial.
type pathCandidate struct {
	Kind string `json:"kind"`
	Addr string `json:"addr"`
}

// pathMessage is the payload of an inner kind-6 frame: the two agents'
// negotiation vocabulary. `switchFromSeq` is advisory on offer and accept — the
// sender of a direction decides its own switch point, and the authoritative one
// is the barrier envelope — so it is omitted from a decline.
//
// `relay` is present only on a relayed round. It carries the allocation the
// controller obtained, so the target binds the other slot without asking relayd
// for anything; the grant is therefore never visible outside the two Cradle
// Servers' encrypted session.
type pathMessage struct {
	Version       int             `json:"version"`
	Type          string          `json:"type"`
	NATClass      string          `json:"natClass"`
	QuicKey       string          `json:"quicKey"`
	Candidates    []pathCandidate `json:"candidates,omitempty"`
	Relay         *pathRelay      `json:"relay,omitempty"`
	SwitchFromSeq uint32          `json:"switchFromSeq,omitempty"`
}

// pathRelay is one allocation as the two agents exchange it.
type pathRelay struct {
	Grant     string   `json:"grant"`
	Endpoints []string `json:"endpoints"`
}

// pathSwitchMessage is the payload of the kind-6 barrier envelope. A keepalive
// reuses the same envelope kind and payload shape but carries keepalive instead
// of a switch point: it exists only to keep relayd's idle window from expiring
// a link whose envelopes have moved to the direct path.
type pathSwitchMessage struct {
	Version          int    `json:"version"`
	SwitchingFromSeq uint32 `json:"switchingFromSeq,omitempty"`
	Keepalive        bool   `json:"keepalive,omitempty"`
}

// wireNATClass maps this agent's mapping classification onto the contract's
// enum. reachability.go deliberately cannot tell an endpoint-independent from
// an address-dependent mapping — that needs two STUN destinations and relayd
// offers one — so anything translated is reported as unknown rather than as a
// claim the race would have to disprove.
func wireNATClass(class NATClass) string {
	switch class {
	case NATNone:
		return "easy"
	default:
		return "unknown"
	}
}

// outPhase is where one link's outbound envelopes go.
type outPhase int

const (
	// phaseRelay is the relayd-only path, which is also the state of a link
	// whose direct path never came up.
	phaseRelay outPhase = iota
	// phaseSwitching means a lane exists and carries every new envelope, but
	// the barrier that tells the peer to start releasing them has not been
	// written yet.
	phaseSwitching
	// phaseDirect means the barrier is queued; the lane carries everything.
	phaseDirect
)

// pendingFrame is one lane frame held until the peer's barrier arrives.
type pendingFrame struct {
	data     []byte
	priority string
	streamID string
}

// linkPath is the direct-path state of one Fabric link on one IPC pipe.
//
// Both directions are tracked here but switched independently: `phase` and
// `barrierSeq` describe this side's outbound direction, `barrierSeen` and
// `pending` describe the peer's.
type linkPath struct {
	manager *pathManager
	linkID  string

	mu sync.Mutex
	// nextSeq is the sequence number this direction will use next: the highest
	// sequence forwarded so far plus one. The Fabric session numbers one
	// direction of one link monotonically, so this is the switch point.
	nextSeq uint32
	// outstanding counts envelopes queued on the relay path that the writer has
	// not written yet. The barrier may only be queued at zero.
	outstanding int
	// drained is non-nil while the switch is waiting for that count to reach
	// zero; the relay writer closes it. One waiter per link, so a single-shot
	// channel is enough.
	drained chan struct{}
	phase   outPhase
	lane    *quiclane.Lane
	// barrierSeq is the switch point frozen when the lane became ready.
	barrierSeq uint32
	// laneCleanup releases the socket a relayed lane owns, when the link ends.
	laneCleanup func()

	// offered and accepting make the negotiation idempotent: the offer retry
	// loop and repeated offers must not start a second race.
	offered bool
	// acceptingFor names the carrier whose accept race is running, so a link
	// can have one on the shared transport and one on a relayed lane.
	acceptingFor laneSource

	// Relay state. relayRequested makes the allocation request single-shot per
	// link; relayAllocation is the grant this link holds (from its own Cradle
	// Server or from the peer's offer); relayBound records a successful bind.
	relayRequested  bool
	relayAllocation *relayAllocation
	relayGrantReady chan struct{}
	relayBinding    bool
	relayBound      bool
	relayLaneSet    *relayLane
	// replies carries accept/decline messages to the offer loop. It is
	// buffered and written without blocking: a dropped reply only means one
	// more retry.
	replies chan pathMessage

	// barrierSeen is set when the peer's barrier arrived on the relay path;
	// until then every lane frame is held in pending.
	barrierSeen  bool
	pending      []pendingFrame
	pendingBytes int
	// lastRelayWrite is when this link last put an envelope on the relay path,
	// keepalives included. It is what the keepalive loop reads to decide
	// whether relayd has been told anything lately.
	lastRelayWrite time.Time
}

// newLinkPath prepares the state of one link.
func newLinkPath(manager *pathManager, linkID string) *linkPath {
	return &linkPath{
		manager:        manager,
		linkID:         linkID,
		replies:        make(chan pathMessage, 4),
		lastRelayWrite: time.Now(),
	}
}

// session is the pipe this link belongs to.
func (l *linkPath) session() *session { return l.manager.session }

// switchPoint reports the sequence number the next outbound envelope will carry.
func (l *linkPath) switchPoint() uint32 {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.nextSeq
}

// routeOutbound sends one outbound envelope the way the link's phase decides.
// It is the single place that decides between the two carriers, which is what
// makes the switch atomic: an envelope either belongs to the relay path (and is
// counted there) or to the lane, never to both.
func (l *linkPath) routeOutbound(ctx context.Context, env fabricwire.Envelope, body []byte) error {
	l.mu.Lock()
	if env.Seq >= l.nextSeq {
		l.nextSeq = env.Seq + 1
	}
	phase, lane := l.phase, l.lane
	l.mu.Unlock()

	if phase == phaseRelay || lane == nil {
		return l.session().enqueueRelay(ctx, l, body, env.Priority, env.StreamID)
	}
	// The lane frames the envelope itself (protocol/README.md § "QUIC
	// profile": the same 4-byte prefix). Blocking here is backpressure on the
	// Cradle Server, never a drop.
	return lane.Send(body)
}

// enqueueRelay accounts one envelope for the relay path and queues it.
func (s *session) enqueueRelay(ctx context.Context, link *linkPath, body []byte, priority, streamID string) error {
	item := fabricwire.NewItem(body)
	// The writer needs to know which link an item belonged to in order to
	// release a waiting switch; nothing else reads the tag.
	item.Tag = link.linkID
	link.mu.Lock()
	link.outstanding++
	link.mu.Unlock()
	if err := s.out.EnqueueWait(ctx, s.done, item, priority, streamID); err != nil {
		link.mu.Lock()
		link.outstanding--
		link.mu.Unlock()
		return err
	}
	return nil
}

// relayWrote releases one envelope from a link's outstanding count and wakes a
// switch that was waiting for the relay path to go quiet. It is also the point
// where the link records that relayd has just seen traffic.
func (p *pathManager) relayWrote(tag string) {
	if tag == "" {
		return
	}
	link := p.lookup(tag)
	if link == nil {
		return
	}
	link.mu.Lock()
	link.lastRelayWrite = time.Now()
	if link.outstanding > 0 {
		link.outstanding--
	}
	if link.outstanding == 0 && link.drained != nil {
		close(link.drained)
		link.drained = nil
	}
	link.mu.Unlock()
}

// laneReady installs a finished QUIC handshake on the link and starts both
// loops that make it a path: one reading the lane, one switching the outbound
// direction.
// laneReady installs a finished handshake on the link. cleanup, when non-nil,
// tears down the socket a relayed lane owns; it runs when the link ends, because
// the transport does not own that socket.
func (l *linkPath) laneReady(ctx context.Context, lane *quiclane.Lane, cleanup func()) {
	l.mu.Lock()
	if ctx.Err() != nil || l.phase != phaseRelay || l.lane != nil {
		l.mu.Unlock()
		_ = lane.CloseWithError(errors.New("agent: link already has a path"))
		if cleanup != nil {
			cleanup()
		}
		return
	}
	l.lane = lane
	l.laneCleanup = cleanup
	l.phase = phaseSwitching
	l.barrierSeq = l.nextSeq
	l.mu.Unlock()

	s := l.session()
	s.bg.Add(2)
	go func() {
		defer s.bg.Done()
		l.receiveLane(ctx, lane)
	}()
	go func() {
		defer s.bg.Done()
		l.commitSwitch(ctx)
	}()
}

// awaitRelayDrain waits until every envelope queued for the relay path before
// the switch has been written, so the barrier cannot overtake one of them.
func (l *linkPath) awaitRelayDrain(ctx context.Context) error {
	for {
		l.mu.Lock()
		if l.outstanding == 0 {
			l.mu.Unlock()
			return nil
		}
		wait := l.drained
		if wait == nil {
			wait = make(chan struct{})
			l.drained = wait
		}
		l.mu.Unlock()
		select {
		case <-wait:
		case <-ctx.Done():
			return ctx.Err()
		}
	}
}

// commitSwitch writes the barrier on the relay path and then declares the link
// direct. Nothing new can enter the relay path for this link after laneReady —
// routeOutbound switched to the lane — so the drain is monotonic and the
// barrier is ordered behind every envelope with a lower sequence number.
func (l *linkPath) commitSwitch(ctx context.Context) {
	s := l.session()
	if err := l.awaitRelayDrain(ctx); err != nil {
		return
	}
	l.mu.Lock()
	seq := l.barrierSeq
	l.mu.Unlock()
	payload, err := json.Marshal(pathSwitchMessage{Version: 1, SwitchingFromSeq: seq})
	if err != nil {
		s.fail("path_barrier_encode_failed", err)
		return
	}
	barrier, err := fabricwire.Encode(fabricwire.Envelope{
		Version:  fabricwire.ProtocolVersion,
		FabricID: s.auth.FabricID,
		NodeID:   s.auth.NodeID,
		LinkID:   l.linkID,
		Seq:      seq,
		Kind:     fabricwire.KindLinkSwitch,
		Priority: fabricwire.PriorityControl,
		Payload:  payload,
	}, MaxFrameBytes)
	if err != nil {
		s.fail("path_barrier_encode_failed", err)
		return
	}
	if err := s.enqueueRelay(ctx, l, barrier, fabricwire.PriorityControl, ""); err != nil {
		return
	}
	l.mu.Lock()
	// A pipe that closed while the barrier was being queued has already reset
	// the phase; it must not be resurrected here.
	if l.phase == phaseSwitching {
		l.phase = phaseDirect
	}
	l.mu.Unlock()
	s.cfg.Logger.Debug("fabric agent switched link to a direct path",
		"role", s.auth.Role, "linkId", l.linkID, "switchingFromSeq", seq)
}

// receiveLane is the lane's only reader. Every frame is forwarded to the Cradle
// Server in the order the lane delivered it, once the peer's barrier says the
// relay path has handed over.
func (l *linkPath) receiveLane(ctx context.Context, lane *quiclane.Lane) {
	s := l.session()
	for {
		frame, err := lane.Receive(ctx)
		if err != nil {
			if ctx.Err() != nil || errors.Is(err, context.Canceled) {
				return
			}
			// Path death after a lane existed is link death: the contract has
			// no fallback inside a live link and no replay.
			s.fail("direct_path_failed", err)
			return
		}
		env, err := fabricwire.ParseEnvelope(frame, MaxFrameBytes)
		if err != nil {
			s.fail("invalid_direct_envelope", err)
			return
		}
		if !s.routeMatches(env) {
			s.fail("direct_route_mismatch", fmt.Errorf("envelope %s/%s/%s does not belong to this pipe", env.FabricID, env.NodeID, env.LinkID))
			return
		}
		if env.Kind == fabricwire.KindLinkSwitch {
			// Barriers travel on the relay path; one here is a peer defect we
			// can ignore without losing anything.
			continue
		}
		if err := l.deliverDirect(ctx, frame, env); err != nil {
			if ctx.Err() != nil {
				return
			}
			s.fail("direct_reorder_overflow", err)
			return
		}
	}
}

// deliverDirect buffers or forwards one lane frame.
//
// Before the peer's barrier arrives, buffering is what makes the switch
// lossless; after it, forwarding is what keeps the link live. Both happen under
// the link lock so a frame cannot be forwarded ahead of one still waiting.
//
// A link that fills the buffer has lost its barrier, not fallen behind: the
// barrier is written immediately after the switch point, so a link that is
// still waiting after 64 frames is one whose relayd path died while its QUIC
// path stayed up. The link fails closed there, exactly as it would if the lane
// had died, because the session cannot skip what is stuck in the buffer.
func (l *linkPath) deliverDirect(ctx context.Context, frame []byte, env fabricwire.Envelope) error {
	l.mu.Lock()
	if l.barrierSeen {
		l.mu.Unlock()
		return l.session().enqueueIn(ctx, frame, env.Priority, env.StreamID)
	}
	if len(l.pending) >= maxPendingDirectFrames || l.pendingBytes+len(frame) > maxPendingDirectBytes {
		l.mu.Unlock()
		return fmt.Errorf("agent: link %s holds %d direct frames without a barrier: %w",
			l.linkID, maxPendingDirectFrames, errReorderOverflow)
	}
	l.pending = append(l.pending, pendingFrame{data: frame, priority: env.Priority, streamID: env.StreamID})
	l.pendingBytes += len(frame)
	l.mu.Unlock()
	return nil
}

// errReorderOverflow reports a link that received more lane frames than the
// reorder buffer allows before the peer's barrier arrived.
var errReorderOverflow = errors.New("direct reorder buffer overflow")

// peerBarrier handles the peer's kind-6 envelope: it releases everything that
// arrived on the lane before it, in lane order, and then lets later frames pass
// straight through. A keepalive kind-6 envelope is consumed and changes
// nothing — it exists only to keep relayd from expiring an idle link, and
// treating it as a barrier would release frames the peer has not handed over.
//
// The flush holds the link lock so a lane frame that arrives concurrently
// cannot be forwarded before one that is still buffered.
func (l *linkPath) peerBarrier(ctx context.Context, payload []byte) error {
	var message pathSwitchMessage
	parsed := true
	if err := json.Unmarshal(payload, &message); err != nil {
		// A barrier we cannot read is still a barrier: the peer switched, so
		// releasing the lane is the only way to keep the link moving.
		parsed = false
		l.session().cfg.Logger.Debug("fabric agent could not read a path barrier", "linkId", l.linkID, "error", err)
	}
	if parsed && message.Keepalive {
		return nil
	}

	l.mu.Lock()
	if l.barrierSeen {
		l.mu.Unlock()
		return nil
	}
	l.barrierSeen = true
	pending := l.pending
	l.pending = nil
	l.pendingBytes = 0
	s := l.session()
	s.cfg.Logger.Debug("fabric agent released a direct path",
		"role", s.auth.Role, "linkId", l.linkID, "buffered", len(pending), "switchingFromSeq", message.SwitchingFromSeq)
	for _, frame := range pending {
		if err := s.enqueueIn(ctx, frame.data, frame.priority, frame.streamID); err != nil {
			l.mu.Unlock()
			return err
		}
	}
	l.mu.Unlock()
	return nil
}

// close releases the link's lane. The session calls it once, on the way down.
func (l *linkPath) close() {
	l.mu.Lock()
	lane := l.lane
	cleanup := l.laneCleanup
	l.lane = nil
	l.laneCleanup = nil
	relayed := l.relayLaneSet
	l.relayLaneSet = nil
	phase := l.phase
	l.phase = phaseRelay
	l.mu.Unlock()
	if relayed != nil {
		relayed.close()
	}
	if lane != nil && phase != phaseRelay {
		_ = lane.CloseWithError(errors.New("agent: pipe closed"))
	}
	if cleanup != nil {
		cleanup()
	}
}

// startOffer begins the establishment race for this link. Only the Controller's
// agent negotiates: the Cradle Server has one session per link on that side, and
// the first envelope it sends is the signal that the session exists.
func (l *linkPath) startOffer(ctx context.Context) {
	l.mu.Lock()
	if l.offered {
		l.mu.Unlock()
		return
	}
	l.offered = true
	l.mu.Unlock()

	s := l.session()
	s.bg.Add(1)
	go func() {
		defer s.bg.Done()
		l.negotiate(ctx)
	}()
}

// laneSource is one carrier a path can run on: the agent's shared QUIC
// transport for a direct path, or one dedicated socket for a relayed one.
type laneSource interface {
	// key is the Ed25519 key this round advertises as `quicKey`; the peer pins
	// the lane's certificate to it.
	key() string
	// candidates are the addresses a peer may dial directly. A relayed lane has
	// none: both ends address the donor.
	candidates() candidateSet
	dial(ctx context.Context, peerAddr, peerKey string) (*quiclane.Lane, error)
	// accept waits for the peer's inbound lane, pinned to peerKey.
	accept(ctx context.Context, peerKey string) (*quiclane.Lane, error)
}

// negotiate runs the race in rank order, which is how the contract's ordering
// rule is enforced structurally rather than by comparing scores:
//
//  1. A direct path is attempted first and stops the race when it works.
//  2. Only after that attempt fails does the agent ask for an allocation, so a
//     link that has a direct path never spends a donor's capacity.
//  3. The relayed path, when it binds and its lane comes up, switches the link
//     exactly like a direct one.
//  4. Everything else stays on relayd, which was never interrupted.
func (l *linkPath) negotiate(ctx context.Context) {
	if lanes, err := l.session().lanes(); err == nil {
		if l.runOffer(ctx, lanes, nil, offerWindow) {
			return
		}
	}
	// The direct attempt failed, or could not be made at all — an agent whose
	// shared socket belongs to its relay role still has a relayed lane to try.
	l.negotiateRelayed(ctx)
}

// negotiateRelayed is the lower-ranked half of the race.
func (l *linkPath) negotiateRelayed(ctx context.Context) {
	s := l.session()
	if s.agent.directRuntime() == nil {
		// UDP is off entirely: no direct path, no relayed path.
		return
	}
	// Ask once, and only now: the request is what spends a donor's capacity.
	l.requestRelay(ctx)
	allocation, ok := l.awaitRelayGrant(ctx, relayGrantWindow)
	if !ok {
		return
	}
	lane := l.bindRelaySlot(ctx)
	if lane == nil {
		s.cfg.Logger.Debug("fabric agent could not bind a relay slot", "linkId", l.linkID)
		return
	}
	// The lane's socket belongs to this round until the switch adopts it.
	installed := l.runOffer(ctx, lane, &allocation, relayOfferWindow)
	if installed {
		return
	}
	lane.close()
}

// requestRelay asks the Cradle Server for one allocation for this link, at most
// once per link. The contract makes the request single-shot so a link that
// already has a path cannot consume capacity by retrying.
func (l *linkPath) requestRelay(ctx context.Context) {
	l.mu.Lock()
	if l.relayRequested {
		l.mu.Unlock()
		return
	}
	l.relayRequested = true
	l.mu.Unlock()
	if err := l.session().sendRelayRequest(ctx, l.linkID); err != nil {
		l.session().cfg.Logger.Debug("fabric agent could not ask for a relay allocation",
			"linkId", l.linkID, "error", err)
	}
}

// runOffer repeats one offer round on a backoff until a reply arrives or the
// window closes, and reports whether a lane came up. Repeating is not optional:
// the Cradle Server drops a path message that arrives before its session is
// ready, so the first offers of a session are expected to be lost.
//
// A relayed round carries the allocation, so the peer binds the other slot and
// both sides then race the same pinned-key handshake — the only difference from
// a direct round is which addresses the dialer tries.
func (l *linkPath) runOffer(ctx context.Context, lanes laneSource, relay *relayAllocation, window time.Duration) bool {
	s := l.session()
	deadline := time.Now().Add(window)
	local := lanes.candidates()
	for attempt := 0; ; attempt++ {
		message := pathMessage{
			Version:       1,
			Type:          pathMessageOffer,
			NATClass:      wireNATClass(local.natClass),
			QuicKey:       lanes.key(),
			SwitchFromSeq: l.switchPoint(),
		}
		if relay != nil {
			message.Relay = relay.wire()
		} else {
			message.Candidates = local.wire()
		}
		if err := s.sendPathMessage(ctx, l.linkID, message); err != nil {
			return false
		}
		wait := offerBackoffs[min(max(attempt, 0), len(offerBackoffs)-1)]
		if remaining := time.Until(deadline); remaining <= 0 {
			return false
		} else if remaining < wait {
			wait = remaining
		}
		timer := time.NewTimer(wait)
		select {
		case reply := <-l.replies:
			timer.Stop()
			switch reply.Type {
			case pathMessageAccept:
				return l.dial(ctx, lanes, reply, relay)
			case pathMessageDecline:
				s.cfg.Logger.Debug("fabric agent path offer declined", "linkId", l.linkID, "relayed", relay != nil)
				return false
			}
			// An unknown reply type is ignored, like any other path message
			// this agent cannot interpret: keep offering.
			attempt--
		case <-timer.C:
		case <-ctx.Done():
			timer.Stop()
			return false
		}
		if !time.Now().Before(deadline) {
			return false
		}
		// A STUN probe that finished after the first offer adds a candidate
		// the earlier attempt could not carry.
		local = lanes.candidates()
	}
}

// dial races the handshake against every address the round offers, inside one
// window, and reports whether a lane came up.
func (l *linkPath) dial(ctx context.Context, lanes laneSource, reply pathMessage, relay *relayAllocation) bool {
	if reply.QuicKey == "" {
		return false
	}
	var addresses []string
	if relay != nil {
		// A relayed lane addresses the donor; the donor forwards to the peer's
		// pinned slot, so the peer's own candidates are irrelevant here.
		addresses = relay.endpoints
	} else {
		for _, candidate := range reply.Candidates {
			addresses = append(addresses, candidate.Addr)
		}
	}
	if len(addresses) == 0 {
		return false
	}
	raceCtx, cancel := context.WithTimeout(ctx, handshakeWindow)
	defer cancel()
	for _, address := range addresses {
		lane, err := lanes.dial(raceCtx, address, reply.QuicKey)
		if err != nil {
			if raceCtx.Err() != nil {
				return false
			}
			l.session().cfg.Logger.Debug("fabric agent path dial failed",
				"linkId", l.linkID, "address", address, "relayed", relay != nil, "error", err)
			continue
		}
		l.laneReady(ctx, lane, l.relayLaneCleanup(lanes))
		return true
	}
	return false
}

// relayLaneCleanup returns the teardown for a relayed lane's socket, or nil for
// a shared transport that outlives the link.
func (l *linkPath) relayLaneCleanup(source laneSource) func() {
	if relayLane, ok := source.(*relayLane); ok {
		return relayLane.close
	}
	return nil
}

// startAccept waits for the dialer's lane. It is idempotent but re-armable: a
// repeated offer after a window that produced nothing starts a fresh race.
func (l *linkPath) startAccept(ctx context.Context, lanes laneSource, peerKey string) {
	l.mu.Lock()
	// One accept per carrier, not one per link: the direct round's accept may
	// still be waiting on the shared transport when the relayed round starts,
	// and refusing the second race would leave the relayed lane unanswered.
	if l.acceptingFor == lanes || l.lane != nil {
		l.mu.Unlock()
		return
	}
	l.acceptingFor = lanes
	l.mu.Unlock()

	s := l.session()
	s.bg.Add(1)
	go func() {
		defer s.bg.Done()
		acceptCtx, cancel := context.WithTimeout(ctx, handshakeWindow)
		defer cancel()
		lane, err := lanes.accept(acceptCtx, peerKey)
		l.mu.Lock()
		if l.acceptingFor == lanes {
			l.acceptingFor = nil
		}
		l.mu.Unlock()
		if err != nil {
			return
		}
		l.laneReady(ctx, lane, l.relayLaneCleanup(lanes))
	}()
}

// answerOffer is the accepting side's half of the negotiation.
//
// A relayed offer carries an allocation, and the target binds its slot before
// it answers: the peer's first handshake datagram has to arrive from a pinned
// address or the donor drops it. Binding can take a moment, so a relayed offer
// is always answered off the IPC reader's goroutine.
func (l *linkPath) answerOffer(ctx context.Context, message pathMessage) {
	s := l.session()
	decline := func(reason string) {
		s.cfg.Logger.Debug("fabric agent declining a path offer", "linkId", l.linkID, "reason", reason)
		_ = s.sendPathMessage(ctx, l.linkID, pathMessage{Version: 1, Type: pathMessageDecline})
	}

	if message.QuicKey == "" {
		decline("offer carried no quicKey")
		return
	}
	if message.Relay != nil {
		l.markRelayGrant(relayAllocation{grant: message.Relay.Grant, endpoints: message.Relay.Endpoints})
		relayed := l.bindRelaySlot(ctx)
		if relayed == nil {
			decline("could not bind the relay slot")
			return
		}
		// Register the accept before the message leaves: the peer dials the
		// donor as soon as it reads the accept, and the donor drops anything
		// from an address that has not bound.
		l.startAccept(ctx, relayed, message.QuicKey)
		accept := pathMessage{
			Version:       1,
			Type:          pathMessageAccept,
			NATClass:      wireNATClass(NATUnknown),
			SwitchFromSeq: l.switchPoint(),
			QuicKey:       relayed.key(),
			Relay:         message.Relay,
		}
		if err := s.sendPathMessage(ctx, l.linkID, accept); err != nil {
			s.cfg.Logger.Debug("fabric agent could not answer a relayed offer", "linkId", l.linkID, "error", err)
		}
		return
	}
	lanes, err := s.lanes()
	if err != nil {
		decline("this agent cannot run a lane")
		return
	}
	local := lanes.candidates()
	if len(local.items) == 0 {
		decline("this machine has no usable candidate")
		return
	}
	// Register the accept before the message leaves: the peer dials as soon as
	// it reads it, and the listener refuses a connection whose key nobody is
	// waiting for.
	l.startAccept(ctx, lanes, message.QuicKey)
	accept := pathMessage{
		Version:       1,
		Type:          pathMessageAccept,
		NATClass:      wireNATClass(local.natClass),
		SwitchFromSeq: l.switchPoint(),
		QuicKey:       lanes.key(),
		Candidates:    local.wire(),
	}
	if err := s.sendPathMessage(ctx, l.linkID, accept); err != nil {
		s.cfg.Logger.Debug("fabric agent could not answer a path offer", "linkId", l.linkID, "error", err)
	}
}

// pathManager owns the direct-path state of every link on one IPC pipe.
type pathManager struct {
	session *session

	mu    sync.Mutex
	links map[string]*linkPath
}

// newPathManager prepares the path state of one pipe.
func newPathManager(s *session) *pathManager {
	return &pathManager{session: s, links: map[string]*linkPath{}}
}

// link returns the state of one link, creating it on first use.
func (p *pathManager) link(linkID string) *linkPath {
	p.mu.Lock()
	defer p.mu.Unlock()
	if link := p.links[linkID]; link != nil {
		return link
	}
	link := newLinkPath(p, linkID)
	p.links[linkID] = link
	return link
}

// lookup returns the state of a link that already exists, or nil.
func (p *pathManager) lookup(linkID string) *linkPath {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.links[linkID]
}

// routeOutbound hands one outbound envelope to its link and starts the
// negotiation the first time a Controller-pipe link carries traffic.
func (p *pathManager) routeOutbound(ctx context.Context, env fabricwire.Envelope, body []byte) error {
	link := p.link(env.LinkID)
	if p.session.auth.controller() {
		link.startOffer(ctx)
	}
	return link.routeOutbound(ctx, env, body)
}

// peerBarrier handles a kind-6 envelope from the relay path. It is never
// forwarded to the Cradle Server.
func (p *pathManager) peerBarrier(ctx context.Context, env fabricwire.Envelope) {
	if p.session.auth.controller() && env.LinkID != p.session.auth.LinkID {
		return
	}
	if err := p.link(env.LinkID).peerBarrier(ctx, env.Payload); err != nil && ctx.Err() == nil {
		p.session.cfg.Logger.Debug("fabric agent could not release a direct path", "error", err)
	}
}

// keepaliveLoop refreshes relayd's view of every link whose envelopes have
// moved to the direct path.
//
// relayd expires a claimed link that carries no envelope in either direction for
// LinkIdleTimeout (five minutes by default), and it only refreshes that timer on
// envelopes it forwards. After a successful switch the relayd socket carries
// nothing, so without this the floor would revoke a perfectly healthy link
// mid-conversation. The keepalive is a liveness signal for the floor, not a path
// probe: it tells relayd the link is still here and means nothing to the peer,
// which consumes it without touching its switch state.
func (p *pathManager) keepaliveLoop(ctx context.Context, interval time.Duration) {
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			for _, link := range p.snapshot() {
				link.sendKeepalive(ctx, interval)
			}
		}
	}
}

// sendKeepalive puts one kind-6 keepalive on the link's relay path, unless the
// link is not direct or relayd has already seen something from it this interval.
func (l *linkPath) sendKeepalive(ctx context.Context, interval time.Duration) {
	l.mu.Lock()
	idle := time.Since(l.lastRelayWrite) >= interval
	direct := l.phase == phaseDirect
	l.mu.Unlock()
	if !direct || !idle {
		return
	}
	payload, err := json.Marshal(pathSwitchMessage{Version: 1, Keepalive: true})
	if err != nil {
		return
	}
	s := l.session()
	keepalive, err := fabricwire.Encode(fabricwire.Envelope{
		Version:  fabricwire.ProtocolVersion,
		FabricID: s.auth.FabricID,
		NodeID:   s.auth.NodeID,
		LinkID:   l.linkID,
		Kind:     fabricwire.KindLinkSwitch,
		Priority: fabricwire.PriorityControl,
		Payload:  payload,
	}, MaxFrameBytes)
	if err != nil {
		return
	}
	if err := s.enqueueRelay(ctx, l, keepalive, fabricwire.PriorityControl, ""); err != nil {
		return
	}
}

// snapshot lists the links whose path state already exists.
func (p *pathManager) snapshot() []*linkPath {
	p.mu.Lock()
	defer p.mu.Unlock()
	links := make([]*linkPath, 0, len(p.links))
	for _, link := range p.links {
		links = append(links, link)
	}
	return links
}

// close releases every link's lane at teardown.
func (p *pathManager) close() {
	for _, link := range p.snapshot() {
		link.close()
	}
}

// handlePathMessage routes one path message to its link. A message for a link
// this pipe does not carry, or one it cannot interpret, is ignored: no path
// message may ever end a link.
func (p *pathManager) handlePathMessage(ctx context.Context, linkID string, payload []byte) {
	if linkID == "" {
		return
	}
	if p.session.auth.controller() && linkID != p.session.auth.LinkID {
		// A Controller pipe carries exactly one link.
		return
	}
	var message pathMessage
	if err := json.Unmarshal(payload, &message); err != nil || message.Version != 1 {
		return
	}
	switch message.Type {
	case pathMessageOffer:
		// A Node pipe multiplexes links, and the offer can arrive before the
		// first envelope for that link, so an offer is what creates its state.
		link := p.link(linkID)
		if message.Relay != nil {
			// Binding a relay slot is a network round trip, so a relayed offer
			// must not be answered on the reader that carries every other link
			// of this pipe.
			s := p.session
			s.spawn(ctx, func(ctx context.Context) { link.answerOffer(ctx, message) })
			return
		}
		link.answerOffer(ctx, message)
	case pathMessageAccept, pathMessageDecline:
		link := p.lookup(linkID)
		if link == nil {
			return
		}
		select {
		case link.replies <- message:
		default:
			// The offer loop is between attempts; the next offer will get an
			// answer of its own.
		}
	}
}

// sendPathMessage writes one path message to the Cradle Server, which relays it
// verbatim through the link's encrypted session to the peer's agent.
func (s *session) sendPathMessage(ctx context.Context, linkID string, message pathMessage) error {
	payload, err := json.Marshal(message)
	if err != nil {
		return err
	}
	if len(payload) > maxPathPayloadBytes {
		return fmt.Errorf("agent: path message is %d bytes, want at most %d", len(payload), maxPathPayloadBytes)
	}
	frame, err := encodePathFrame(pathControlFrame{
		Type:    pathMessageType,
		LinkID:  linkID,
		Payload: base64.RawURLEncoding.EncodeToString(payload),
	})
	if err != nil {
		return err
	}
	// Path frames share the IPC writer with envelopes but not their ordering:
	// they are not part of the session's byte stream, and control priority keeps
	// them from waiting behind bulk data. The writer only ever sees complete
	// frames, so the length prefix goes on here, exactly as it does for an
	// envelope.
	return s.in.EnqueueWait(ctx, s.done, fabricwire.NewItem(encodeFrame(frame)), fabricwire.PriorityControl, "")
}

// encodePathFrame serializes one path-control frame: type byte, big-endian JSON
// length, JSON body.
func encodePathFrame(frame pathControlFrame) ([]byte, error) {
	body, err := json.Marshal(frame)
	if err != nil {
		return nil, err
	}
	return encodePathFrameJSON(body)
}

// encodePathFrameJSON frames one already-encoded control JSON body.
func encodePathFrameJSON(body []byte) ([]byte, error) {
	if len(body) == 0 || len(body) > maxPathJSONBytes {
		return nil, fmt.Errorf("agent: path frame is %d bytes, want 1..%d", len(body), maxPathJSONBytes)
	}
	out := make([]byte, 3+len(body))
	out[0] = pathFrameType
	binary.BigEndian.PutUint16(out[1:3], uint16(len(body)))
	copy(out[3:], body)
	return out, nil
}

// decodePathFrame validates and decodes one path-control frame body. Every
// error it returns is a framing defect, which the contract makes fatal for the
// connection.
func decodePathFrame(body []byte) (pathControlFrame, error) {
	if len(body) < 3 {
		return pathControlFrame{}, fmt.Errorf("path frame is %d bytes, want at least 3", len(body))
	}
	length := int(binary.BigEndian.Uint16(body[1:3]))
	if length < 1 || length > maxPathJSONBytes || len(body) != 3+length {
		return pathControlFrame{}, fmt.Errorf("path frame length %d does not match its %d-byte body", length, len(body)-3)
	}
	var frame pathControlFrame
	raw := body[3:]
	if err := json.Unmarshal(raw, &frame); err != nil {
		return pathControlFrame{}, fmt.Errorf("path frame JSON: %w", err)
	}
	frame.JSON = raw
	return frame, nil
}

// handlePathFrame processes one inbound path-control frame. The JSON type
// selects the message: a path message for a link, or one of the peer-relay
// control messages. A frame the agent cannot interpret is ignored; a malformed
// frame — bad length, unreadable JSON — is a protocol error.
func (s *session) handlePathFrame(ctx context.Context, body []byte) error {
	frame, err := decodePathFrame(body)
	if err != nil {
		return err
	}
	switch frame.Type {
	case pathMessageType:
		return s.handlePathMessageFrame(ctx, frame)
	case relayConfigType:
		s.handleRelayConfig(ctx, frame.JSON)
	case relayGrantType:
		s.handleRelayGrant(ctx, frame.JSON)
	default:
		// A control message this agent has no handler for is not a defect:
		// the contract's set grows, and an unknown type must never fail a link.
	}
	return nil
}

// handlePathMessageFrame decodes and routes one opaque path message.
func (s *session) handlePathMessageFrame(ctx context.Context, frame pathControlFrame) error {
	payload, err := base64.RawURLEncoding.DecodeString(frame.Payload)
	if err != nil || len(payload) == 0 || len(payload) > maxPathPayloadBytes {
		// A payload this agent cannot read is a message it does not
		// understand, not a framing defect: the connection survives and the
		// link stays where it is.
		return nil
	}
	s.paths.handlePathMessage(ctx, frame.LinkID, payload)
	return nil
}
