package agent

// Peer-relay behaviour, end to end: a donor agent forwards UDP between two
// peers that cannot reach each other, and the link's envelopes travel over the
// relayed QUIC lane exactly as they would over a direct one.

import (
	"net"
	"testing"
	"time"

	"github.com/cradle/relayd/internal/relayalloc"
	"github.com/cradle/relayd/internal/relayrole"
)

const (
	// relayDeathTimeout bounds how long a link whose donor stopped forwarding
	// takes to notice. QUIC only gives up on a silent peer at its idle timeout,
	// which is 30 seconds because a live Fabric link may legitimately carry
	// nothing for minutes; the test has to outwait that.
	relayDeathTimeout = 45 * time.Second
	// relaySwitchTimeout bounds a relayed switch. A direct attempt that has to
	// expire first costs the handshake window, and the relayed round costs a
	// bind plus its own handshake.
	relaySwitchTimeout = 20 * time.Second
)

// relayState reports the relay role this runtime currently runs, or nil.
func (r *directRuntime) relayState() *relayrole.Relay {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.relay
}

// udpAddr reports the shared socket's address.
func (r *directRuntime) udpAddr() (*net.UDPAddr, bool) {
	r.connMu.Lock()
	defer r.connMu.Unlock()
	if r.conn == nil {
		return nil, false
	}
	addr, ok := r.conn.LocalAddr().(*net.UDPAddr)
	return addr, ok
}

// waitForMeshWithin is waitForMesh with an explicit deadline.
func waitForMeshWithin(t *testing.T, timeout time.Duration, what string, condition func() bool) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for !condition() {
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for %s", what)
		}
		time.Sleep(2 * time.Millisecond)
	}
}

// expectClosedWithin asserts the agent closes its end of the pipe inside
// timeout. QUIC notices a silent peer only at its idle timeout, so the tests
// that kill a path need a window of their own.
func (s *meshSide) expectClosedWithin(t *testing.T, timeout time.Duration) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for {
		select {
		case <-s.gone:
			return
		default:
		}
		if time.Now().After(deadline) {
			t.Fatalf("%s pipe stayed open for %s", s.name, timeout)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

// openDonor standardizes the harness's donor posture: a key that verifies, and
// caps generous enough that only a test interested in a cap sets one.
func (m *mesh) openDonor(t *testing.T, caps relayCapsFrame) string {
	t.Helper()
	m.authenticate(t, m.donor, m.donorAuth)
	if caps.DurationSeconds == 0 {
		caps.DurationSeconds = 600
	}
	if caps.ByteCap == 0 {
		caps.ByteCap = 64 << 20
	}
	if caps.MaxBytesPerSecond == 0 {
		caps.MaxBytesPerSecond = 8 << 20
	}
	if caps.MaxAllocations == 0 {
		caps.MaxAllocations = 4
	}
	m.configureDonor(t, true, caps)

	var endpoint string
	waitForMeshWithin(t, testTimeout, "the donor to start serving", func() bool {
		runtime := m.donorAgent.directState()
		if runtime == nil || runtime.relayState() == nil {
			return false
		}
		addr, ok := runtime.udpAddr()
		if !ok {
			return false
		}
		endpoint = addr.String()
		return true
	})
	return endpoint
}

// startRelayedMesh brings up a donor plus two peers that cannot punch to each
// other, and wires the harness's Cradle Server to hand out one allocation for
// the donor. A test that wants a different allocation mints its own.
func startRelayedMesh(t *testing.T) *mesh {
	t.Helper()
	m := startDonorMesh(t, Config{}, Config{})
	donorEndpoint := m.openDonor(t, relayCapsFrame{})
	m.authenticate(t, m.node, m.nodeAuth)
	m.authenticate(t, m.controller, m.controllerAuth)
	// Every direct candidate the Node offers is a TEST-NET address that never
	// answers, so the direct attempt has to expire.
	m.rewrite = func(message *pathMessage) {
		if message.Type == pathMessageAccept && message.Relay == nil {
			message.Candidates = []pathCandidate{{Kind: "lan", Addr: "192.0.2.1:65000"}}
		}
	}
	m.onRelayRequest = func(string) (string, []string, bool) {
		return m.mintGrant(t, nil), []string{donorEndpoint}, true
	}
	return m
}

// TestRelayedPathCarriesEnvelopesThroughADonor is the end-to-end relayed path:
// the peers cannot punch to each other, so the controller asks for an
// allocation, both sides bind through the donor, and the link's envelopes cross
// on the relayed lane while relayd carries nothing but the barrier.
func TestRelayedPathCarriesEnvelopesThroughADonor(t *testing.T) {
	m := startRelayedMesh(t)
	first := meshEnvelope(t, 1, meshPayload(1))
	m.controller.send(t, first)

	waitForMeshWithin(t, relaySwitchTimeout, "the relayed switch", func() bool {
		return m.relay.switchBarriers("controller") > 0
	})
	if requests := m.relayRequestCount("controller"); requests != 1 {
		t.Fatalf("the controller asked for %d allocations, want 1", requests)
	}

	sent := [][]byte{first}
	for seq := uint32(2); seq <= 11; seq++ {
		body := meshEnvelope(t, seq, meshPayload(seq))
		sent = append(sent, body)
		m.controller.send(t, body)
	}
	for index, want := range sent {
		got, err := m.node.next(t, testTimeout)
		if err != nil {
			t.Fatalf("node pipe after %d envelopes: %v", index, err)
		}
		if string(got) != string(want) {
			t.Fatalf("relayed envelope %d differs from what the session wrote", index)
		}
		if seq := envelopeSeq(t, got); seq != uint32(index+1) {
			t.Fatalf("relayed envelope %d carries sequence %d", index, seq)
		}
	}

	// relayd carried the pre-switch envelope and the barrier, nothing else.
	if relayed, _, _, _ := m.relay.counts(); relayed != 1 {
		t.Fatalf("relayd forwarded %d envelopes, want only the one sent before the switch", relayed)
	}
	// The donor actually relayed the lane, and holds exactly one allocation.
	snapshot := m.donorAgent.directState().relayState().Snapshot()
	if snapshot.Active != 1 {
		t.Fatalf("the donor holds %d allocations, want 1", snapshot.Active)
	}
	if snapshot.Allocations[0].Forwarded == 0 {
		t.Fatal("the donor forwarded nothing")
	}
}

// TestDirectPathWinsWithoutRequestingAnAllocation covers the ranking rule from
// the only side that can waste donor capacity: a link that has a direct path
// must never ask for an allocation.
func TestDirectPathWinsWithoutRequestingAnAllocation(t *testing.T) {
	m := startDonorMesh(t, Config{}, Config{})
	donorEndpoint := m.openDonor(t, relayCapsFrame{})
	m.authenticate(t, m.node, m.nodeAuth)
	m.authenticate(t, m.controller, m.controllerAuth)
	m.onRelayRequest = func(string) (string, []string, bool) {
		return m.mintGrant(t, nil), []string{donorEndpoint}, true
	}

	m.controller.send(t, meshEnvelope(t, 1, meshPayload(1)))
	waitForMesh(t, "the direct switch", func() bool {
		return m.relay.switchBarriers("controller") > 0
	})
	// Give the relayed round every chance to fire if the ranking were wrong.
	time.Sleep(500 * time.Millisecond)
	if requests := m.relayRequestCount("controller"); requests != 0 {
		t.Fatalf("a link with a direct path asked for %d allocations", requests)
	}
	if snapshot := m.donorAgent.directState().relayState().Snapshot(); snapshot.Active != 0 {
		t.Fatalf("the donor holds %d allocations for a link on a direct path", snapshot.Active)
	}
}

// TestDonorStoppingFailsTheRelayedLinkClosed covers a donor that stops
// volunteering mid-link: the relayed path dies and the link fails closed
// exactly as a dead direct path does, rather than falling back to relayd.
func TestDonorStoppingFailsTheRelayedLinkClosed(t *testing.T) {
	if testing.Short() {
		// The assertion is "the link dies", and a QUIC connection dies at its
		// idle timeout: a fixed thirty second wait this test cannot shorten.
		t.Skip("a dead path is noticed at the QUIC idle timeout")
	}
	m := startRelayedMesh(t)
	first := meshEnvelope(t, 1, meshPayload(1))
	m.controller.send(t, first)
	m.node.expectEnvelope(t, first)
	waitForMeshWithin(t, relaySwitchTimeout, "the relayed switch", func() bool {
		return m.relay.switchBarriers("controller") > 0
	})
	second := meshEnvelope(t, 2, meshPayload(2))
	m.controller.send(t, second)
	m.node.expectEnvelope(t, second)

	relayedBefore, _, _, _ := m.relay.counts()
	m.configureDonor(t, false, relayCapsFrame{})
	waitForMesh(t, "the donor to stop serving", func() bool {
		runtime := m.donorAgent.directState()
		return runtime == nil || runtime.relayState() == nil
	})

	// No fallback: the relayd socket carries no envelope for this link.
	if relayed, _, _, _ := m.relay.counts(); relayed != relayedBefore {
		t.Fatalf("relayd forwarded %d more envelopes after the donor stopped", relayed-relayedBefore)
	}
	// Path death is link death, on the same terms as a dead direct lane.
	m.node.expectClosedWithin(t, relayDeathTimeout)
}

// TestDonorCapsBoundTheAllocation covers the donor's own limits: the effective
// budget is the smaller of the donor's caps and the grant, and crossing it
// expires the allocation, which fails the link closed.
func TestDonorCapsBoundTheAllocation(t *testing.T) {
	if testing.Short() {
		t.Skip("a dead path is noticed at the QUIC idle timeout")
	}
	// Large enough for the QUIC handshake itself (a few kilobytes of datagrams),
	// small enough that the test crosses it quickly.
	const donorByteCap = 16 << 10
	m := startDonorMesh(t, Config{}, Config{})
	donorEndpoint := m.openDonor(t, relayCapsFrame{ByteCap: donorByteCap, MaxBytesPerSecond: 1 << 20})
	m.authenticate(t, m.node, m.nodeAuth)
	m.authenticate(t, m.controller, m.controllerAuth)
	m.rewrite = func(message *pathMessage) {
		if message.Type == pathMessageAccept && message.Relay == nil {
			message.Candidates = []pathCandidate{{Kind: "lan", Addr: "192.0.2.1:65000"}}
		}
	}
	// The grant asks for far more than the donor configured.
	m.onRelayRequest = func(string) (string, []string, bool) {
		return m.mintGrant(t, func(grant *relayalloc.Grant) { grant.ByteCap = 64 << 20 }), []string{donorEndpoint}, true
	}

	m.controller.send(t, meshEnvelope(t, 1, meshPayload(1)))
	waitForMeshWithin(t, relaySwitchTimeout, "the relayed switch", func() bool {
		return m.relay.switchBarriers("controller") > 0
	})

	// The donor's cap is what binds: the allocation it holds reports the smaller
	// budget, and crossing it retires the allocation.
	relay := m.donorAgent.directState().relayState()
	snapshot := relay.Snapshot()
	if len(snapshot.Allocations) != 1 || snapshot.Allocations[0].ByteCap != donorByteCap {
		t.Fatalf("allocation budget %+v, want the donor's byteCap %d", snapshot.Allocations, donorByteCap)
	}
	payload := make([]byte, 1024)
	for seq := uint32(2); seq <= 40; seq++ {
		m.controller.send(t, meshEnvelope(t, seq, payload))
	}
	waitForMesh(t, "the donor to retire the allocation", func() bool {
		after := relay.Snapshot()
		return after.Active == 0 && after.Expired > 0
	})
	m.node.expectClosedWithin(t, relayDeathTimeout)
	if relayed, _, _, _ := m.relay.counts(); relayed != 1 {
		t.Fatalf("relayd forwarded %d envelopes, want only the one sent before the switch", relayed)
	}
}

// TestRelayRequestIsSentAtMostOncePerLink covers the request's single-shot
// contract: a peer that never answers costs one allocation request, not one per
// retry.
func TestRelayRequestIsSentAtMostOncePerLink(t *testing.T) {
	// A node that declines immediately keeps the direct round short, so the
	// relayed round is what the test observes.
	m := startDonorMesh(t, Config{}, Config{RelayOnly: true})
	donorEndpoint := m.openDonor(t, relayCapsFrame{})
	m.authenticate(t, m.node, m.nodeAuth)
	m.authenticate(t, m.controller, m.controllerAuth)
	m.onRelayRequest = func(string) (string, []string, bool) {
		return m.mintGrant(t, nil), []string{donorEndpoint}, true
	}
	// The peer stays silent on every relayed round.
	m.dropRelayedOffers = true

	first := meshEnvelope(t, 1, meshPayload(1))
	m.controller.send(t, first)
	m.node.expectEnvelope(t, first)
	waitForMesh(t, "the allocation request", func() bool {
		return m.relayRequestCount("controller") > 0
	})
	// The relayed offer is repeated until its window closes; the request must not
	// be repeated with it.
	time.Sleep(relayOfferWindow + 500*time.Millisecond)
	if offers := m.droppedRelayedOffers(); offers < 2 {
		t.Fatalf("the controller sent %d relayed offers, want a retried round", offers)
	}
	if requests := m.relayRequestCount("controller"); requests != 1 {
		t.Fatalf("the controller asked for %d allocations, want exactly 1", requests)
	}
	// Nothing switched: the link is still on relayd and still works.
	m.controller.send(t, meshEnvelope(t, 2, meshPayload(2)))
	m.node.expectEnvelope(t, meshEnvelope(t, 2, meshPayload(2)))
}

// TestDonorReportsRelayStatus covers the accounting frame: enabling the donor
// role reports immediately, so the Cradle Server can show the donation without
// waiting for a tick, and the numbers describe the role that is actually
// running.
func TestDonorReportsRelayStatus(t *testing.T) {
	m := startDonorMesh(t, Config{}, Config{})
	m.openDonor(t, relayCapsFrame{})

	waitForMesh(t, "the donor's first accounting report", func() bool {
		return len(m.relayStatusFrames()) > 0
	})
	first := m.relayStatusFrames()[0]
	if first.Type != relayStatusType {
		t.Fatalf("frame type %q, want %q", first.Type, relayStatusType)
	}
	if first.NodeID != meshDonorNodeID {
		t.Fatalf("frame names node %q, want %q", first.NodeID, meshDonorNodeID)
	}
	// Nothing has been allocated yet: a fresh donor reports an empty table, not
	// invented numbers, and its totals start at zero.
	if first.Active != 0 || first.Expired != 0 || first.Rejected != 0 {
		t.Fatalf("fresh donor reports active=%d expired=%d rejected=%d, want all zero",
			first.Active, first.Expired, first.Rejected)
	}
	if first.BytesForwarded != 0 || first.DatagramsForwarded != 0 || first.DatagramsDropped != 0 {
		t.Fatalf("fresh donor reports bytes=%d forwarded=%d dropped=%d, want all zero",
			first.BytesForwarded, first.DatagramsForwarded, first.DatagramsDropped)
	}
	if first.UptimeSeconds < 0 {
		t.Fatalf("frame reports a negative uptime of %d seconds", first.UptimeSeconds)
	}
	if first.Allocations == nil {
		t.Fatal("frame omits its allocation table, want an empty list")
	}

	// A second configuration replaces the role, and the replacement reports on
	// its own: the counters belong to the donor that is running now.
	m.configureDonor(t, true, relayCapsFrame{})
	waitForMesh(t, "a report from the replaced donor role", func() bool {
		return len(m.relayStatusFrames()) >= 2
	})
}

// TestDonorStopsReportingWhenDisabled covers the other half of the contract:
// withdrawal ends the reports, so the Cradle Server sees the donation stop
// instead of a stale table that looks live.
func TestDonorStopsReportingWhenDisabled(t *testing.T) {
	previous := relayStatusInterval
	relayStatusInterval = 20 * time.Millisecond
	t.Cleanup(func() { relayStatusInterval = previous })

	m := startDonorMesh(t, Config{}, Config{})
	m.openDonor(t, relayCapsFrame{})
	waitForMesh(t, "repeated accounting reports", func() bool {
		return len(m.relayStatusFrames()) >= 2
	})

	m.configureDonor(t, false, relayCapsFrame{})
	waitForMesh(t, "the donor role to stop", func() bool {
		runtime := m.donorAgent.directState()
		return runtime == nil || runtime.relayState() == nil
	})
	// Let any report already in flight land before counting.
	time.Sleep(100 * time.Millisecond)
	settled := len(m.relayStatusFrames())
	time.Sleep(200 * time.Millisecond)
	if after := len(m.relayStatusFrames()); after != settled {
		t.Fatalf("a disabled donor sent %d more accounting frames", after-settled)
	}
}
