package agent

// Direct-path behaviour, driven end to end: two real agents, their IPC pipes,
// and a relayd stand-in. Every negotiation, switch, and failure below is
// observed through the same surfaces Cradle Servers use.

import (
	"testing"
	"time"
)

// directState reports this agent's direct-path runtime. Tests use it to observe
// that a relayd-only agent never touched UDP, and to break a live lane.
func (a *Agent) directState() *directRuntime {
	a.directMu.Lock()
	defer a.directMu.Unlock()
	return a.direct
}

// TestDirectPathCarriesEnvelopesAfterTheBarrier covers the happy path: both
// agents negotiate over loopback, the barrier appears on the relayd socket, and
// every later envelope reaches the peer's Cradle Server over QUIC without
// touching relayd again.
func TestDirectPathCarriesEnvelopesAfterTheBarrier(t *testing.T) {
	m := startMesh(t, Config{}, Config{})
	m.start(t)

	// The first envelope is what tells the Controller's agent the Fabric
	// session has started, so it is also what starts the negotiation.
	first := meshEnvelope(t, 1, meshPayload(1))
	m.controller.send(t, first)

	waitForMesh(t, "the switch barrier on the relay path", func() bool {
		return m.relay.switchBarriers("controller") > 0
	})
	if relayed, _, _, _ := m.relay.counts(); relayed != 1 {
		t.Fatalf("relayd forwarded %d envelopes before the barrier, want the initial one", relayed)
	}

	const total = 21
	sent := [][]byte{first}
	for seq := uint32(2); seq <= total; seq++ {
		body := meshEnvelope(t, seq, meshPayload(seq))
		sent = append(sent, body)
		m.controller.send(t, body)
	}

	// The Cradle Server on the Node side must see every envelope, byte for
	// byte, in sequence order.
	for index, want := range sent {
		got, err := m.node.next(t, testTimeout)
		if err != nil {
			t.Fatalf("node pipe after %d envelopes: %v", index, err)
		}
		if string(got) != string(want) {
			t.Fatalf("envelope %d differs: got %d bytes, want %d", index, len(got), len(want))
		}
		if seq := envelopeSeq(t, got); seq != uint32(index+1) {
			t.Fatalf("envelope %d carries sequence %d", index, seq)
		}
	}

	// Nothing after the barrier may touch the relayd socket.
	relayedAfter, _, _, _ := m.relay.counts()
	time.Sleep(200 * time.Millisecond)
	if relayed, _, _, _ := m.relay.counts(); relayed != relayedAfter {
		t.Fatalf("relayd forwarded %d more envelopes after the barrier", relayed-relayedAfter)
	}
	if relayedAfter != 1 {
		t.Fatalf("relayd forwarded %d envelopes in total, want only the first", relayedAfter)
	}
}

// TestDirectPathBuffersLaneFramesUntilTheBarrier forces the race the contract
// describes: the lane delivers before the barrier does. The receiving agent must
// hold every frame and release it in the order the session wrote it.
func TestDirectPathBuffersLaneFramesUntilTheBarrier(t *testing.T) {
	m := startMesh(t, Config{}, Config{})
	// Hold the barrier on the wire so the lane is guaranteed to deliver first.
	m.relay.barrierDelay = 400 * time.Millisecond
	m.start(t)

	m.controller.send(t, meshEnvelope(t, 1, meshPayload(1)))
	waitForMesh(t, "the barrier to reach the relay", func() bool {
		return m.relay.switchBarriers("controller") > 0
	})

	// Everything here leaves before the barrier can, so it arrives on the lane
	// first and must wait.
	sent := [][]byte{meshEnvelope(t, 1, meshPayload(1))}
	for seq := uint32(2); seq <= 31; seq++ {
		body := meshEnvelope(t, seq, meshPayload(seq))
		sent = append(sent, body)
		m.controller.send(t, body)
	}

	// Only the envelope that travelled before the barrier may have been
	// forwarded so far; the rest are buffered.
	first, err := m.node.next(t, testTimeout)
	if err != nil {
		t.Fatalf("node pipe: %v", err)
	}
	if string(first) != string(sent[0]) {
		t.Fatal("the first delivered envelope is not the one sent before the barrier")
	}
	m.node.expectNoEnvelope(t, 150*time.Millisecond)

	// When the barrier lands, the buffer is released strictly in order: no
	// duplicates, no gaps.
	for index, want := range sent[1:] {
		got, err := m.node.next(t, testTimeout)
		if err != nil {
			t.Fatalf("node pipe after %d buffered envelopes: %v", index, err)
		}
		if string(got) != string(want) {
			t.Fatalf("buffered envelope %d differs from what the session wrote", index)
		}
		if seq := envelopeSeq(t, got); seq != uint32(index+2) {
			t.Fatalf("buffered envelope %d carries sequence %d, want %d", index, seq, index+2)
		}
	}
}

// TestDirectPathDeclineKeepsTheLinkOnRelay covers a Node that may not use UDP:
// it declines, nothing is attempted, and the link keeps working.
func TestDirectPathDeclineKeepsTheLinkOnRelay(t *testing.T) {
	m := startMesh(t, Config{}, Config{RelayOnly: true})
	m.start(t)

	for seq := uint32(1); seq <= 3; seq++ {
		m.controller.send(t, meshEnvelope(t, seq, meshPayload(seq)))
	}
	for seq := uint32(1); seq <= 3; seq++ {
		m.node.expectEnvelope(t, meshEnvelope(t, seq, meshPayload(seq)))
	}

	waitForMesh(t, "a decline", func() bool {
		for {
			select {
			case message := <-m.node.paths:
				if message.Type == pathMessageDecline {
					return true
				}
			default:
				return false
			}
		}
	})
	if state := m.nodeAgent.directState(); state != nil {
		t.Fatal("the declining agent bound a UDP socket")
	}
	waitForMesh(t, "the relay to keep carrying envelopes", func() bool {
		relayed, _, _, _ := m.relay.counts()
		return relayed == 3
	})
}

// TestDirectPathHandshakeTimeoutKeepsTheLinkOnRelay points the offer at an
// address that never answers: the race expires and the link is untouched.
func TestDirectPathHandshakeTimeoutKeepsTheLinkOnRelay(t *testing.T) {
	m := startMesh(t, Config{}, Config{})
	m.rewrite = func(message *pathMessage) {
		if message.Type == pathMessageAccept {
			message.Candidates = []pathCandidate{{Kind: "lan", Addr: "192.0.2.1:65000"}}
		}
	}
	m.start(t)

	m.controller.send(t, meshEnvelope(t, 1, meshPayload(1)))
	m.node.expectEnvelope(t, meshEnvelope(t, 1, meshPayload(1)))

	// Let the whole race window pass.
	time.Sleep(handshakeWindow + 300*time.Millisecond)

	m.controller.send(t, meshEnvelope(t, 2, meshPayload(2)))
	m.node.expectEnvelope(t, meshEnvelope(t, 2, meshPayload(2)))
	if relayed, _, barriers, _ := m.relay.counts(); relayed != 2 || barriers != 0 {
		t.Fatalf("relayd saw %d envelopes and %d barriers, want 2 and 0", relayed, barriers)
	}
}

// TestDirectPathWrongKeyKeepsTheLinkOnRelay covers a pinned key that does not
// match the peer's certificate: the handshake fails, the link stays on relayd.
func TestDirectPathWrongKeyKeepsTheLinkOnRelay(t *testing.T) {
	m := startMesh(t, Config{}, Config{})
	m.rewrite = func(message *pathMessage) {
		if message.Type == pathMessageAccept {
			message.QuicKey = unusedKey(t)
		}
	}
	m.start(t)

	m.controller.send(t, meshEnvelope(t, 1, meshPayload(1)))
	m.node.expectEnvelope(t, meshEnvelope(t, 1, meshPayload(1)))

	time.Sleep(handshakeWindow + 300*time.Millisecond)

	m.controller.send(t, meshEnvelope(t, 2, meshPayload(2)))
	m.node.expectEnvelope(t, meshEnvelope(t, 2, meshPayload(2)))
	if relayed, _, barriers, _ := m.relay.counts(); relayed != 2 || barriers != 0 {
		t.Fatalf("relayd saw %d envelopes and %d barriers, want 2 and 0", relayed, barriers)
	}
}

// TestDirectPathDeathClosesTheLink covers path death after a successful switch:
// the pipe ends exactly as it would if the relayd socket had died, and no
// envelope silently continues over relayd.
func TestDirectPathDeathClosesTheLink(t *testing.T) {
	m := startMesh(t, Config{}, Config{})
	m.start(t)

	first := meshEnvelope(t, 1, meshPayload(1))
	m.controller.send(t, first)
	m.node.expectEnvelope(t, first)
	waitForMesh(t, "the switch", func() bool {
		return m.relay.switchBarriers("controller") > 0
	})
	second := meshEnvelope(t, 2, meshPayload(2))
	m.controller.send(t, second)
	m.node.expectEnvelope(t, second)

	// Kill the lane by tearing down the agent's direct-path runtime.
	runtime := m.controllerAgent.directState()
	if runtime == nil {
		t.Fatal("the switching agent has no direct-path runtime")
	}
	runtime.close()

	m.controller.expectClosed(t)
	if relayed, _, _, _ := m.relay.counts(); relayed != 1 {
		t.Fatalf("relayd forwarded %d envelopes, want only the one sent before the switch", relayed)
	}
}

// TestDirectPathReorderOverflowFailsTheLinkClosed covers the bound on the reorder
// buffer: a barrier that never arrives is a link that can no longer be made
// whole, so the link fails instead of buffering without limit.
func TestDirectPathReorderOverflowFailsTheLinkClosed(t *testing.T) {
	m := startMesh(t, Config{}, Config{})
	// Longer than the test: the barrier will not arrive.
	m.relay.barrierDelay = 30 * time.Second
	m.start(t)

	m.controller.send(t, meshEnvelope(t, 1, meshPayload(1)))
	waitForMesh(t, "the barrier to reach the relay", func() bool {
		return m.relay.switchBarriers("controller") > 0
	})

	for seq := uint32(2); seq <= maxPendingDirectFrames+16; seq++ {
		m.controller.send(t, meshEnvelope(t, seq, meshPayload(seq)))
	}
	m.node.expectClosed(t)
}

// TestRelayOnlyReproducesTheRelayPath covers CRADLE_FABRIC_AGENT_UDP=off: no
// UDP socket, no path frames, and the relayd path exactly as it was.
func TestRelayOnlyReproducesTheRelayPath(t *testing.T) {
	m := startMesh(t, Config{RelayOnly: true}, Config{RelayOnly: true})
	m.start(t)

	for seq := uint32(1); seq <= 5; seq++ {
		m.controller.send(t, meshEnvelope(t, seq, meshPayload(seq)))
	}
	for seq := uint32(1); seq <= 5; seq++ {
		m.node.expectEnvelope(t, meshEnvelope(t, seq, meshPayload(seq)))
	}
	if relayed, _, barriers, keepalives := m.relay.counts(); relayed != 5 || barriers != 0 || keepalives != 0 {
		t.Fatalf("relayd saw %d envelopes, %d barriers and %d keepalives, want 5, 0 and 0", relayed, barriers, keepalives)
	}
	if state := m.controllerAgent.directState(); state != nil {
		t.Fatal("a relay-only agent bound a UDP socket")
	}
	assertNoPathFrames(t, m)
}

// TestDirectPathKeepsTheRelayPathAlive covers relayd's idle expiry: a switched
// link carries nothing on the relayd socket, so the agent has to keep that
// socket warm or relayd revokes a healthy link. The keepalive is consumed
// locally and never reaches a Cradle Server.
func TestDirectPathKeepsTheRelayPathAlive(t *testing.T) {
	const interval = 100 * time.Millisecond
	m := startMesh(t, Config{KeepaliveInterval: interval}, Config{KeepaliveInterval: interval})
	// Anything that goes quiet for this long is revoked, which the keepalives
	// must prevent.
	m.relay.idleWindow = 400 * time.Millisecond
	m.start(t)

	m.controller.send(t, meshEnvelope(t, 1, meshPayload(1)))
	waitForMesh(t, "the switch", func() bool {
		return m.relay.switchBarriers("controller") > 0
	})
	m.node.expectEnvelope(t, meshEnvelope(t, 1, meshPayload(1)))

	// From here nothing flows on either path. relayd's idle window is 400ms, so
	// without keepalives both sockets would be gone well before this wait ends.
	deadline := time.Now().Add(1500 * time.Millisecond)
	for time.Now().Before(deadline) {
		select {
		case <-m.controller.gone:
			t.Fatal("the relayd socket was closed for idleness despite keepalives")
		case <-m.node.gone:
			t.Fatal("the relayd socket was closed for idleness despite keepalives")
		default:
		}
		time.Sleep(10 * time.Millisecond)
	}
	if _, _, _, keepalives := m.relay.counts(); keepalives < 3 {
		t.Fatalf("relayd received %d keepalives in 1.5s, want several", keepalives)
	}
	// A keepalive is the floor's liveness signal, not session traffic.
	m.node.expectNoEnvelope(t, 100*time.Millisecond)

	// The link still works in both directions afterwards.
	m.controller.send(t, meshEnvelope(t, 2, meshPayload(2)))
	m.node.expectEnvelope(t, meshEnvelope(t, 2, meshPayload(2)))
}

// assertNoPathFrames checks that neither agent wrote a path-control frame.
func assertNoPathFrames(t *testing.T, m *mesh) {
	t.Helper()
	for name, side := range map[string]*meshSide{"controller": m.controller, "node": m.node} {
		select {
		case message := <-side.paths:
			t.Fatalf("%s agent sent a %q path message", name, message.Type)
		default:
		}
	}
}
