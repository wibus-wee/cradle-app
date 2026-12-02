// Package fabricwire holds the parts of the Fabric data plane that every
// forwarding hop needs: the v3 outer-envelope codec and the bounded,
// stream-fair envelope queue.
//
// relayd and the per-machine fabric-agent sit in the same position on the
// wire — two authenticated sockets carrying opaque envelopes — so they must
// share one implementation of scheduling and framing rather than drifting
// apart. Neither hop can read envelope payloads.
package fabricwire

import (
	"encoding/binary"
	"errors"
	"fmt"
)

const (
	PriorityControl = "control"
	PriorityData    = "data"
)

var (
	ErrInvalidEnvelope = errors.New("relay: invalid envelope")
	ErrFrameTooLarge   = errors.New("relay: frame too large")
)

const (
	// ProtocolVersion is the Fabric envelope version carried on the wire.
	ProtocolVersion = 3
	// HeaderBytes is the fixed part of the v3 header that precedes the
	// length-prefixed identifier fields.
	HeaderBytes = 24
)

const (
	KindLinkOpen   = "link_open"
	KindLinkReady  = "link_ready"
	KindData       = "relay_data_frame"
	KindPeerClosed = "relay_peer_closed"
	KindError      = "relay_error"
	// KindLinkSwitch is the direct-path switch barrier. Its payload is
	// end-to-end UTF-8 JSON ({version, switchingFromSeq}) for the two agents
	// only; a forwarding hop validates the header, routes by link, and never
	// inspects the payload. See protocol/README.md, "Envelope kind 6".
	KindLinkSwitch = "link_switch"
)

// Envelope is the v3 outer frame. A forwarding hop learns only Fabric, Node,
// Link and stream routing fields; payload stays end-to-end encrypted.
type Envelope struct {
	Version  int
	FabricID string
	NodeID   string
	LinkID   string
	StreamID string
	Seq      uint32
	Ack      uint32
	Kind     string
	Priority string
	Payload  []byte
}

// ParseEnvelope decodes one v3 envelope. The returned payload aliases data;
// callers that decrypt in place keep the zero-copy property.
func ParseEnvelope(data []byte, maxBytes int64) (Envelope, error) {
	if maxBytes > 0 && int64(len(data)) > maxBytes {
		return Envelope{}, ErrFrameTooLarge
	}
	if len(data) < HeaderBytes || int(data[0]) != ProtocolVersion {
		return Envelope{}, ErrInvalidEnvelope
	}
	kind, ok := kindFromCode(data[1])
	if !ok {
		return Envelope{}, ErrInvalidEnvelope
	}
	priority, ok := priorityFromCode(data[2])
	if !ok {
		return Envelope{}, ErrInvalidEnvelope
	}
	fabricLen := int(binary.BigEndian.Uint16(data[4:6]))
	nodeLen := int(binary.BigEndian.Uint16(data[6:8]))
	linkLen := int(binary.BigEndian.Uint16(data[8:10]))
	streamLen := int(binary.BigEndian.Uint16(data[10:12]))
	seq := binary.BigEndian.Uint32(data[12:16])
	ack := binary.BigEndian.Uint32(data[16:20])
	payloadLen := int(binary.BigEndian.Uint32(data[20:24]))
	expected := HeaderBytes + fabricLen + nodeLen + linkLen + streamLen + payloadLen
	if fabricLen == 0 || nodeLen == 0 || linkLen == 0 || payloadLen == 0 || expected != len(data) {
		return Envelope{}, ErrInvalidEnvelope
	}
	offset := HeaderBytes
	env := Envelope{
		Version: ProtocolVersion, FabricID: string(data[offset : offset+fabricLen]),
		Seq: seq, Ack: ack, Kind: kind, Priority: priority,
	}
	offset += fabricLen
	env.NodeID = string(data[offset : offset+nodeLen])
	offset += nodeLen
	env.LinkID = string(data[offset : offset+linkLen])
	offset += linkLen
	env.StreamID = string(data[offset : offset+streamLen])
	offset += streamLen
	env.Payload = data[offset:]
	if err := env.Validate(maxBytes); err != nil {
		return Envelope{}, err
	}
	return env, nil
}

// Encode serializes one v3 envelope.
func Encode(env Envelope, maxBytes int64) ([]byte, error) {
	if env.Priority == "" {
		env.Priority = PriorityControl
	}
	if err := env.Validate(maxBytes); err != nil {
		return nil, err
	}
	kind, _ := kindCode(env.Kind)
	priority, _ := priorityCode(env.Priority)
	out := make([]byte, HeaderBytes+len(env.FabricID)+len(env.NodeID)+len(env.LinkID)+len(env.StreamID)+len(env.Payload))
	out[0], out[1], out[2] = ProtocolVersion, kind, priority
	binary.BigEndian.PutUint16(out[4:6], uint16(len(env.FabricID)))
	binary.BigEndian.PutUint16(out[6:8], uint16(len(env.NodeID)))
	binary.BigEndian.PutUint16(out[8:10], uint16(len(env.LinkID)))
	binary.BigEndian.PutUint16(out[10:12], uint16(len(env.StreamID)))
	binary.BigEndian.PutUint32(out[12:16], env.Seq)
	binary.BigEndian.PutUint32(out[16:20], env.Ack)
	binary.BigEndian.PutUint32(out[20:24], uint32(len(env.Payload)))
	offset := HeaderBytes
	for _, field := range []string{env.FabricID, env.NodeID, env.LinkID, env.StreamID} {
		copy(out[offset:], field)
		offset += len(field)
	}
	copy(out[offset:], env.Payload)
	return out, nil
}

// Validate reports whether the envelope is routable as-is.
func (env Envelope) Validate(maxBytes int64) error {
	if env.Version != ProtocolVersion || env.FabricID == "" || env.NodeID == "" || env.LinkID == "" || env.Kind == "" || env.Priority == "" || len(env.Payload) == 0 {
		return ErrInvalidEnvelope
	}
	if _, ok := kindCode(env.Kind); !ok {
		return ErrInvalidEnvelope
	}
	if _, ok := priorityCode(env.Priority); !ok {
		return ErrInvalidEnvelope
	}
	for _, value := range []string{env.FabricID, env.NodeID, env.LinkID, env.StreamID} {
		if len(value) > 0xffff {
			return fmt.Errorf("%w: identifier too long", ErrInvalidEnvelope)
		}
	}
	if maxBytes > 0 && int64(HeaderBytes+len(env.FabricID)+len(env.NodeID)+len(env.LinkID)+len(env.StreamID)+len(env.Payload)) > maxBytes {
		return ErrFrameTooLarge
	}
	return nil
}

func priorityCode(priority string) (byte, bool) {
	switch priority {
	case PriorityControl:
		return 1, true
	case PriorityData:
		return 2, true
	default:
		return 0, false
	}
}

func priorityFromCode(code byte) (string, bool) {
	switch code {
	case 1:
		return PriorityControl, true
	case 2:
		return PriorityData, true
	default:
		return "", false
	}
}

func kindCode(kind string) (byte, bool) {
	switch kind {
	case KindLinkOpen:
		return 1, true
	case KindLinkReady:
		return 2, true
	case KindData:
		return 3, true
	case KindPeerClosed:
		return 4, true
	case KindError:
		return 5, true
	case KindLinkSwitch:
		return 6, true
	default:
		return 0, false
	}
}

func kindFromCode(code byte) (string, bool) {
	for _, kind := range []string{KindLinkOpen, KindLinkReady, KindData, KindPeerClosed, KindError, KindLinkSwitch} {
		if candidate, ok := kindCode(kind); ok && candidate == code {
			return kind, true
		}
	}
	return "", false
}
