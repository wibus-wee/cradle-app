package agent

// The peer-relay fallback behind a real NAT.
//
// When neither side can punch, the contract ranks a relayed lane below a direct
// path and above the relayd WebSocket. The existing relayed tests reach that
// state by rewriting a candidate to an address that never answers, which proves
// the fallback but not why it was needed. Here the Node sits behind an
// address-dependent device, so the Controller's punch is refused by a NAT that
// has a mapping only for the destination it already spoke to — the situation a
// hard NAT actually creates — and the link has to reach the donor instead.

import (
	"testing"

	"github.com/cradle/relayd/internal/natlab"
)

// TestNatlabHardNATsFallBackToThePeerRelay covers the relayed path end to end:
// two agents behind address-dependent devices, one refused punch, one
// allocation, both sides bound through a donor on the public side, and the
// link's envelopes carried by the donor instead of by relayd.
func TestNatlabHardNATsFallBackToThePeerRelay(t *testing.T) {
	controllerDevice := natlabDevice(t, natlab.AddressDependent)
	nodeDevice := natlabDevice(t, natlab.AddressDependent)
	m := startDonorMesh(t,
		Config{STUNServer: controllerDevice.GatewayAddr()},
		Config{STUNServer: nodeDevice.GatewayAddr()})
	donorEndpoint := m.openDonor(t, relayCapsFrame{})
	m.authenticate(t, m.node, m.nodeAuth)
	m.authenticate(t, m.controller, m.controllerAuth)
	m.rewrite = behindNAT(nodeDevice)
	m.onRelayRequest = func(string) (string, []string, bool) {
		return m.mintGrant(t, nil), []string{donorEndpoint}, true
	}

	first := meshEnvelope(t, 1, meshPayload(1))
	m.controller.send(t, first)
	waitForMeshWithin(t, relaySwitchTimeout, "the relayed switch", func() bool {
		return m.relay.switchBarriers("controller") > 0
	})

	// The punch really was attempted and really was refused: the Node's device
	// holds a mapping for its own probe and admits nothing else.
	stats := nodeDevice.Stats()
	if stats.Dropped == 0 {
		t.Fatal("the address-dependent device admitted the punch, so this is not a hard NAT")
	}
	if stats.Forwarded != 0 {
		t.Fatalf("the address-dependent device forwarded %d punched datagrams", stats.Forwarded)
	}
	if requests := m.relayRequestCount("controller"); requests != 1 {
		t.Fatalf("the controller asked for %d allocations, want exactly 1", requests)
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
	}

	// The donor carried the lane; relayd carried the one envelope written before
	// the switch and the barrier.
	snapshot := m.donorAgent.directState().relayState().Snapshot()
	if snapshot.Active != 1 {
		t.Fatalf("the donor holds %d allocations, want 1", snapshot.Active)
	}
	if snapshot.Allocations[0].Forwarded == 0 {
		t.Fatal("the donor forwarded nothing")
	}
	if relayed, _, _, _ := m.relay.counts(); relayed != 1 {
		t.Fatalf("relayd forwarded %d envelopes, want only the one sent before the switch", relayed)
	}
}
