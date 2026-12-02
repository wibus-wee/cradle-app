package relayrole

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/netip"
	"runtime"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/cradle/relayd/internal/relayalloc"
)

const (
	// relayNodeID is this donor's identity in every test allocation.
	relayNodeID = "relay-node-a"
	// testTimeout bounds waits that only fail when something is broken.
	testTimeout = 5 * time.Second
	// datagramWindow bounds how many datagrams may be in flight on the round
	// trip test. Loopback drops silently once a socket buffer overflows, and the
	// property under test is byte fidelity, not congestion behaviour.
	datagramWindow = 128
)

// fakeClock is the injected clock expiry tests move by hand.
type fakeClock struct {
	mu  sync.Mutex
	now time.Time
}

func newFakeClock(start time.Time) *fakeClock { return &fakeClock{now: start} }

func (c *fakeClock) Now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.now
}

func (c *fakeClock) Advance(d time.Duration) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.now = c.now.Add(d)
}

// harness is one relay on a real loopback socket, the shared-socket owner that
// plays the agent's part.
type harness struct {
	t         *testing.T
	relay     *Relay
	conn      *net.UDPConn
	addr      netip.AddrPort
	authority *relayalloc.Authority
	key       ed25519.PublicKey
	now       func() time.Time

	cancel    context.CancelFunc
	serve     chan error
	serveOnce sync.Once
	serveErr  error

	unclaimed     atomic.Int64
	mu            sync.Mutex
	unclaimedData [][]byte
	nextID        atomic.Int64
	nextNonce     atomic.Int64
}

func newHarness(t *testing.T, caps Caps, clock *fakeClock) *harness {
	t.Helper()

	now := time.Now
	if clock != nil {
		now = clock.Now
	}

	seed := make([]byte, ed25519.SeedSize)
	for index := range seed {
		seed[index] = byte(index + 1)
	}
	authority, err := relayalloc.NewAuthority(relayalloc.Config{
		Seed: base64.RawURLEncoding.EncodeToString(seed),
		Now:  now,
	})
	if err != nil {
		t.Fatalf("minting authority: %v", err)
	}
	// Decode the published key instead of deriving one, so the relay verifies
	// exactly the key relayd would publish.
	publicKey, err := base64.RawURLEncoding.DecodeString(authority.PublicKey())
	if err != nil {
		t.Fatalf("decoding donor key: %v", err)
	}

	conn, err := net.ListenUDP("udp", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatalf("listening: %v", err)
	}
	_ = conn.SetReadBuffer(4 << 20)

	h := &harness{
		t:         t,
		conn:      conn,
		authority: authority,
		key:       publicKey,
		now:       now,
		serve:     make(chan error, 1),
	}
	h.addr = conn.LocalAddr().(*net.UDPAddr).AddrPort()

	h.relay, err = New(conn, Config{
		NodeID:   relayNodeID,
		DonorKey: publicKey,
		Caps:     caps,
		Now:      now,
		Unclaimed: func(datagram []byte, from netip.AddrPort) {
			_ = from
			h.unclaimed.Add(1)
			h.mu.Lock()
			h.unclaimedData = append(h.unclaimedData, append([]byte(nil), datagram...))
			h.mu.Unlock()
		},
	})
	if err != nil {
		t.Fatalf("new relay: %v", err)
	}

	ctx, cancel := context.WithCancel(context.Background())
	h.cancel = cancel
	go func() { h.serve <- h.relay.Serve(ctx) }()

	t.Cleanup(func() {
		if err := h.relay.Close(context.Background()); err != nil {
			t.Errorf("closing relay: %v", err)
		}
		cancel()
		if err := h.waitServe(); err != nil {
			t.Errorf("serve: %v", err)
		}
		_ = h.conn.Close()
	})
	return h
}

// waitServe reports the read loop's outcome once.
func (h *harness) waitServe() error {
	h.serveOnce.Do(func() {
		select {
		case h.serveErr = <-h.serve:
		case <-time.After(testTimeout):
			h.serveErr = errors.New("serve did not return")
		}
	})
	return h.serveErr
}

// allocationID mints a unique id per test allocation.
func (h *harness) allocationID() string {
	return fmt.Sprintf("alr_test_%d", h.nextID.Add(1))
}

// mint signs one grant with relayd's key, the same call relayd would make.
func (h *harness) mint(mutate func(*relayalloc.Grant)) string {
	h.t.Helper()
	grant := relayalloc.Grant{
		Version:           relayalloc.GrantVersion,
		AllocationID:      h.allocationID(),
		FabricID:          "fabric-1",
		LinkID:            "link-1",
		RelayNodeID:       relayNodeID,
		RequesterNodeID:   "node-requester",
		TargetNodeID:      "node-target",
		ExpiresAt:         h.now().Add(time.Hour).Unix(),
		ByteCap:           1 << 20,
		DurationSeconds:   600,
		MaxBytesPerSecond: 8 << 20,
	}
	if mutate != nil {
		mutate(&grant)
	}
	encoded, err := h.authority.Sign(grant)
	if err != nil {
		h.t.Fatalf("signing grant: %v", err)
	}
	return encoded
}

// peer is one grantholder: its own socket, so the source address the relay
// pins is a real one.
type peer struct {
	t    *testing.T
	conn *net.UDPConn
	addr netip.AddrPort
}

func newPeer(t *testing.T) *peer {
	t.Helper()
	conn, err := net.ListenUDP("udp", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatalf("listening peer: %v", err)
	}
	_ = conn.SetReadBuffer(4 << 20)
	t.Cleanup(func() { _ = conn.Close() })
	return &peer{t: t, conn: conn, addr: conn.LocalAddr().(*net.UDPAddr).AddrPort()}
}

func (p *peer) send(to netip.AddrPort, payload []byte) {
	p.t.Helper()
	if _, err := p.conn.WriteToUDPAddrPort(payload, to); err != nil {
		p.t.Fatalf("sending %d bytes to %s: %v", len(payload), to, err)
	}
}

// sendControl wraps a control body in the 0xFF prefix.
func (p *peer) sendControl(to netip.AddrPort, body []byte) {
	p.t.Helper()
	datagram := append([]byte{ControlPrefix}, body...)
	p.send(to, datagram)
}

// bind sends one bind request and returns the donor's answer.
func (p *peer) bind(to netip.AddrPort, slot string, grant string, nonce string) bindReply {
	p.t.Helper()
	body, err := json.Marshal(bindRequest{Type: controlBind, Slot: slot, Grant: grant, Nonce: nonce})
	if err != nil {
		p.t.Fatalf("encoding bind: %v", err)
	}
	p.sendControl(to, body)

	buffer := make([]byte, maxDatagramBytes)
	_ = p.conn.SetReadDeadline(time.Now().Add(testTimeout))
	n, _, err := p.conn.ReadFromUDPAddrPort(buffer)
	if err != nil {
		p.t.Fatalf("reading bind answer: %v", err)
	}
	if n == 0 || buffer[0] != ControlPrefix {
		p.t.Fatalf("bind answer is not a control datagram: %q", buffer[:n])
	}
	var reply bindReply
	if err := json.Unmarshal(buffer[1:n], &reply); err != nil {
		p.t.Fatalf("decoding bind answer %q: %v", buffer[1:n], err)
	}
	return reply
}

// expectSilence fails if the peer receives any datagram in the window.
func (p *peer) expectSilence(window time.Duration) {
	p.t.Helper()
	buffer := make([]byte, maxDatagramBytes)
	_ = p.conn.SetReadDeadline(time.Now().Add(window))
	n, from, err := p.conn.ReadFromUDPAddrPort(buffer)
	if err == nil {
		p.t.Fatalf("peer received %d bytes from %s, want silence", n, from)
	}
	var netErr net.Error
	if !errors.As(err, &netErr) || !netErr.Timeout() {
		p.t.Fatalf("reading a silent peer: %v", err)
	}
}

// drain collects datagrams until the socket stays quiet for idle.
func (p *peer) drain(idle time.Duration) [][]byte {
	p.t.Helper()
	var received [][]byte
	buffer := make([]byte, maxDatagramBytes)
	for {
		_ = p.conn.SetReadDeadline(time.Now().Add(idle))
		n, _, err := p.conn.ReadFromUDPAddrPort(buffer)
		if err != nil {
			var netErr net.Error
			if errors.As(err, &netErr) && netErr.Timeout() {
				return received
			}
			p.t.Fatalf("draining: %v", err)
		}
		received = append(received, append([]byte(nil), buffer[:n]...))
	}
}

// nonce mints a unique, well-formed bind nonce.
func (h *harness) nonce() string {
	return base64.RawURLEncoding.EncodeToString([]byte(fmt.Sprintf("nonce-%08d", h.nextNonce.Add(1))))
}

// bindSlot binds one slot and asserts the answer.
func (h *harness) bindSlot(p *peer, slot string, grant string) bindReply {
	h.t.Helper()
	reply := p.bind(h.addr, slot, grant, h.nonce())
	if reply.Type != controlBindOK {
		h.t.Fatalf("bind %s: got %s %q, want bind-ok", slot, reply.Type, reply.Reason)
	}
	if reply.Slot != slot {
		h.t.Fatalf("bind %s: answered slot %q", slot, reply.Slot)
	}
	return reply
}

// bindBoth binds an allocation from two peers and returns its id.
func (h *harness) bindBoth(requester, target *peer, grant string) string {
	h.t.Helper()
	first := h.bindSlot(requester, "requester", grant)
	h.bindSlot(target, "target", grant)
	return first.AllocationID
}

// payloadFor builds the index-th datagram of one direction. Sizes vary so both
// small control-ish and full-size datagrams cross the relay.
func payloadFor(direction byte, index int) []byte {
	size := 16 + (index*37)%1200
	buffer := make([]byte, size)
	buffer[0] = direction
	binary.BigEndian.PutUint32(buffer[1:5], uint32(index))
	for offset := 5; offset < size; offset++ {
		buffer[offset] = byte(offset*31 + index*7)
	}
	return buffer
}

// pump sends one direction's datagrams, waiting on the receiver so the kernel
// buffers never overflow.
func pump(from *peer, to netip.AddrPort, direction byte, total int, delivered *atomic.Int64) error {
	start := time.Now()
	for index := 0; index < total; index++ {
		for index-int(delivered.Load()) >= datagramWindow {
			if time.Since(start) > 5*time.Second {
				return fmt.Errorf("receiver stalled at datagram %d of %d", index, total)
			}
			time.Sleep(50 * time.Microsecond)
		}
		if _, err := from.conn.WriteToUDPAddrPort(payloadFor(direction, index), to); err != nil {
			return fmt.Errorf("sending datagram %d: %w", index, err)
		}
	}
	return nil
}

// consume reads one direction and checks every datagram byte for byte and in
// order.
func consume(t *testing.T, at *peer, direction byte, total int, delivered *atomic.Int64) error {
	t.Helper()
	buffer := make([]byte, maxDatagramBytes)
	for index := 0; index < total; index++ {
		_ = at.conn.SetReadDeadline(time.Now().Add(testTimeout))
		n, _, err := at.conn.ReadFromUDPAddrPort(buffer)
		if err != nil {
			return fmt.Errorf("receiving datagram %d of %d: %w", index, total, err)
		}
		want := payloadFor(direction, index)
		if !bytes.Equal(buffer[:n], want) {
			return fmt.Errorf("datagram %d: %d bytes differ from the %d sent", index, n, len(want))
		}
		delivered.Add(1)
	}
	return nil
}

// TestForwardingRoundTrip is the data plane's core claim: once both slots are
// bound, 10k mixed-size datagrams cross in both directions byte-identical and
// in order.
func TestForwardingRoundTrip(t *testing.T) {
	h := newHarness(t, Caps{}, nil)
	requester := newPeer(t)
	target := newPeer(t)
	// The budget has to cover 20k datagrams of up to 1.2 KiB in both
	// directions; a realistic grant would expire mid-flight and turn a fidelity
	// test into a cap test.
	grant := h.mint(func(grant *relayalloc.Grant) {
		grant.ByteCap = 64 << 20
		grant.MaxBytesPerSecond = 64 << 20
	})
	allocationID := h.bindBoth(requester, target, grant)

	const total = 10000
	var upDelivered, downDelivered atomic.Int64
	errs := make(chan error, 4)

	go func() { errs <- pump(requester, h.addr, 'u', total, &upDelivered) }()
	go func() { errs <- pump(target, h.addr, 'd', total, &downDelivered) }()
	go func() { errs <- consume(t, target, 'u', total, &upDelivered) }()
	go func() { errs <- consume(t, requester, 'd', total, &downDelivered) }()

	for range 4 {
		if err := <-errs; err != nil {
			t.Fatalf("round trip: %v", err)
		}
	}

	snapshot := h.relay.Snapshot()
	if snapshot.Active != 1 || len(snapshot.Allocations) != 1 {
		t.Fatalf("snapshot has %d allocations, want 1", snapshot.Active)
	}
	allocation := snapshot.Allocations[0]
	if allocation.AllocationID != allocationID {
		t.Fatalf("snapshot allocation %q, want %q", allocation.AllocationID, allocationID)
	}
	if allocation.Forwarded != 2*total {
		t.Fatalf("forwarded %d datagrams, want %d", allocation.Forwarded, 2*total)
	}
	// Both slots were claimed by the peers' real sources.
	if allocation.RequesterAddr != requester.addr || allocation.TargetAddr != target.addr {
		t.Fatalf("snapshot slots are %s/%s, want %s/%s",
			allocation.RequesterAddr, allocation.TargetAddr, requester.addr, target.addr)
	}
}

// TestUnpinnedSourceIsIgnored covers both halves of the dispatch rule for data:
// an unknown source is forwarded nowhere, and it is handed back unchanged to
// the socket's other owners.
func TestUnpinnedSourceIsIgnored(t *testing.T) {
	h := newHarness(t, Caps{}, nil)
	requester := newPeer(t)
	target := newPeer(t)
	stranger := newPeer(t)
	h.bindBoth(requester, target, h.mint(nil))

	unrelated := []byte("a stun binding request from nobody in particular")
	stranger.send(h.addr, unrelated)

	requester.expectSilence(150 * time.Millisecond)
	target.expectSilence(150 * time.Millisecond)

	if got := h.unclaimed.Load(); got != 1 {
		t.Fatalf("unclaimed datagrams = %d, want 1", got)
	}
	h.mu.Lock()
	passthrough := append([][]byte(nil), h.unclaimedData...)
	h.mu.Unlock()
	if len(passthrough) != 1 || !bytes.Equal(passthrough[0], unrelated) {
		t.Fatalf("unclaimed datagram = %q, want the original bytes", passthrough)
	}

	// Bound peers are not unclaimed traffic: their datagrams are forwarded, not
	// handed back.
	requester.send(h.addr, []byte("data"))
	if receipt := target.drain(200 * time.Millisecond); len(receipt) != 1 {
		t.Fatalf("target received %d datagrams, want 1", len(receipt))
	}
	if got := h.unclaimed.Load(); got != 1 {
		t.Fatalf("unclaimed datagrams = %d after bound traffic, want 1", got)
	}
}

// TestSlotTaken pins a slot's source. A different source for a bound slot is
// refused, which is what stops anyone holding a grant from diverting the other
// peer's datagrams.
func TestSlotTaken(t *testing.T) {
	h := newHarness(t, Caps{}, nil)
	requester := newPeer(t)
	target := newPeer(t)
	impostor := newPeer(t)
	grant := h.mint(nil)
	h.bindBoth(requester, target, grant)

	reply := impostor.bind(h.addr, "requester", grant, h.nonce())
	if reply.Type != controlBindFail || reply.Reason != reasonSlotTaken {
		t.Fatalf("impostor bind: got %s %q, want bind-fail slot_taken", reply.Type, reply.Reason)
	}

	// The original pin still works, and the impostor still receives nothing.
	requester.send(h.addr, []byte("still mine"))
	if receipt := target.drain(200 * time.Millisecond); len(receipt) != 1 {
		t.Fatalf("target received %d datagrams, want 1", len(receipt))
	}
	impostor.expectSilence(150 * time.Millisecond)

	// A repeat bind from the bound source is idempotent.
	if reply := requester.bind(h.addr, "requester", grant, h.nonce()); reply.Type != controlBindOK {
		t.Fatalf("repeat bind: got %s %q, want bind-ok", reply.Type, reply.Reason)
	}

	// One address cannot hold both slots: it would relay to itself.
	if reply := requester.bind(h.addr, "target", grant, h.nonce()); reply.Type != controlBindFail || reply.Reason != reasonSlotTaken {
		t.Fatalf("self-bind: got %s %q, want bind-fail slot_taken", reply.Type, reply.Reason)
	}
	// The real target still holds its slot.
	if reply := target.bind(h.addr, "target", grant, h.nonce()); reply.Type != controlBindOK {
		t.Fatalf("target rebind: got %s %q, want bind-ok", reply.Type, reply.Reason)
	}
}

// TestUnknownGrant covers every grant the donor must refuse without forwarding
// anything, all of them reported as unknown_grant to a binder that cannot act
// on finer detail.
func TestUnknownGrant(t *testing.T) {
	h := newHarness(t, Caps{}, nil)
	requester := newPeer(t)
	target := newPeer(t)

	// A grant signed by a key that is not this relayd's.
	otherSeed := make([]byte, ed25519.SeedSize)
	for index := range otherSeed {
		otherSeed[index] = byte(0x40 + index)
	}
	other, err := relayalloc.NewAuthority(relayalloc.Config{
		Seed: base64.RawURLEncoding.EncodeToString(otherSeed),
		Now:  time.Now,
	})
	if err != nil {
		t.Fatalf("minting foreign authority: %v", err)
	}
	foreign, err := other.Sign(relayalloc.Grant{
		Version:           relayalloc.GrantVersion,
		AllocationID:      "alr_foreign",
		FabricID:          "fabric-1",
		LinkID:            "link-1",
		RelayNodeID:       relayNodeID,
		RequesterNodeID:   "node-requester",
		TargetNodeID:      "node-target",
		ExpiresAt:         time.Now().Add(time.Hour).Unix(),
		ByteCap:           1 << 20,
		DurationSeconds:   600,
		MaxBytesPerSecond: 8 << 20,
	})
	if err != nil {
		t.Fatalf("signing foreign grant: %v", err)
	}

	// A valid grant for a different relay node.
	elsewhere := h.mint(func(grant *relayalloc.Grant) { grant.RelayNodeID = "relay-node-b" })

	// A valid grant whose bytes were altered after signing, once inside the
	// signed payload and once inside the signature.
	tamperedPayload := corrupt(t, h.mint(nil), false)
	tamperedSignature := corrupt(t, h.mint(nil), true)

	cases := map[string]string{
		"foreign signature": foreign,
		"other relay node":  elsewhere,
		"altered payload":   tamperedPayload,
		"altered signature": tamperedSignature,
		"not base64url":     "not a grant at all",
		"truncated":         base64.RawURLEncoding.EncodeToString([]byte("short")),
	}

	for name, grant := range cases {
		t.Run(name, func(t *testing.T) {
			reply := requester.bind(h.addr, "requester", grant, h.nonce())
			if reply.Type != controlBindFail || reply.Reason != reasonUnknownGrant {
				t.Fatalf("bind: got %s %q, want bind-fail unknown_grant", reply.Type, reply.Reason)
			}
		})
	}

	// A valid grant behind a malformed nonce is a framing defect, so it gets no
	// answer at all rather than a reason.
	requester.sendControl(h.addr, mustJSON(t, bindRequest{
		Type: controlBind, Slot: "requester", Grant: h.mint(nil), Nonce: "%%% not base64url %%%",
	}))
	requester.expectSilence(200 * time.Millisecond)

	// Nothing was created and nothing is forwarded.
	target.expectSilence(150 * time.Millisecond)
	if snapshot := h.relay.Snapshot(); snapshot.Active != 0 {
		t.Fatalf("snapshot has %d allocations after rejected binds, want 0", snapshot.Active)
	}
	requester.send(h.addr, []byte("nowhere to go"))
	target.expectSilence(150 * time.Millisecond)
}

// TestMalformedBindIsNotAnswered pins the "unknown sources learn nothing" rule:
// a bad control datagram gets no reply rather than a reason code.
func TestMalformedBindIsNotAnswered(t *testing.T) {
	h := newHarness(t, Caps{}, nil)
	stranger := newPeer(t)

	bodies := [][]byte{
		[]byte("not json"),
		[]byte(`{"type":"bind","slot":"sideways","grant":"x","nonce":"AAAA"}`),
		[]byte(`{"type":"evil","slot":"target","grant":"x","nonce":"AAAA"}`),
		[]byte(`{"type":"bind","slot":"target","grant":"","nonce":"AAAA"}`),
		[]byte(`{"type":"bind","slot":"target","grant":"x","nonce":""}`),
	}
	for _, body := range bodies {
		stranger.sendControl(h.addr, body)
	}
	stranger.expectSilence(200 * time.Millisecond)

	// A well-formed control datagram that is simply too large is ignored too.
	oversized := make([]byte, maxControlDatagram+1)
	for index := range oversized {
		oversized[index] = 'a'
	}
	oversized[0] = ControlPrefix
	stranger.send(h.addr, oversized)
	stranger.expectSilence(150 * time.Millisecond)
}

// TestExpiryFreesSlot moves the injected clock past the grant and checks that
// forwarding stops, the allocation is retired, and the slot can be claimed by a
// fresh grant.
func TestExpiryFreesSlot(t *testing.T) {
	clock := newFakeClock(time.Unix(1_764_000_000, 0))
	h := newHarness(t, Caps{}, clock)
	requester := newPeer(t)
	target := newPeer(t)

	grant := h.mint(func(grant *relayalloc.Grant) {
		grant.ExpiresAt = clock.Now().Add(time.Minute).Unix()
		grant.DurationSeconds = 3600
	})
	h.bindBoth(requester, target, grant)

	requester.send(h.addr, []byte("before expiry"))
	if receipt := target.drain(200 * time.Millisecond); len(receipt) != 1 {
		t.Fatalf("before expiry: target received %d datagrams, want 1", len(receipt))
	}

	// Expiry is driven by relayd's statement, not by the duration, so moving
	// past expiresAt retires the allocation immediately.
	clock.Advance(61 * time.Second)

	requester.send(h.addr, []byte("after expiry"))
	target.expectSilence(200 * time.Millisecond)

	if snapshot := h.relay.Snapshot(); snapshot.Active != 0 {
		t.Fatalf("snapshot has %d allocations after expiry, want 0", snapshot.Active)
	}
	if reply := requester.bind(h.addr, "requester", grant, h.nonce()); reply.Type != controlBindFail || reply.Reason != reasonExpired {
		t.Fatalf("rebind after expiry: got %s %q, want bind-fail expired", reply.Type, reply.Reason)
	}

	// The slot is free again: a fresh grant binds and forwards.
	fresh := h.mint(nil)
	h.bindBoth(requester, target, fresh)
	requester.send(h.addr, []byte("a new allocation"))
	if receipt := target.drain(200 * time.Millisecond); len(receipt) != 1 {
		t.Fatalf("after rebind: target received %d datagrams, want 1", len(receipt))
	}
}

// TestDurationCapExpires covers the donor's own duration cap, which is shorter
// than the grant: the allocation dies at the donor's deadline, and rebinding
// the same grant cannot restart the donor's clock.
func TestDurationCapExpires(t *testing.T) {
	clock := newFakeClock(time.Unix(1_764_000_000, 0))
	h := newHarness(t, Caps{Duration: 30 * time.Second}, clock)
	requester := newPeer(t)
	target := newPeer(t)
	grant := h.mint(func(grant *relayalloc.Grant) { grant.DurationSeconds = 3600 })
	h.bindBoth(requester, target, grant)

	clock.Advance(29 * time.Second)
	requester.send(h.addr, []byte("inside the donor window"))
	if receipt := target.drain(200 * time.Millisecond); len(receipt) != 1 {
		t.Fatalf("inside the window: target received %d datagrams, want 1", len(receipt))
	}

	clock.Advance(2 * time.Second)
	requester.send(h.addr, []byte("past the donor window"))
	target.expectSilence(200 * time.Millisecond)
	if snapshot := h.relay.Snapshot(); snapshot.Active != 0 {
		t.Fatalf("snapshot has %d allocations after the duration cap, want 0", snapshot.Active)
	}

	// The donor's duration is a budget for that grant, not a restartable timer:
	// a peer that rebinds on a schedule must not be able to spend without end.
	if reply := requester.bind(h.addr, "requester", grant, h.nonce()); reply.Type != controlBindFail || reply.Reason != reasonCapsExceeded {
		t.Fatalf("rebind after the duration cap: got %s %q, want bind-fail caps_exceeded", reply.Type, reply.Reason)
	}

	// A different allocation still gets its own donor window.
	fresh := h.mint(nil)
	h.bindBoth(requester, target, fresh)
	requester.send(h.addr, []byte("a new allocation window"))
	if receipt := target.drain(200 * time.Millisecond); len(receipt) != 1 {
		t.Fatalf("fresh allocation: target received %d datagrams, want 1", len(receipt))
	}
}

// TestByteCapExceedsCapsAndCannotBeRebound is the anti-bypass test: spending
// the byte budget retires the allocation, forwarding stops in both directions,
// and replaying the same signed grant reports caps_exceeded instead of opening
// a fresh budget.
func TestByteCapExceedsCapsAndCannotBeRebound(t *testing.T) {
	h := newHarness(t, Caps{}, nil)
	requester := newPeer(t)
	target := newPeer(t)
	grant := h.mint(func(grant *relayalloc.Grant) { grant.ByteCap = 500 })
	allocationID := h.bindBoth(requester, target, grant)

	// 100-byte datagrams: the fifth fits inside 500 bytes, the sixth does not.
	for range 20 {
		requester.send(h.addr, make([]byte, 100))
	}
	received := target.drain(300 * time.Millisecond)
	if len(received) != 5 {
		t.Fatalf("target received %d datagrams, want 5 of the 500-byte budget", len(received))
	}

	// Both directions stop: the target's own traffic is no longer forwarded.
	target.send(h.addr, []byte("back"))
	requester.expectSilence(200 * time.Millisecond)

	snapshot := h.relay.Snapshot()
	if snapshot.Active != 0 || snapshot.Expired != 1 {
		t.Fatalf("snapshot has %d active, %d expired, want 0 and 1", snapshot.Active, snapshot.Expired)
	}

	for _, slot := range []string{"requester", "target"} {
		peer := requester
		if slot == "target" {
			peer = target
		}
		reply := peer.bind(h.addr, slot, grant, h.nonce())
		if reply.Type != controlBindFail || reply.Reason != reasonCapsExceeded {
			t.Fatalf("rebind %s: got %s %q, want bind-fail caps_exceeded", slot, reply.Type, reply.Reason)
		}
	}
	if snapshot := h.relay.Snapshot(); snapshot.Active != 0 || allocationID == "" {
		t.Fatalf("rebind reopened %d allocations, want 0", snapshot.Active)
	}
}

// TestRateCapThrottles checks that the rate limit slows a flood without
// retiring the allocation, and that ordinary small traffic still passes.
func TestRateCapThrottles(t *testing.T) {
	h := newHarness(t, Caps{}, nil)
	requester := newPeer(t)
	target := newPeer(t)
	grant := h.mint(func(grant *relayalloc.Grant) { grant.MaxBytesPerSecond = 4000 })
	h.bindBoth(requester, target, grant)

	// 40 KiB into a 4 KiB bucket: most of it is dropped, none of it is fatal.
	for range 40 {
		requester.send(h.addr, make([]byte, 1000))
	}
	throttled := target.drain(300 * time.Millisecond)
	if len(throttled) == 0 {
		t.Fatal("no datagrams forwarded at all; the rate limiter is not letting a burst through")
	}
	if len(throttled) >= 40 {
		t.Fatalf("%d of 40 datagrams forwarded; the rate cap did not throttle anything", len(throttled))
	}

	// The allocation survives, and a quiet moment refills the bucket.
	snapshot := h.relay.Snapshot()
	if snapshot.Active != 1 || len(snapshot.Allocations) != 1 {
		t.Fatalf("snapshot has %d allocations, want 1 still active", snapshot.Active)
	}
	if snapshot.Allocations[0].Throttled == 0 {
		t.Fatal("snapshot reports no throttled datagrams")
	}
	time.Sleep(500 * time.Millisecond)
	requester.send(h.addr, make([]byte, 200))
	if receipt := target.drain(300 * time.Millisecond); len(receipt) != 1 {
		t.Fatalf("after the refill: target received %d datagrams, want 1", len(receipt))
	}
	// Throttling is not a cap breach: the same grant binds again.
	if reply := requester.bind(h.addr, "requester", grant, h.nonce()); reply.Type != controlBindOK {
		t.Fatalf("rebind after throttling: got %s %q, want bind-ok", reply.Type, reply.Reason)
	}
}

// TestConcurrencyCap checks that the donor refuses the allocation past its
// configured maximum and that existing allocations keep working.
func TestConcurrencyCap(t *testing.T) {
	h := newHarness(t, Caps{MaxAllocations: 2}, nil)
	first := newPeer(t)
	second := newPeer(t)
	third := newPeer(t)

	firstGrant := h.mint(nil)
	targetGrant := h.mint(nil)
	rejectedGrant := h.mint(nil)

	h.bindSlot(first, "requester", firstGrant)
	h.bindSlot(second, "requester", targetGrant)

	reply := third.bind(h.addr, "requester", rejectedGrant, h.nonce())
	if reply.Type != controlBindFail || reply.Reason != reasonCapsExceeded {
		t.Fatalf("third allocation: got %s %q, want bind-fail caps_exceeded", reply.Type, reply.Reason)
	}

	// The cap counts allocations, not slots: the second slot of an allocation
	// already inside the cap is still accepted.
	h.bindSlot(third, "target", targetGrant)

	// The first allocation still forwards.
	requesterPeer := first
	targetPeer := newPeer(t)
	h.bindSlot(targetPeer, "target", firstGrant)
	requesterPeer.send(h.addr, []byte("still relaying"))
	if receipt := targetPeer.drain(300 * time.Millisecond); len(receipt) != 1 {
		t.Fatalf("after refusing the third allocation: target received %d datagrams, want 1", len(receipt))
	}
}

// TestControlDatagramNeverForwarded is the dispatch rule's other half: a 0xFF
// datagram from a bound peer is consumed as control, never relayed as data.
func TestControlDatagramNeverForwarded(t *testing.T) {
	h := newHarness(t, Caps{}, nil)
	requester := newPeer(t)
	target := newPeer(t)
	h.bindBoth(requester, target, h.mint(nil))

	// Nonsense control from a bound source.
	requester.sendControl(h.addr, []byte("this is not a bind"))
	target.expectSilence(200 * time.Millisecond)

	// A perfectly valid bind is still control, not data.
	requester.sendControl(h.addr, mustJSON(t, bindRequest{
		Type: controlBind, Slot: "requester", Grant: h.mint(nil), Nonce: h.nonce(),
	}))
	// The requester gets its answer; the target gets nothing.
	_ = requester.drain(200 * time.Millisecond)
	target.expectSilence(200 * time.Millisecond)

	// Control traffic is not billed as data either.
	if snapshot := h.relay.Snapshot(); len(snapshot.Allocations) > 0 {
		for _, allocation := range snapshot.Allocations {
			if allocation.Bytes != 0 || allocation.Forwarded != 0 {
				t.Fatalf("allocation %s counted control datagrams: %d bytes, %d forwarded",
					allocation.AllocationID, allocation.Bytes, allocation.Forwarded)
			}
		}
	}

	// Data still flows, proving the allocation was not disturbed.
	requester.send(h.addr, []byte("data"))
	if receipt := target.drain(300 * time.Millisecond); len(receipt) != 1 {
		t.Fatalf("after control traffic: target received %d datagrams, want 1", len(receipt))
	}
}

// TestCloseIsIdempotent checks shutdown: repeated Close is safe, forwarding
// stops, the read loop returns, and no goroutine outlives it.
func TestCloseIsIdempotent(t *testing.T) {
	baseline := runtime.NumGoroutine()

	h := newHarness(t, Caps{}, nil)
	requester := newPeer(t)
	target := newPeer(t)
	h.bindBoth(requester, target, h.mint(nil))
	requester.send(h.addr, []byte("before close"))
	if receipt := target.drain(200 * time.Millisecond); len(receipt) != 1 {
		t.Fatalf("before close: target received %d datagrams, want 1", len(receipt))
	}

	if err := h.relay.Close(context.Background()); err != nil {
		t.Fatalf("first close: %v", err)
	}
	if err := h.relay.Close(context.Background()); err != nil {
		t.Fatalf("second close: %v", err)
	}
	if err := h.relay.Close(context.Background()); err != nil {
		t.Fatalf("third close: %v", err)
	}
	if err := h.waitServe(); err != nil {
		t.Fatalf("serve returned %v, want a clean stop", err)
	}

	// A closed relay forwards nothing and answers nothing.
	requester.send(h.addr, []byte("after close"))
	target.expectSilence(200 * time.Millisecond)
	requester.sendControl(h.addr, mustJSON(t, bindRequest{
		Type: controlBind, Slot: "requester", Grant: h.mint(nil), Nonce: h.nonce(),
	}))
	requester.expectSilence(200 * time.Millisecond)
	if snapshot := h.relay.Snapshot(); snapshot.Active != 0 {
		t.Fatalf("closed relay reports %d allocations, want 0", snapshot.Active)
	}

	// The read loop's watcher goroutine must be gone, not merely cancelled.
	deadline := time.Now().Add(2 * time.Second)
	for runtime.NumGoroutine() > baseline && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if got := runtime.NumGoroutine(); got > baseline {
		t.Fatalf("%d goroutines after close, want at most the %d before it", got, baseline)
	}
}

// TestServeIsSingleShot guards the read loop's contract: one Serve per socket.
// Two read loops would double-forward every datagram, so the second call must
// be refused rather than silently stacked.
func TestServeIsSingleShot(t *testing.T) {
	h := newHarness(t, Caps{}, nil)
	// Wait for the loop the harness started, so the refusal below is the
	// single-shot guard and not a race with startup.
	deadline := time.Now().Add(testTimeout)
	for {
		h.relay.mu.Lock()
		serving := h.relay.serving
		h.relay.mu.Unlock()
		if serving {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("harness read loop never started")
		}
		time.Sleep(time.Millisecond)
	}
	if err := h.relay.Serve(context.Background()); err == nil {
		t.Fatal("second Serve returned nil, want an error")
	}
}

// corrupt flips one bit in the decoded grant, either in the signed payload or
// in the appended signature. Flipping a base64 character instead would be
// useless: the trailing character of an unpadded value carries bits that are
// discarded, so many single-character edits decode to the original bytes.
func corrupt(t *testing.T, encoded string, inSignature bool) string {
	t.Helper()
	raw, err := base64.RawURLEncoding.DecodeString(encoded)
	if err != nil {
		t.Fatalf("decoding grant to corrupt it: %v", err)
	}
	position := len(raw) / 2
	if inSignature {
		position = len(raw) - 5
	}
	raw[position] ^= 0x01
	return base64.RawURLEncoding.EncodeToString(raw)
}

func mustJSON(t *testing.T, value any) []byte {
	t.Helper()
	encoded, err := json.Marshal(value)
	if err != nil {
		t.Fatalf("encoding: %v", err)
	}
	return encoded
}
