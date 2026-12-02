// Package relayrole is the donor side of a Fabric peer relay: one volunteer
// Node forwards QUIC datagrams between the two endpoints of an allocation
// relayd minted, and enforces its own spending caps while doing it.
//
// See protocol/README.md § "Peer relays". The package owns no socket: it runs
// the read loop of a caller-provided *net.UDPConn, because the same socket
// carries the agent's QUIC lane and answers STUN. It is therefore the socket's
// single reader and dispatches on the first byte — 0xFF is relay control,
// everything else belongs to the other socket owners and reaches them through
// Config.Unclaimed unless it came from a bound peer, in which case it is
// forwarded.
package relayrole

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"errors"
	"fmt"
	"net"
	"net/netip"
	"sort"
	"sync"
	"time"

	"github.com/cradle/relayd/internal/relayalloc"
)

const (
	// maxDatagramBytes is the largest possible UDP payload, so the read loop
	// never truncates a datagram it is about to forward verbatim.
	maxDatagramBytes = 65535

	// burstFloor is the smallest rate bucket an allocation may have. A datagram
	// larger than the entire bucket could never be paid for, so a cap below one
	// datagram per second would block all traffic instead of throttling it; the
	// bucket is widened to one MTU and the sustained rate is unchanged.
	burstFloor = 1500

	// sweepInterval throttles the expiry sweep to one scan per second of
	// traffic. Expiry is enforced per datagram on the forwarding path anyway;
	// the sweep only bounds memory for allocations that went quiet.
	sweepInterval = time.Second
)

// ErrClosed reports use of a Relay that has been closed.
var ErrClosed = errors.New("relayrole: relay closed")

// Caps is what a donor is willing to spend. Every field is its own limit and
// the effective limit of an allocation is the smaller of the two for each
// dimension: the donor never spends more than it configured, and never more
// than the grant it was handed.
//
// A zero Duration or ByteCap or MaxBytesPerSecond means the donor imposes no
// limit of its own in that dimension, leaving the grant in charge. A zero
// MaxAllocations means the donor accepts any number of concurrent allocations.
//
// Exhausting Duration or ByteCap retires the allocation permanently: rebinding
// the same grant is refused, because otherwise a peer could reset a donor's
// budget on a timer and spend without limit. Only the grant's own expiry ends
// an allocation in a way a fresh grant can reuse the slot from.
type Caps struct {
	Duration          time.Duration
	ByteCap           int64
	MaxBytesPerSecond int64
	MaxAllocations    int
}

// Config is the donor's policy, fixed for the lifetime of a Relay.
type Config struct {
	// NodeID is this node's relay node id. A grant naming any other node is
	// rejected: accepting it would spend this donor's bandwidth on another
	// donor's allocation.
	NodeID string

	// DonorKey is the relayd public key that signs grants, as published at
	// GET /v1/relay-key. It is generated per relayd process, so a rotated key
	// means a new Relay rather than a reconfigured one.
	DonorKey ed25519.PublicKey

	// Caps is what this donor is willing to spend, regardless of what a grant
	// asks for.
	Caps Caps

	// Now supplies the clock. Nil means time.Now. Tests inject it to move an
	// allocation past its expiry without sleeping through it; it is called from
	// the read loop, so it must be safe for concurrent use.
	Now func() time.Time

	// Unclaimed receives every non-control datagram whose source is not pinned
	// to an allocation, which is traffic for the other owners of the socket
	// (STUN, the QUIC lane). Nil drops such datagrams.
	//
	// The datagram slice is the read loop's buffer and is reused immediately
	// after the call returns, so a handler that keeps bytes must copy them. The
	// handler runs on the read loop: it must not block, or it stalls forwarding.
	Unclaimed func(datagram []byte, from netip.AddrPort)
}

// pin is one bound slot, indexed by the source address that claimed it. A peer
// forwards through its own socket, so a source address can be pinned in several
// allocations at once — one agent relays for every link it is carrying.
type pin struct {
	alloc *allocation
	slot  slotIndex
}

// slot is one endpoint of an allocation.
type slot struct {
	addr netip.AddrPort
	// bound is set with addr and never cleared while the allocation lives, so a
	// slot's source can only be replaced by expiring the whole allocation.
	bound bool
}

// allocation is one relayd grant this donor is serving.
type allocation struct {
	id string
	// grant is what relayd asked for; the fields below are what the donor
	// actually enforces after taking the smaller of grant and donor caps.
	grant   relayalloc.Grant
	payload []byte // canonical signed bytes, the allocation's identity

	deadline time.Time
	// cappedDuration marks a deadline set by the donor's own duration cap
	// rather than by the grant's expiry. Such an allocation ran out of a budget
	// this donor promised itself, so rebinding it must not start a fresh one.
	cappedDuration bool
	byteCap        int64
	rate           int64 // bytes per second, 0 means unthrottled

	// tokens is the rate bucket. It refills from the clock, so the limiter is
	// stateful in time but never in packets, which is what keeps a sustained
	// flood from being amortised into nothing by an idle minute before it.
	tokens float64
	filled time.Time

	slots [slotCount]slot

	bytes     uint64
	forwarded uint64
	throttled uint64
}

// Relay is one donor's forwarding role. It serves any number of allocations
// from a single read loop: there is no goroutine per allocation, because an
// allocation is a table entry, not a thing that waits.
type Relay struct {
	conn *net.UDPConn
	cfg  Config

	mu sync.Mutex
	// allocations and pins are the forwarding table. pins is the fast path for
	// data: a datagram from an unknown source never reaches it.
	allocations map[string]*allocation
	pins        map[netip.AddrPort][]pin
	// exhausted remembers allocation ids whose budget was spent. Rebinding one
	// of them gets caps_exceeded instead of a fresh table entry, which is what
	// makes the caps unbypassable: the signed grant cannot be changed, and its
	// counters are keyed by the id it carries. Entries live until the grant
	// itself expires, after which rebinding reports expired anyway.
	exhausted map[string]time.Time
	lastSweep time.Time
	expired   uint64
	rejected  uint64

	serving bool
	closed  bool
	// loopDone closes when the read loop returns, so Close can wait for it.
	loopDone chan struct{}

	// done is closed by Close and unblocks a read loop that is not driven by a
	// cancellable context.
	done     chan struct{}
	doneOnce sync.Once
}

// New prepares a relay over conn. The relay does not own conn: it never closes
// it, and Serve resets any read deadline it set, so the caller keeps using the
// socket for QUIC and STUN after Close.
func New(conn *net.UDPConn, cfg Config) (*Relay, error) {
	if conn == nil {
		return nil, errors.New("relayrole: relay needs the shared UDP socket")
	}
	if cfg.NodeID == "" {
		return nil, errors.New("relayrole: relay needs its node id")
	}
	if len(cfg.DonorKey) != ed25519.PublicKeySize {
		return nil, fmt.Errorf("relayrole: donor key is %d bytes, want %d", len(cfg.DonorKey), ed25519.PublicKeySize)
	}
	if cfg.Caps.Duration < 0 || cfg.Caps.ByteCap < 0 || cfg.Caps.MaxBytesPerSecond < 0 || cfg.Caps.MaxAllocations < 0 {
		return nil, errors.New("relayrole: caps must not be negative")
	}
	key := make(ed25519.PublicKey, ed25519.PublicKeySize)
	copy(key, cfg.DonorKey)
	cfg.DonorKey = key
	if cfg.Now == nil {
		cfg.Now = time.Now
	}
	return &Relay{
		conn:        conn,
		cfg:         cfg,
		allocations: map[string]*allocation{},
		pins:        map[netip.AddrPort][]pin{},
		exhausted:   map[string]time.Time{},
		loopDone:    make(chan struct{}),
		done:        make(chan struct{}),
	}, nil
}

// NodeID is this donor's relay node id, i.e. the relayNodeId every accepted
// grant must name.
func (r *Relay) NodeID() string { return r.cfg.NodeID }

// Addr is the shared socket's local address, which is the endpoint a grant
// holder dials.
func (r *Relay) Addr() net.Addr { return r.conn.LocalAddr() }

// Serve reads the shared socket until ctx is cancelled or the relay is closed,
// and returns nil for both: a stopped relay is a clean stop, not a failure.
//
// There is exactly one read loop. It forwards each datagram before reading the
// next, which is the whole ordering guarantee this data plane gives: two
// datagrams from the same source are written to the peer in the order they
// arrived, so a forwarded QUIC stream keeps the order the session requires.
// Queuing instead would buy nothing — the socket write is the only step that
// could reorder, and it happens exactly once per datagram.
//
// Serve must not be called twice concurrently.
func (r *Relay) Serve(ctx context.Context) error {
	r.mu.Lock()
	if r.closed {
		r.mu.Unlock()
		return ErrClosed
	}
	if r.serving {
		r.mu.Unlock()
		return errors.New("relayrole: relay is already serving")
	}
	r.serving = true
	r.mu.Unlock()

	// The socket belongs to the caller, so shutdown cannot close it. A read
	// deadline in the past is the only way to unblock a pending read without
	// spawning a reader or taking ownership of the socket, and the cleanup below
	// clears it again for whoever reads the socket next.
	stopWatcher := make(chan struct{})
	watcherDone := make(chan struct{})
	go func() {
		defer close(watcherDone)
		select {
		case <-ctx.Done():
			_ = r.conn.SetReadDeadline(time.Now())
		case <-r.done:
			_ = r.conn.SetReadDeadline(time.Now())
		case <-stopWatcher:
		}
	}()

	defer func() {
		close(stopWatcher)
		<-watcherDone
		_ = r.conn.SetReadDeadline(time.Time{})

		r.mu.Lock()
		// Dropping the table here is deliberate: a stopped relay holds no
		// allocation, and a stopped donor must not be resurrected by a bind that
		// raced the shutdown.
		r.allocations = map[string]*allocation{}
		r.pins = map[netip.AddrPort][]pin{}
		r.serving = false
		close(r.loopDone)
		r.mu.Unlock()
	}()

	var packet [maxDatagramBytes]byte
	for {
		n, from, err := r.conn.ReadFromUDPAddrPort(packet[:])
		if err != nil {
			if ctx.Err() != nil || r.stopping() || errors.Is(err, net.ErrClosed) {
				return nil
			}
			return fmt.Errorf("relayrole: reading: %w", err)
		}
		r.handle(packet[:n], from)
	}
}

// Snapshot reports the live allocations and their counters. Counters are
// memory-only: nothing survives a restart and nothing here is billing data.
func (r *Relay) Snapshot() Snapshot {
	now := r.cfg.Now()
	r.mu.Lock()
	defer r.mu.Unlock()
	r.sweepLocked(now)

	snapshot := Snapshot{
		NodeID:   r.cfg.NodeID,
		Active:   len(r.allocations),
		Expired:  r.expired,
		Rejected: r.rejected,
	}
	for _, alloc := range r.allocations {
		snapshot.Allocations = append(snapshot.Allocations, AllocationSnapshot{
			AllocationID:      alloc.id,
			FabricID:          alloc.grant.FabricID,
			LinkID:            alloc.grant.LinkID,
			RequesterAddr:     alloc.slots[slotRequester].addr,
			TargetAddr:        alloc.slots[slotTarget].addr,
			Deadline:          alloc.deadline,
			ByteCap:           alloc.byteCap,
			MaxBytesPerSecond: alloc.rate,
			Bytes:             alloc.bytes,
			Forwarded:         alloc.forwarded,
			Throttled:         alloc.throttled,
		})
	}
	// Sorted so a reader sees a stable table rather than map order.
	sort.Slice(snapshot.Allocations, func(i, j int) bool {
		return snapshot.Allocations[i].AllocationID < snapshot.Allocations[j].AllocationID
	})
	return snapshot
}

// Close stops forwarding and waits for the read loop, bounded by ctx. It is
// idempotent and safe before Serve. The shared socket is left open and usable.
func (r *Relay) Close(ctx context.Context) error {
	r.doneOnce.Do(func() {
		r.mu.Lock()
		r.closed = true
		r.mu.Unlock()
		close(r.done)
	})

	r.mu.Lock()
	serving := r.serving
	r.mu.Unlock()
	if !serving {
		return nil
	}
	select {
	case <-r.loopDone:
		return nil
	case <-ctx.Done():
		return fmt.Errorf("relayrole: closing: %w", ctx.Err())
	}
}

// stopping reports whether a caller has begun shutting the relay down. It is
// only used to tell "the socket read failed because we asked it to" from a real
// socket failure.
func (r *Relay) stopping() bool {
	select {
	case <-r.done:
		return true
	default:
		return false
	}
}

// handle dispatches one datagram. The first byte decides ownership: control
// datagrams are never forwarded, and every other datagram is either forwarded
// between bound peers or handed back to the socket's other owners.
func (r *Relay) handle(packet []byte, from netip.AddrPort) {
	now := r.cfg.Now()
	r.mu.Lock()
	r.sweepLocked(now)
	r.mu.Unlock()

	if len(packet) > 0 && packet[0] == ControlPrefix {
		r.handleControl(packet, from, now)
		return
	}
	r.forward(packet, from, now)
}

// forward sends one data datagram to the peer of every allocation that has
// accepted the sender as one of its slots, and does nothing for anyone else.
func (r *Relay) forward(packet []byte, from netip.AddrPort, now time.Time) {
	r.mu.Lock()
	if len(r.pins[from]) == 0 {
		r.mu.Unlock()
		// Not ours as a relayed peer: hand it to the socket's other owners
		// without the lock, because the handler is caller code.
		if r.cfg.Unclaimed != nil {
			r.cfg.Unclaimed(packet, from)
		}
		return
	}
	r.forwardPinnedLocked(packet, from, now)
	r.mu.Unlock()
}

// forwardPinnedLocked is the whole data path.
//
// Forwarding is verbatim: the payload is never parsed, rewritten, or
// re-framed, which is what keeps the relayed QUIC lane bit-identical to a
// direct one. It is also symmetric: either bound slot may send, and both are
// subject to the same allocation budget.
func (r *Relay) forwardPinnedLocked(packet []byte, from netip.AddrPort, now time.Time) {
	// Copy the pin list first, because expiring an allocation removes its pins
	// and would mutate the slice under the iterator.
	pins := r.pins[from]
	var local [4]pin
	list := local[:0]
	if len(pins) <= len(local) {
		list = append(list, pins...)
	} else {
		list = append([]pin(nil), pins...)
	}

	for _, p := range list {
		alloc := p.alloc
		peer := &alloc.slots[1-p.slot]

		if !now.Before(alloc.deadline) {
			r.expireLocked(alloc, alloc.cappedDuration)
			continue
		}

		// Every data byte a bound peer sends counts against the allocation,
		// including bytes the limiter then drops: the donor paid to receive
		// them, and a flood that is entirely throttled would otherwise sit
		// outside the cap it is spending.
		alloc.bytes += uint64(len(packet))
		if alloc.bytes > uint64(alloc.byteCap) {
			r.expireLocked(alloc, true)
			continue
		}

		// The rate limit throttles by dropping rather than expiring. A QUIC
		// sender bursts; killing the path for a momentary overshoot would
		// punish normal congestion control, while dropping the excess costs one
		// datagram that QUIC retransmits.
		if !alloc.take(uint64(len(packet)), now) {
			alloc.throttled++
			continue
		}

		// Half-bound allocation: nothing to forward to yet.
		if !peer.bound {
			continue
		}
		alloc.forwarded++
		// A failed write is dropped, not retried: UDP has no delivery guarantee
		// and the session above retransmits. Forwarding cannot fail the
		// allocation either, because a transient socket error says nothing
		// about the peers.
		_, _ = r.conn.WriteToUDPAddrPort(packet, peer.addr)
	}
}

// take spends size bytes from the allocation's rate bucket and reports whether
// they were available.
//
// The bucket holds one second of budget (or burstFloor, whichever is larger) so
// a peer may burst up to that much and is then held to the configured rate. It
// refills from the clock between datagrams, which is what distinguishes a rate
// cap from a byte cap: the allocation does not die, it just slows down.
func (a *allocation) take(size uint64, now time.Time) bool {
	if a.rate <= 0 {
		return true
	}
	burst := a.burst()
	if elapsed := now.Sub(a.filled).Seconds(); elapsed > 0 {
		a.tokens += elapsed * float64(a.rate)
		if a.tokens > float64(burst) {
			a.tokens = float64(burst)
		}
		a.filled = now
	}
	// A datagram larger than the whole bucket can never be paid for, so it
	// costs a full bucket instead of being blocked forever.
	cost := size
	if cost > burst {
		cost = burst
	}
	if a.tokens < float64(cost) {
		return false
	}
	a.tokens -= float64(cost)
	return true
}

// burst is the bucket's capacity in bytes.
func (a *allocation) burst() uint64 {
	burst := uint64(a.rate)
	if burst < burstFloor {
		burst = burstFloor
	}
	return burst
}

// handleControl answers one control datagram. A bind is the only thing a donor
// acts on, and only a verified grant can create or claim an allocation.
func (r *Relay) handleControl(packet []byte, from netip.AddrPort, now time.Time) {
	slot, request, err := parseBind(packet)
	if err != nil {
		// Malformed control: no answer. An unknown source learns nothing about
		// the donor by probing it.
		return
	}

	grant, payload, err := verifyGrant(r.cfg.DonorKey, request.Grant, r.cfg.NodeID, now)
	if err != nil {
		r.answer(from, bindReply{Type: controlBindFail, Reason: failureReason(err)})
		return
	}

	reason, alloc := r.bind(grant, payload, slot, from, now)
	if alloc == nil {
		if reason == "" {
			// The relay closed under the bind: not an answerable request.
			return
		}
		r.answer(from, bindReply{Type: controlBindFail, Reason: reason})
		return
	}
	r.answer(from, bindReply{
		Type:         controlBindOK,
		AllocationID: alloc.id,
		Slot:         slotName(slot),
		ExpiresAt:    alloc.deadline.Unix(),
	})
}

// bind claims a slot for from, creating the allocation if this grant is the
// first to present it. It returns the failure reason the binder should see, or
// the allocation the slot belongs to.
func (r *Relay) bind(grant relayalloc.Grant, payload []byte, slot slotIndex, from netip.AddrPort, now time.Time) (string, *allocation) {
	r.mu.Lock()
	defer r.mu.Unlock()

	if r.closed {
		return "", nil
	}

	if until, spent := r.exhausted[grant.AllocationID]; spent {
		if now.Before(until) {
			r.rejected++
			return reasonCapsExceeded, nil
		}
		delete(r.exhausted, grant.AllocationID)
	}

	alloc := r.allocations[grant.AllocationID]
	switch {
	case alloc == nil:
		// The concurrency cap counts allocations, not slots: a grant that has
		// claimed one slot is already spending donor memory and will be able to
		// forward as soon as the other side binds.
		if r.cfg.Caps.MaxAllocations > 0 && len(r.allocations) >= r.cfg.Caps.MaxAllocations {
			r.rejected++
			return reasonCapsExceeded, nil
		}
		alloc = r.newAllocation(grant, payload, now)
		r.allocations[alloc.id] = alloc
	case !bytes.Equal(alloc.payload, payload):
		// Same allocation id, different signed content: one of the two is not
		// the grant this allocation was created from, and neither can be
		// trusted to describe the same budget.
		r.rejected++
		return reasonUnknownGrant, nil
	}

	if !now.Before(alloc.deadline) {
		r.expireLocked(alloc, false)
		r.rejected++
		return reasonExpired, nil
	}

	// One address cannot be both endpoints: forwarding would echo every
	// datagram back to its sender and charge the donor twice for it.
	if other := &alloc.slots[1-slot]; other.bound && other.addr == from {
		r.rejected++
		return reasonSlotTaken, nil
	}

	current := &alloc.slots[slot]
	if current.bound {
		// Idempotent from the same source, so a lost bind-ok costs one retry
		// rather than an allocation.
		if current.addr == from {
			return "", alloc
		}
		// A bound slot never moves. Re-pinning it would let anyone who saw a
		// grant divert the other peer's datagrams.
		r.rejected++
		return reasonSlotTaken, nil
	}
	current.bound = true
	current.addr = from
	r.pins[from] = append(r.pins[from], pin{alloc: alloc, slot: slot})
	return "", alloc
}

// newAllocation applies the donor's caps to a grant. The effective budget is
// the smaller of the two per dimension, so a donor that configured a smaller
// cap than relayd granted enforces its own, and a grant that asked for less
// than the donor would spend gets what it asked for.
func (r *Relay) newAllocation(grant relayalloc.Grant, payload []byte, now time.Time) *allocation {
	duration := time.Duration(grant.DurationSeconds) * time.Second
	if r.cfg.Caps.Duration > 0 && r.cfg.Caps.Duration < duration {
		duration = r.cfg.Caps.Duration
	}
	byteCap := grant.ByteCap
	if r.cfg.Caps.ByteCap > 0 && r.cfg.Caps.ByteCap < byteCap {
		byteCap = r.cfg.Caps.ByteCap
	}
	rate := grant.MaxBytesPerSecond
	if r.cfg.Caps.MaxBytesPerSecond > 0 && r.cfg.Caps.MaxBytesPerSecond < rate {
		rate = r.cfg.Caps.MaxBytesPerSecond
	}

	deadline := now.Add(duration)
	// A donor never outlives the grant itself: the grant's expiry is relayd's
	// statement about the allocation, and re-deriving the deadline from
	// duration alone could extend it past that statement.
	cappedDuration := r.cfg.Caps.Duration > 0 && duration == r.cfg.Caps.Duration
	if expires := time.Unix(grant.ExpiresAt, 0); expires.Before(deadline) {
		deadline = expires
		cappedDuration = false
	}

	alloc := &allocation{
		id:             grant.AllocationID,
		grant:          grant,
		payload:        append([]byte(nil), payload...),
		deadline:       deadline,
		cappedDuration: cappedDuration,
		byteCap:        byteCap,
		rate:           rate,
		filled:         now,
	}
	alloc.tokens = float64(alloc.burst())
	return alloc
}

// expireLocked drops an allocation and every pin it holds, so both slots stop
// receiving at the same instant and the sources fall back to being unknown.
// Nobody is told: the contract expires an allocation silently, and both peers
// fail closed exactly as they would on a dead path.
func (r *Relay) expireLocked(alloc *allocation, exhausted bool) {
	if _, live := r.allocations[alloc.id]; !live {
		return
	}
	delete(r.allocations, alloc.id)
	for slot := slotIndex(0); slot < slotCount; slot++ {
		if !alloc.slots[slot].bound {
			continue
		}
		r.unpinLocked(alloc.slots[slot].addr, alloc, slot)
	}
	r.expired++
	if exhausted {
		// Remember the spend until the grant itself expires, so the same signed
		// grant cannot be replayed into a fresh allocation with reset counters.
		// This is the whole anti-bypass mechanism: the grant is relayd's, it
		// cannot be edited, and the counters it opens are keyed by the id it
		// carries.
		r.exhausted[alloc.id] = time.Unix(alloc.grant.ExpiresAt, 0)
	}
}

// unpinLocked removes one slot's source from the forwarding index.
func (r *Relay) unpinLocked(addr netip.AddrPort, alloc *allocation, slot slotIndex) {
	pins := r.pins[addr]
	for i := range pins {
		if pins[i].alloc == alloc && pins[i].slot == slot {
			pins = append(pins[:i], pins[i+1:]...)
			break
		}
	}
	if len(pins) == 0 {
		delete(r.pins, addr)
		return
	}
	r.pins[addr] = pins
}

// sweepLocked expires everything the clock has passed. It is cheap and rate
// limited instead of scheduling a timer per allocation: a quiet allocation
// stops forwarding the moment a datagram arrives anyway, so the sweep only
// bounds memory.
func (r *Relay) sweepLocked(now time.Time) {
	if !r.lastSweep.IsZero() && now.Sub(r.lastSweep) < sweepInterval {
		return
	}
	r.lastSweep = now
	for _, alloc := range r.allocations {
		if !now.Before(alloc.deadline) {
			r.expireLocked(alloc, alloc.cappedDuration)
		}
	}
	for id, until := range r.exhausted {
		if !now.Before(until) {
			delete(r.exhausted, id)
		}
	}
}

// answer writes one control reply. A failed write is dropped like any other
// lost datagram: the binder retries on its own schedule and a relay must not
// tear down over one unreachable peer.
func (r *Relay) answer(to netip.AddrPort, reply bindReply) {
	datagram, err := encodeControl(reply)
	if err != nil {
		return
	}
	_, _ = r.conn.WriteToUDPAddrPort(datagram, to)
}

// failureReason maps a grant verification failure to the wire reason. A donor
// distinguishes "not a grant I can use" from "a grant whose window closed":
// everything else — bad signature, wrong relay node, non-canonical or unknown
// fields — is indistinguishable to the binder, who can only act on "this grant
// is not usable here".
func failureReason(err error) string {
	if errors.Is(err, ErrGrantExpired) {
		return reasonExpired
	}
	return reasonUnknownGrant
}

// Snapshot is the donor's view of what it is currently relaying.
type Snapshot struct {
	NodeID string
	// Active is the number of allocations holding at least one slot.
	Active int
	// Expired counts allocations this process has retired, by clock or by cap.
	Expired uint64
	// Rejected counts binds that were refused.
	Rejected uint64
	// Allocations is sorted by allocation id.
	Allocations []AllocationSnapshot
}

// AllocationSnapshot is one allocation's budget and counters. An unbound slot
// reports the zero AddrPort.
type AllocationSnapshot struct {
	AllocationID      string
	FabricID          string
	LinkID            string
	RequesterAddr     netip.AddrPort
	TargetAddr        netip.AddrPort
	Deadline          time.Time
	ByteCap           int64
	MaxBytesPerSecond int64
	// Bytes counts every data byte a bound peer sent, including throttled and
	// unforwardable ones.
	Bytes uint64
	// Forwarded counts datagrams actually written to a peer.
	Forwarded uint64
	// Throttled counts datagrams the rate bucket dropped.
	Throttled uint64
}
