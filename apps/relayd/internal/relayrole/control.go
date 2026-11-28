package relayrole

import (
	"encoding/base64"
	"encoding/json"
	"fmt"
	"strings"
)

// Control datagrams are the only datagrams this package answers. They are
// prefixed with a single byte so a donor can tell them from QUIC and STUN
// traffic on the shared socket without parsing anything.
const (
	// ControlPrefix marks a relay control datagram (protocol/README.md §
	// "Binding over UDP"). Every other datagram is data.
	ControlPrefix byte = 0xFF

	// maxControlDatagram bounds a control datagram before it is parsed as JSON.
	// A bind request is a few hundred bytes; a larger one is either a defect or
	// an attempt to make a donor parse an unbounded document.
	maxControlDatagram = 4096
)

// Bind failure reasons, verbatim from the contract. A donor never invents one:
// a binder that cannot map a reason to its own recovery step has no way to act
// on it.
const (
	reasonExpired      = "expired"
	reasonUnknownGrant = "unknown_grant"
	reasonCapsExceeded = "caps_exceeded"
	reasonSlotTaken    = "slot_taken"
)

// Control message types.
const (
	controlBind     = "bind"
	controlBindOK   = "bind-ok"
	controlBindFail = "bind-fail"
)

// slotIndex names one of an allocation's two endpoints. The order is fixed
// because it indexes allocation.slots, and the opposite slot is the
// destination of anything a bound peer sends.
type slotIndex int

const (
	slotRequester slotIndex = 0
	slotTarget    slotIndex = 1
	slotCount               = 2
)

// slotName is the wire spelling of a slot.
func slotName(slot slotIndex) string {
	if slot == slotTarget {
		return "target"
	}
	return "requester"
}

// parseSlot maps a wire slot name to its index. An unknown name is a framing
// defect, not a policy decision, so it produces no answer at all.
func parseSlot(name string) (slotIndex, bool) {
	switch name {
	case "requester":
		return slotRequester, true
	case "target":
		return slotTarget, true
	}
	return slotRequester, false
}

// bindRequest is the control JSON a grantholder sends to claim a slot.
type bindRequest struct {
	Type  string `json:"type"`
	Slot  string `json:"slot"`
	Grant string `json:"grant"`
	Nonce string `json:"nonce"`
}

// bindReply is both answer shapes: bind-ok fills AllocationID, Slot and
// ExpiresAt, bind-fail fills Reason. One struct keeps the encoder and the tests
// honest about which fields a donor may emit.
type bindReply struct {
	Type         string `json:"type"`
	AllocationID string `json:"allocationId,omitempty"`
	Slot         string `json:"slot,omitempty"`
	ExpiresAt    int64  `json:"expiresAt,omitempty"`
	Reason       string `json:"reason,omitempty"`
}

// parseBind validates one control datagram far enough to answer it.
//
// Anything that is not a well-formed bind — another control type, a bad slot
// name, a missing grant, a nonce that is not base64url — returns an error and
// therefore no answer: an unknown source must not be able to probe a donor by
// watching which framing mistakes it complains about.
func parseBind(datagram []byte) (slotIndex, bindRequest, error) {
	if len(datagram) > maxControlDatagram {
		return slotRequester, bindRequest{}, fmt.Errorf("relayrole: control datagram of %d bytes", len(datagram))
	}
	if len(datagram) < 2 || datagram[0] != ControlPrefix {
		return slotRequester, bindRequest{}, fmt.Errorf("relayrole: not a control datagram")
	}
	var request bindRequest
	if err := json.Unmarshal(datagram[1:], &request); err != nil {
		return slotRequester, bindRequest{}, fmt.Errorf("relayrole: decoding bind: %w", err)
	}
	if request.Type != controlBind {
		return slotRequester, bindRequest{}, fmt.Errorf("relayrole: unknown control type %q", request.Type)
	}
	slot, ok := parseSlot(request.Slot)
	if !ok {
		return slotRequester, bindRequest{}, fmt.Errorf("relayrole: unknown slot %q", request.Slot)
	}
	if request.Grant == "" {
		return slotRequester, bindRequest{}, fmt.Errorf("relayrole: bind without a grant")
	}
	// The nonce proves freshness to the binder. A donor keeps no replay table
	// for it: a grant names one allocation, and claiming a slot is source-pinned
	// and idempotent, so replaying a bind changes nothing. It is still checked
	// for shape, because accepting arbitrarily shaped input would hide a defect.
	if _, err := decodeNonce(request.Nonce); err != nil {
		return slotRequester, bindRequest{}, err
	}
	return slot, request, nil
}

// decodeNonce decodes the base64url nonce, accepting either padding form.
func decodeNonce(nonce string) ([]byte, error) {
	decoded, err := base64.RawURLEncoding.DecodeString(strings.TrimRight(nonce, "="))
	if err != nil {
		return nil, fmt.Errorf("relayrole: nonce is not base64url: %w", err)
	}
	if len(decoded) == 0 {
		return nil, fmt.Errorf("relayrole: empty nonce")
	}
	return decoded, nil
}

// encodeControl renders one control datagram: the prefix byte followed by the
// JSON body.
func encodeControl(reply bindReply) ([]byte, error) {
	body, err := json.Marshal(reply)
	if err != nil {
		return nil, fmt.Errorf("relayrole: encoding control reply: %w", err)
	}
	datagram := make([]byte, 0, len(body)+1)
	datagram = append(datagram, ControlPrefix)
	return append(datagram, body...), nil
}
