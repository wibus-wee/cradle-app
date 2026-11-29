package agent

// Peer relays: the donor role and the grantholder role, per
// protocol/README.md § "Peer relays".
//
// The agent holds no Fabric keys, so it neither asks relayd for an allocation
// nor decides who may relay. It does two much smaller things:
//
//   - Donor: when its Cradle Server says `relay-config` with `enabled: true`, it
//     runs relayrole.Serve on the shared UDP socket and enforces its own caps.
//   - Grantholder: when the session needs a relayed path, it binds the slot its
//     role owns against the donor and lets the same pinned-key QUIC lane run
//     over the donor's forwarding.
//
// The allocation itself travels inside the encrypted Fabric session: the
// controller puts the grant in its `offer`, so the target binds the other slot
// without ever asking relayd anything.

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/netip"
	"strings"
	"sync"
	"time"

	"github.com/cradle/relayd/internal/fabricwire"
	"github.com/cradle/relayd/internal/quiclane"
	"github.com/cradle/relayd/internal/relayrole"
)

const (
	// relaySlotRequester and relaySlotTarget are the wire slot names. The
	// requester is the Controller's agent — the side that asks for the
	// allocation — and the target is the Node's.
	relaySlotRequester = "requester"
	relaySlotTarget    = "target"

	// relayBindAttempts is how many bind requests one endpoint gets before the
	// binder moves on. A bind is idempotent from the same source, so a retry
	// costs the donor one table lookup.
	relayBindAttempts = 3
	// relayBindTimeout bounds the wait for one bind reply. A donor answers from
	// its read loop, so this only has to cover a LAN round trip.
	relayBindTimeout = 150 * time.Millisecond
	// relayBindWindow bounds one bind across every endpoint the grant names.
	relayBindWindow = 1500 * time.Millisecond
)

// Control message types of the IPC path-control channel that belong to peer
// relays. They are server-to-agent except relay-request and relay-status.
const (
	relayConfigType  = "relay-config"
	relayGrantType   = "relay-grant"
	relayRequestType = "relay-request"
	relayStatusType  = "relay-status"

	relayBindType     = "bind"
	relayBindOKType   = "bind-ok"
	relayBindFailType = "bind-fail"
)

// relayConfigFrame is the donor posture the Cradle Server pushes to its agent.
// It is advisory: an agent that never receives one never relays.
type relayConfigFrame struct {
	Type           string         `json:"type"`
	Enabled        bool           `json:"enabled"`
	RelayPublicKey string         `json:"relayPublicKey"`
	Caps           relayCapsFrame `json:"caps"`
}

// relayStatusFrame is the donor's accounting report: what this agent forwards
// right now, whether a cap dropped any of it, and how long it has been
// donating. It is the only honest source for donated bytes, because neither the
// Cradle Server nor relayd ever sees a forwarded datagram.
//
// It names no link: one donor serves every link on its pipe, and the totals it
// reports outlive the links that produced them.
type relayStatusFrame struct {
	Type string `json:"type"`
	// NodeID is the relay node id this donor serves grants for.
	NodeID string `json:"nodeId"`
	// UptimeSeconds counts from the relay-config that started this role.
	UptimeSeconds int64 `json:"uptimeSeconds"`
	// Active is the number of allocations holding at least one bound slot.
	Active int `json:"active"`
	// Expired counts allocations retired by their clock or by a cap.
	Expired uint64 `json:"expired"`
	// Rejected counts binds the donor refused.
	Rejected uint64 `json:"rejected"`
	// BytesForwarded sums every data byte a bound peer sent, including bytes a
	// rate cap then dropped: the donor paid to receive those too.
	BytesForwarded uint64 `json:"bytesForwarded"`
	// DatagramsForwarded counts datagrams written to a peer.
	DatagramsForwarded uint64 `json:"datagramsForwarded"`
	// DatagramsDropped counts datagrams the rate bucket dropped.
	DatagramsDropped uint64 `json:"datagramsDropped"`
	// Allocations is sorted by allocation id and truncated to the first
	// maxRelayStatusAllocations; the totals above still count every allocation.
	Allocations []relayStatusAllocation `json:"allocations"`
}

// relayStatusAllocation is one live allocation's budget and counters. Peer
// addresses are deliberately absent: they describe the relaying peers, not this
// donor, and nothing upstream needs them.
type relayStatusAllocation struct {
	AllocationID      string `json:"allocationId"`
	FabricID          string `json:"fabricId"`
	LinkID            string `json:"linkId"`
	Bytes             uint64 `json:"bytes"`
	Forwarded         uint64 `json:"forwarded"`
	Throttled         uint64 `json:"throttled"`
	ByteCap           int64  `json:"byteCap"`
	MaxBytesPerSecond int64  `json:"maxBytesPerSecond"`
	ExpiresAt         int64  `json:"expiresAt"`
}

// relayCapsFrame is what the donor is willing to spend, in the contract's units.
type relayCapsFrame struct {
	DurationSeconds   int   `json:"durationSeconds"`
	ByteCap           int64 `json:"byteCap"`
	MaxBytesPerSecond int64 `json:"maxBytesPerSecond"`
	MaxAllocations    int   `json:"maxAllocations"`
}

// caps converts the wire document into the donor package's policy type.
func (c relayCapsFrame) caps() relayrole.Caps {
	return relayrole.Caps{
		Duration:          time.Duration(c.DurationSeconds) * time.Second,
		ByteCap:           c.ByteCap,
		MaxBytesPerSecond: c.MaxBytesPerSecond,
		MaxAllocations:    c.MaxAllocations,
	}
}

// relayGrantFrame is one allocation the Cradle Server obtained for a link.
type relayGrantFrame struct {
	Type      string   `json:"type"`
	LinkID    string   `json:"linkId"`
	Grant     string   `json:"grant"`
	Endpoints []string `json:"endpoints"`
}

// relayRequestFrame is the agent's one request: "this link has no direct path,
// I would like an allocation". The Cradle Server may refuse.
type relayRequestFrame struct {
	Type   string `json:"type"`
	LinkID string `json:"linkId"`
}

// relayBindRequest and relayBindReply are the contract's control datagrams. They
// are restated here rather than imported because relayrole owns the donor's
// side of the wire and does not export its control codec; the field names below
// are the contract (§ "Binding over UDP"), not an implementation detail.
type relayBindRequest struct {
	Type  string `json:"type"`
	Slot  string `json:"slot"`
	Grant string `json:"grant"`
	Nonce string `json:"nonce"`
}

type relayBindReply struct {
	Type         string `json:"type"`
	AllocationID string `json:"allocationId,omitempty"`
	Slot         string `json:"slot,omitempty"`
	ExpiresAt    int64  `json:"expiresAt,omitempty"`
	Reason       string `json:"reason,omitempty"`
}

// handleRelayConfig starts or stops the donor role. Every failure is logged and
// dropped: donor posture is advisory and may never fail a link.
func (s *session) handleRelayConfig(ctx context.Context, body []byte) {
	var frame relayConfigFrame
	if err := json.Unmarshal(body, &frame); err != nil {
		// A relay-config the agent cannot read is a Cradle Server defect, but it
		// is not a framing defect of the pipe: ignore it and keep the link.
		s.cfg.Logger.Debug("fabric agent ignored an unreadable relay-config", "error", err)
		return
	}
	runtime := s.agent.directRuntime()
	if runtime == nil {
		return
	}
	if !frame.Enabled {
		// Stop reporting before the role ends, so no frame claims an uptime the
		// donor no longer has.
		s.stopRelayStatus()
		if err := runtime.stopRelay(); err != nil {
			s.cfg.Logger.Debug("fabric agent stopping the relay role", "error", err)
		}
		return
	}
	key, err := decodeRelayKey(frame.RelayPublicKey)
	if err != nil {
		s.cfg.Logger.Debug("fabric agent ignored a relay-config without a usable key", "error", err)
		return
	}
	address, err := runtime.startRelay(s.auth.NodeID, key, frame.Caps.caps())
	if err != nil {
		// The usual reason is that this agent already runs QUIC lanes on the
		// shared socket; see errSocketOwnedByLanes.
		s.cfg.Logger.Warn("fabric agent cannot volunteer as a peer relay", "error", err)
		return
	}
	// The Cradle Server shows what this Node donates, and it only learns that
	// from here. The first report goes out before the donor forwards anything,
	// so a fresh volunteer is visible without waiting for a tick.
	s.startRelayStatus(ctx)
	s.cfg.Logger.Info("fabric agent volunteering as a peer relay",
		"nodeId", s.auth.NodeID, "endpoint", address.String(),
		"byteCap", frame.Caps.ByteCap, "maxAllocations", frame.Caps.MaxAllocations)
}

// handleRelayGrant hands one allocation to a link. The link binds its own slot
// and, if it is the negotiating side, offers the allocation to its peer.
func (s *session) handleRelayGrant(ctx context.Context, body []byte) {
	var frame relayGrantFrame
	if err := json.Unmarshal(body, &frame); err != nil {
		s.cfg.Logger.Debug("fabric agent ignored an unreadable relay-grant", "error", err)
		return
	}
	if frame.LinkID == "" || frame.Grant == "" || len(frame.Endpoints) == 0 {
		s.cfg.Logger.Debug("fabric agent ignored an incomplete relay-grant", "linkId", frame.LinkID)
		return
	}
	if s.auth.controller() && frame.LinkID != s.auth.LinkID {
		return
	}
	s.paths.deliverGrant(ctx, frame.LinkID, relayAllocation{
		grant:     frame.Grant,
		endpoints: append([]string(nil), frame.Endpoints...),
	})
}

// sendRelayRequest asks the Cradle Server for one allocation for a link. It
// travels on the same path-control channel as a path message, because that is
// the only ordered, link-addressed lane the agent and its server share.
//
// This is the one outbound control type the contract defines for the agent, and
// the Cradle Server must know it: a server that treats an unknown outbound type
// as a framing defect would close the pipe this request travels on. The agent
// therefore never retries it, and a deployment whose server predates the type
// must not run the relayed race at all.
func (s *session) sendRelayRequest(ctx context.Context, linkID string) error {
	frame, err := encodePathFrame(pathControlFrame{Type: relayRequestType, LinkID: linkID})
	if err != nil {
		return err
	}
	return s.in.EnqueueWait(ctx, s.done, fabricwire.NewItem(encodeFrame(frame)), fabricwire.PriorityControl, "")
}

// relayStatusInterval is how often a donating agent reports its counters. The
// Cradle Server treats the last report as stale after three missed intervals,
// so the two sides agree on what "still donating" means.
var relayStatusInterval = 15 * time.Second

// maxRelayStatusAllocations bounds one frame's per-allocation detail. The
// donor's own concurrency cap is higher, and a frame is a control message on a
// pipe that also carries link traffic.
const maxRelayStatusAllocations = 16

// startRelayStatus begins reporting what this donor forwards: once immediately,
// so a fresh volunteer is visible without waiting, then every
// relayStatusInterval. A second configuration replaces the first reporter, the
// same way it replaces the first relay role.
func (s *session) startRelayStatus(ctx context.Context) {
	s.relayStatusMu.Lock()
	previous := s.relayStatusCancel
	loopCtx, cancel := context.WithCancel(ctx)
	s.relayStatusCancel = cancel
	s.relayStatusMu.Unlock()
	if previous != nil {
		previous()
	}
	s.spawn(ctx, func(context.Context) { s.relayStatusLoop(loopCtx) })
}

// stopRelayStatus ends the reporting loop. It is idempotent and safe before
// startRelayStatus.
func (s *session) stopRelayStatus() {
	s.relayStatusMu.Lock()
	cancel := s.relayStatusCancel
	s.relayStatusCancel = nil
	s.relayStatusMu.Unlock()
	if cancel != nil {
		cancel()
	}
}

// relayStatusLoop reports until the donor role ends or the pipe does.
func (s *session) relayStatusLoop(ctx context.Context) {
	started := time.Now()
	ticker := time.NewTicker(relayStatusInterval)
	defer ticker.Stop()
	for {
		if !s.sendRelayStatus(ctx, started) {
			return
		}
		select {
		case <-ctx.Done():
			return
		case <-s.done:
			return
		case <-ticker.C:
		}
	}
}

// sendRelayStatus writes one accounting frame and reports whether this agent is
// still donating. A closed pipe or a stopped donor role both end the loop; the
// next relay-config starts it again.
func (s *session) sendRelayStatus(ctx context.Context, started time.Time) bool {
	runtime := s.agent.directRuntime()
	if runtime == nil {
		return false
	}
	snapshot, serving := runtime.relaySnapshot()
	if !serving {
		return false
	}
	body, err := json.Marshal(relayStatusFor(snapshot, time.Since(started)))
	if err != nil {
		return true
	}
	frame, err := encodePathFrameJSON(body)
	if err != nil {
		return true
	}
	// Accounting shares the control priority with path frames: it must never
	// wait behind the bulk data it is counting. A queue that refuses it is a
	// pipe under pressure, and a lost report is a lost number, not a lost link.
	_ = s.in.EnqueueWait(ctx, s.done, fabricwire.NewItem(encodeFrame(frame)), fabricwire.PriorityControl, "")
	return true
}

// relayStatusFor renders one snapshot in the contract's shape. Totals cover
// every allocation; the per-allocation list is truncated.
func relayStatusFor(snapshot relayrole.Snapshot, uptime time.Duration) relayStatusFrame {
	frame := relayStatusFrame{
		Type:          relayStatusType,
		NodeID:        snapshot.NodeID,
		UptimeSeconds: int64(uptime.Seconds()),
		Active:        snapshot.Active,
		Expired:       snapshot.Expired,
		Rejected:      snapshot.Rejected,
		Allocations:   make([]relayStatusAllocation, 0, len(snapshot.Allocations)),
	}
	for _, allocation := range snapshot.Allocations {
		frame.BytesForwarded += allocation.Bytes
		frame.DatagramsForwarded += allocation.Forwarded
		frame.DatagramsDropped += allocation.Throttled
		if len(frame.Allocations) >= maxRelayStatusAllocations {
			continue
		}
		frame.Allocations = append(frame.Allocations, relayStatusAllocation{
			AllocationID:      allocation.AllocationID,
			FabricID:          allocation.FabricID,
			LinkID:            allocation.LinkID,
			Bytes:             allocation.Bytes,
			Forwarded:         allocation.Forwarded,
			Throttled:         allocation.Throttled,
			ByteCap:           allocation.ByteCap,
			MaxBytesPerSecond: allocation.MaxBytesPerSecond,
			ExpiresAt:         allocation.Deadline.Unix(),
		})
	}
	return frame
}

// relaySnapshot reports the donor's current counters, or false when this agent
// is not volunteering. relayrole.Snapshot is safe for concurrent use, so the
// reporting goroutine reads it off the forwarding read loop.
func (r *directRuntime) relaySnapshot() (relayrole.Snapshot, bool) {
	r.mu.Lock()
	relay := r.relay
	r.mu.Unlock()
	if relay == nil {
		return relayrole.Snapshot{}, false
	}
	return relay.Snapshot(), true
}

// decodeRelayKey reads the relayd public key a donor verifies grants with.
func decodeRelayKey(encoded string) (ed25519.PublicKey, error) {
	raw, err := base64.RawURLEncoding.DecodeString(strings.TrimRight(encoded, "="))
	if err != nil {
		return nil, fmt.Errorf("agent: relay key is not base64url: %w", err)
	}
	if len(raw) != ed25519.PublicKeySize {
		return nil, fmt.Errorf("agent: relay key is %d bytes, want %d", raw, ed25519.PublicKeySize)
	}
	return ed25519.PublicKey(raw), nil
}

// startRelay begins volunteering on the shared socket and returns the endpoint
// the donor serves, which is the shared socket's address.
//
// A second configuration replaces the first: the contract lets a donor change
// its caps, and an allocation that outlived them would keep spending the old
// budget.
func (r *directRuntime) startRelay(nodeID string, key ed25519.PublicKey, caps relayrole.Caps) (net.Addr, error) {
	r.mu.Lock()
	if r.closed {
		r.mu.Unlock()
		return nil, errRuntimeClosed
	}
	if r.lanes != nil {
		r.mu.Unlock()
		return nil, errSocketOwnedByLanes
	}
	previous := r.relay
	r.relay = nil
	r.relayServing = false
	r.mu.Unlock()

	if previous != nil {
		_ = previous.Close(context.Background())
	}
	conn, err := r.socket()
	if err != nil {
		return nil, err
	}
	relay, err := relayrole.New(conn, relayrole.Config{
		NodeID:   nodeID,
		DonorKey: key,
		Caps:     caps,
		// Every datagram the relay does not own belongs to the socket's other
		// consumers. In relay mode that is the STUN probe; a QUIC lane cannot
		// share this socket with the relay role, see errSocketOwnedByRelay.
		Unclaimed: r.unclaimed,
	})
	if err != nil {
		return nil, err
	}
	r.mu.Lock()
	if r.closed {
		r.mu.Unlock()
		return nil, errRuntimeClosed
	}
	r.relay = relay
	r.relayServing = true
	r.mu.Unlock()

	go func() {
		if err := relay.Serve(r.ctx); err != nil {
			r.logger.Debug("fabric agent relay role stopped", "error", err)
		}
		r.mu.Lock()
		if r.relay == relay {
			r.relay = nil
			r.relayServing = false
		}
		r.mu.Unlock()
	}()
	return relay.Addr(), nil
}

// errSocketOwnedByLanes reports a donor that cannot start because this agent
// already runs QUIC lanes on the shared socket.
var errSocketOwnedByLanes = errors.New("agent: the QUIC lanes own the shared UDP socket")

// stopRelay ends the donor role and releases every allocation it holds. The
// contract expires allocations silently, so both bound peers fail closed
// exactly as they would on a dead path.
func (r *directRuntime) stopRelay() error {
	r.mu.Lock()
	relay := r.relay
	r.relay = nil
	r.relayServing = false
	r.mu.Unlock()
	if relay == nil {
		return nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), closeHandshakeWindow)
	defer cancel()
	return relay.Close(ctx)
}

// relayLane is one dedicated UDP socket carrying one relayed lane.
//
// A relayed lane cannot use the agent's shared socket. Its slot is pinned to the
// source address of the bind, so the QUIC packets of the lane must leave from
// that same socket, and the bind reply has to be read off it — but a QUIC
// transport drops a 0xFF datagram as a malformed long header without surfacing
// it. One socket per relayed lane solves both: this type reads it during the
// bind, and the transport reads it from the moment the lane starts, so the two
// readers never overlap.
//
// The identity is per lane because it is advertised as `quicKey` in the relayed
// offer, and the peer pins exactly that key.
type relayLane struct {
	conn     *net.UDPConn
	endpoint *quiclane.Endpoint

	listener *quiclane.Listener

	// mu guards closed, which the negotiating goroutine and the session's
	// teardown both reach: a lane that lost the race is closed by the round that
	// created it, and every lane is closed when the pipe ends.
	mu     sync.Mutex
	closed bool
}

// isClosed reports whether the lane has been torn down.
func (l *relayLane) isClosed() bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.closed
}

// openRelayLane binds a socket for one relayed lane. The QUIC transport exists
// from here on but reads nothing until the lane dials or accepts.
func openRelayLane(cfg Config) (*relayLane, error) {
	address, err := net.ResolveUDPAddr("udp", cfg.udpListenAddr())
	if err != nil {
		return nil, fmt.Errorf("agent: resolving the relayed-lane address: %w", err)
	}
	conn, err := net.ListenUDP("udp", address)
	if err != nil {
		return nil, fmt.Errorf("agent: binding the relayed-lane socket: %w", err)
	}
	identity, err := quiclane.NewIdentity()
	if err != nil {
		_ = conn.Close()
		return nil, err
	}
	endpoint, err := quiclane.NewEndpoint(conn, identity)
	if err != nil {
		_ = conn.Close()
		return nil, err
	}
	return &relayLane{conn: conn, endpoint: endpoint}, nil
}

// key is the Ed25519 public key this lane advertises for the pinned handshake.
func (l *relayLane) key() string { return l.endpoint.Key() }

// candidates is empty: a relayed lane has nothing for the peer to dial, because
// both ends address the donor.
func (l *relayLane) candidates() candidateSet { return candidateSet{} }

// dial opens the relayed lane's QUIC connection toward the donor.
func (l *relayLane) dial(ctx context.Context, donorAddr, peerKey string) (*quiclane.Lane, error) {
	return l.endpoint.Dial(ctx, donorAddr, peerKey)
}

// accept waits for the peer's connection through the donor.
func (l *relayLane) accept(ctx context.Context, peerKey string) (*quiclane.Lane, error) {
	l.mu.Lock()
	if l.closed {
		l.mu.Unlock()
		return nil, errRuntimeClosed
	}
	if l.listener == nil {
		listener, err := l.endpoint.Listen()
		if err != nil {
			l.mu.Unlock()
			return nil, err
		}
		l.listener = listener
	}
	listener := l.listener
	l.mu.Unlock()
	return listener.Accept(ctx, peerKey)
}

// close releases the lane's endpoint, listener and socket. It is idempotent.
func (l *relayLane) close() {
	if l == nil {
		return
	}
	l.mu.Lock()
	if l.closed {
		l.mu.Unlock()
		return
	}
	l.closed = true
	listener := l.listener
	l.mu.Unlock()
	if listener != nil {
		_ = listener.Close()
	}
	_ = l.endpoint.Close()
	_ = l.conn.Close()
}

// bind claims one slot of an allocation and reports whether the donor pinned it.
//
// It reads the socket synchronously: nothing else may read this socket until the
// transport starts, which happens only after a successful bind.
func (l *relayLane) bind(ctx context.Context, slot string, allocation relayAllocation) bool {
	deadline := time.Now().Add(relayBindWindow)
	defer func() { _ = l.conn.SetReadDeadline(time.Time{}) }()
	for _, endpoint := range allocation.endpoints {
		target, err := net.ResolveUDPAddr("udp", endpoint)
		if err != nil {
			continue
		}
		for attempt := 0; attempt < relayBindAttempts; attempt++ {
			if !time.Now().Before(deadline) || ctx.Err() != nil {
				return false
			}
			reply, ok := l.exchange(ctx, slot, allocation.grant, target)
			if !ok {
				continue
			}
			if reply.Type == relayBindOKType {
				return true
			}
			// A refusal is the donor's final answer; another endpoint of the
			// same allocation would refuse for the same reason.
			return false
		}
	}
	return false
}

// exchange sends one bind request and waits for its answer, ignoring datagrams
// that are not one: an eager peer's QUIC handshake can arrive here while the
// donor is still deciding, and dropping it costs one retransmission.
func (l *relayLane) exchange(ctx context.Context, slot, grant string, target *net.UDPAddr) (relayBindReply, bool) {
	nonce, err := newBindNonce()
	if err != nil {
		return relayBindReply{}, false
	}
	datagram, err := encodeBindRequest(relayBindRequest{Type: relayBindType, Slot: slot, Grant: grant, Nonce: nonce})
	if err != nil {
		return relayBindReply{}, false
	}
	if _, err := l.conn.WriteToUDP(datagram, target); err != nil {
		return relayBindReply{}, false
	}
	stop := context.AfterFunc(ctx, func() { _ = l.conn.SetReadDeadline(time.Now()) })
	defer stop()
	_ = l.conn.SetReadDeadline(time.Now().Add(relayBindTimeout))

	buffer := make([]byte, nonQUICDatagramBytes)
	for {
		n, from, err := l.conn.ReadFromUDP(buffer)
		if err != nil {
			return relayBindReply{}, false
		}
		// Compare normalised addresses: ResolveUDPAddr answers with a 4-in-6
		// address on a dual-stack host, and the socket reports the mapped form.
		if udpAddrPort(from) != udpAddrPort(target) {
			continue
		}
		if n < 2 || buffer[0] != relayrole.ControlPrefix {
			continue
		}
		var reply relayBindReply
		if err := json.Unmarshal(buffer[1:n], &reply); err != nil {
			continue
		}
		if reply.Type != relayBindOKType && reply.Type != relayBindFailType {
			continue
		}
		return reply, true
	}
}

// udpAddrPort normalises a resolved address for comparison: a 4-in-6 address and
// its plain IPv4 form name the same peer, and the socket reports one of them.
func udpAddrPort(addr *net.UDPAddr) netip.AddrPort {
	port := addr.AddrPort()
	return netip.AddrPortFrom(port.Addr().Unmap(), port.Port())
}

// encodeBindRequest renders one control datagram: the prefix byte and then JSON.
func encodeBindRequest(request relayBindRequest) ([]byte, error) {
	body, err := json.Marshal(request)
	if err != nil {
		return nil, err
	}
	datagram := make([]byte, 0, len(body)+1)
	datagram = append(datagram, relayrole.ControlPrefix)
	return append(datagram, body...), nil
}

// newBindNonce mints the base64url nonce a bind carries.
func newBindNonce() (string, error) {
	value := make([]byte, 16)
	if _, err := rand.Read(value); err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(value), nil
}

// relayAllocation is one allocation as a link sees it: the opaque signed grant
// and the donor endpoints to bind against.
type relayAllocation struct {
	grant     string
	endpoints []string
}

// wire renders the allocation for a path message.
func (a relayAllocation) wire() *pathRelay {
	return &pathRelay{Grant: a.grant, Endpoints: append([]string(nil), a.endpoints...)}
}

// bindRelaySlot binds the slot this pipe's role owns on a fresh relayed lane and
// reports the lane to use, or nil when the donor refused.
func (l *linkPath) bindRelaySlot(ctx context.Context) *relayLane {
	l.mu.Lock()
	if l.relayBound && l.relayLaneSet != nil && !l.relayLaneSet.isClosed() {
		lane := l.relayLaneSet
		l.mu.Unlock()
		return lane
	}
	if l.relayBinding {
		l.mu.Unlock()
		return nil
	}
	allocation := l.relayAllocation
	l.relayBinding = true
	l.mu.Unlock()

	if allocation == nil {
		l.mu.Lock()
		l.relayBinding = false
		l.mu.Unlock()
		return nil
	}
	lane, err := openRelayLane(l.session().cfg)
	if err != nil {
		l.session().cfg.Logger.Debug("fabric agent cannot open a relayed lane", "error", err)
		l.mu.Lock()
		l.relayBinding = false
		l.mu.Unlock()
		return nil
	}
	if !lane.bind(ctx, l.relaySlot(), *allocation) {
		lane.close()
		l.mu.Lock()
		l.relayBinding = false
		l.mu.Unlock()
		return nil
	}
	l.mu.Lock()
	l.relayBinding = false
	l.relayBound = true
	l.relayLaneSet = lane
	l.mu.Unlock()
	return lane
}

// relaySlot is the slot this pipe's role owns: the Controller asks for the
// allocation, so it is the requester; the Node it links to is the target.
func (l *linkPath) relaySlot() string {
	if l.session().auth.controller() {
		return relaySlotRequester
	}
	return relaySlotTarget
}

// markRelayGrant records the allocation for a link and wakes the negotiating
// side. The first allocation wins: a second grant for the same link would name
// a different slot pair and only confuse the race.
func (l *linkPath) markRelayGrant(allocation relayAllocation) {
	l.mu.Lock()
	if l.relayAllocation != nil {
		l.mu.Unlock()
		return
	}
	l.relayAllocation = &allocation
	if l.relayGrantReady != nil {
		close(l.relayGrantReady)
		l.relayGrantReady = nil
	}
	l.mu.Unlock()
}

// awaitRelayGrant waits for the allocation a relay-request asked for.
func (l *linkPath) awaitRelayGrant(ctx context.Context, timeout time.Duration) (relayAllocation, bool) {
	l.mu.Lock()
	if l.relayAllocation != nil {
		allocation := *l.relayAllocation
		l.mu.Unlock()
		return allocation, true
	}
	ready := make(chan struct{})
	l.relayGrantReady = ready
	l.mu.Unlock()

	timer := time.NewTimer(timeout)
	defer timer.Stop()
	select {
	case <-ready:
	case <-timer.C:
		return relayAllocation{}, false
	case <-ctx.Done():
		return relayAllocation{}, false
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.relayAllocation == nil {
		return relayAllocation{}, false
	}
	return *l.relayAllocation, true
}

// deliverGrant routes one allocation frame to its link.
//
// A Node binds as soon as it holds an allocation: the offer carrying the same
// allocation is what starts the accept race, and binding off the IPC reader is
// what keeps a slow donor from stalling every other link on the pipe.
func (p *pathManager) deliverGrant(ctx context.Context, linkID string, allocation relayAllocation) {
	link := p.link(linkID)
	link.markRelayGrant(allocation)
	if !p.session.auth.controller() {
		p.session.spawn(ctx, func(context.Context) { link.bindRelaySlot(ctx) })
	}
}
