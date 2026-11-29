package agent

// Direct paths across a real NAT, not just across loopback.
//
// The mesh harness can already rewrite a candidate to an address that never
// answers, which proves the *fallback* but not the punch. These tests put a
// natlab device in front of each agent's UDP socket, so the address a peer dials
// is a mapping the agent's own reflex probe opened, and whether the dial arrives
// is decided by the device's ingress policy instead of by the test.
//
// One asymmetry is inherent to a userland device on real sockets and worth
// stating: a private endpoint's outbound datagram to a foreign address is
// delivered by the kernel, so only the device it is addressed to ever sees it.
// A punch is therefore decided by the receiving side's ingress policy, which is
// exactly the copy of it the dialling agent has to get through; the dialling
// side's device carries its probe and nothing else.

import (
	"context"
	"testing"

	"github.com/cradle/relayd/internal/natlab"
)

// natlabDevice starts one device for one agent and closes it with the test.
func natlabDevice(t *testing.T, mapping natlab.Mapping) *natlab.Device {
	t.Helper()
	device, err := natlab.New(context.Background(), natlab.Config{Mapping: mapping})
	if err != nil {
		t.Fatalf("creating a NAT device: %v", err)
	}
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), testTimeout)
		defer cancel()
		if err := device.Close(ctx); err != nil {
			t.Errorf("closing a NAT device: %v", err)
		}
	})
	return device
}

// behindNAT rewrites a path reply so it carries only the address a peer on the
// public side can reach: the agent's NAT mapping.
//
// An agent behind a NAT advertises its own socket as a candidate as well, and on
// loopback that address is reachable, so leaving it in would let the peer dial
// around the device. A mapping that is not open yet is reported as a reply type
// the negotiating agent does not know, which protocol/README.md § "Agent path
// control over IPC" says it ignores: the offer loop retries, and the probe has
// finished long before the first retry.
func behindNAT(device *natlab.Device) func(*pathMessage) {
	return func(message *pathMessage) {
		if message.Type != pathMessageAccept || message.Relay != nil {
			return
		}
		mapped, ok := device.MappedAddr()
		if !ok {
			message.Type = "no-mapping-yet"
			return
		}
		message.Candidates = []pathCandidate{{Kind: string(CandidateSTUN), Addr: mapped.String()}}
	}
}

// TestNatlabEasyNATCarriesTheDirectPath covers the punch an easy NAT allows: both
// agents sit behind an endpoint-independent device, the Controller dials the
// mapping the Node's reflex probe opened, and the link's envelopes move to QUIC
// while relayd carries the barrier and nothing after it.
func TestNatlabEasyNATCarriesTheDirectPath(t *testing.T) {
	controllerDevice := natlabDevice(t, natlab.EndpointIndependent)
	nodeDevice := natlabDevice(t, natlab.EndpointIndependent)
	// The agents probe their device's gateway instead of relayd, which is what
	// makes the mapping, the reported address and the punchable address the same
	// fact.
	m := startMesh(t,
		Config{STUNServer: controllerDevice.GatewayAddr()},
		Config{STUNServer: nodeDevice.GatewayAddr()})
	m.rewrite = behindNAT(nodeDevice)
	m.start(t)

	first := meshEnvelope(t, 1, meshPayload(1))
	m.controller.send(t, first)
	waitForMesh(t, "the barrier of a punched direct path", func() bool {
		return m.relay.switchBarriers("controller") > 0
	})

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
			t.Fatalf("envelope %d differs: got %d bytes, want %d", index, len(got), len(want))
		}
	}

	// The direct path crossed the Node's NAT: those datagrams were admitted by
	// the device, not delivered around it.
	stats := nodeDevice.Stats()
	if stats.Forwarded == 0 {
		t.Fatal("the Node's NAT forwarded nothing, so the direct path did not cross it")
	}
	if stats.Dropped != 0 {
		t.Fatalf("an endpoint-independent device dropped %d datagrams", stats.Dropped)
	}
	private, ok := nodeDevice.PrivateAddr()
	if !ok {
		t.Fatal("the Node's NAT learned no private endpoint")
	}
	mapped, ok := nodeDevice.MappedAddr()
	if !ok {
		t.Fatal("the Node's reflex probe opened no mapping")
	}
	if mapped == private {
		t.Fatalf("the Node's mapping %s is its own socket", mapped)
	}
	// Both agents are behind a device, even though only the Node's is on the
	// punch's path.
	if _, ok := controllerDevice.MappedAddr(); !ok {
		t.Fatal("the Controller's reflex probe opened no mapping")
	}

	// relayd carried the one envelope written before the switch and the barrier.
	if relayed, _, _, _ := m.relay.counts(); relayed != 1 {
		t.Fatalf("relayd forwarded %d envelopes, want only the one sent before the switch", relayed)
	}
}
