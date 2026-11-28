package fabricwire

import (
	"encoding/binary"
	"errors"
	"testing"
)

// Kind codes are wire constants: a client that reads the wrong number for a
// kind mis-routes or rejects the frame, so the table itself is the contract.
func TestKindCodesAreStable(t *testing.T) {
	want := map[string]byte{
		KindLinkOpen:   1,
		KindLinkReady:  2,
		KindData:       3,
		KindPeerClosed: 4,
		KindError:      5,
		KindLinkSwitch: 6,
	}
	for kind, code := range want {
		if got, ok := kindCode(kind); !ok || got != code {
			t.Fatalf("kindCode(%q) = %d, %v; want %d", kind, got, ok, code)
		}
		if got, ok := kindFromCode(code); !ok || got != kind {
			t.Fatalf("kindFromCode(%d) = %q, %v; want %q", code, got, ok, kind)
		}
	}
	if _, ok := kindFromCode(0); ok {
		t.Fatal("kind code 0 was accepted")
	}
	if _, ok := kindFromCode(7); ok {
		t.Fatal("unknown kind code 7 was accepted")
	}
	if _, ok := kindCode("unknown_kind"); ok {
		t.Fatal("unknown kind name was accepted")
	}
}

func TestLinkSwitchEnvelopeRoundTrips(t *testing.T) {
	payload := []byte(`{"version":1,"switchingFromSeq":1024}`)
	encoded, err := Encode(Envelope{
		Version: ProtocolVersion, FabricID: "fab-a", NodeID: "node-a", LinkID: "link-a",
		Seq: 1024, Kind: KindLinkSwitch, Priority: PriorityControl, Payload: payload,
	}, 1024)
	if err != nil {
		t.Fatalf("encode: %v", err)
	}
	if encoded[1] != 6 {
		t.Fatalf("kind byte = %d, want 6", encoded[1])
	}
	if encoded[2] != 1 {
		t.Fatalf("priority byte = %d, want 1 (control)", encoded[2])
	}
	if got := int(binary.BigEndian.Uint32(encoded[20:24])); got != len(payload) {
		t.Fatalf("payload length field = %d, want %d", got, len(payload))
	}

	parsed, err := ParseEnvelope(encoded, 1024)
	if err != nil {
		t.Fatalf("parse: %v", err)
	}
	if parsed.Kind != KindLinkSwitch {
		t.Fatalf("kind = %q, want %q", parsed.Kind, KindLinkSwitch)
	}
	if parsed.Priority != PriorityControl {
		t.Fatalf("priority = %q, want %q", parsed.Priority, PriorityControl)
	}
	if parsed.Seq != 1024 || parsed.LinkID != "link-a" {
		t.Fatalf("envelope = %#v", parsed)
	}
	// The codec never rewrites or normalizes an opaque payload.
	if string(parsed.Payload) != string(payload) {
		t.Fatalf("payload = %q, want %q", parsed.Payload, payload)
	}
}

// Every kind shares one codec, so a kind-6 frame must obey the same header
// validation as the kinds relayd already carried.
func TestParseEnvelopeRejectsMalformedLinkSwitch(t *testing.T) {
	valid, err := Encode(Envelope{
		Version: ProtocolVersion, FabricID: "fab-a", NodeID: "node-a", LinkID: "link-a",
		Kind: KindLinkSwitch, Priority: PriorityControl, Payload: []byte("{}"),
	}, 1024)
	if err != nil {
		t.Fatalf("encode: %v", err)
	}
	cases := map[string]func([]byte) []byte{
		"unknown kind code": func(data []byte) []byte {
			data[1] = 7
			return data
		},
		"wrong version": func(data []byte) []byte {
			data[0] = 2
			return data
		},
		"truncated payload": func(data []byte) []byte {
			return data[:len(data)-1]
		},
		"empty payload": func(data []byte) []byte {
			binary.BigEndian.PutUint32(data[20:24], 0)
			return data[:HeaderBytes]
		},
	}
	for name, mutate := range cases {
		data := mutate(append([]byte(nil), valid...))
		if _, err := ParseEnvelope(data, 1024); !errors.Is(err, ErrInvalidEnvelope) {
			t.Fatalf("%s: err = %v, want %v", name, err, ErrInvalidEnvelope)
		}
	}
}
