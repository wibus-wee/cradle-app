// Package stun answers RFC 5389 binding requests so Fabric agents can learn
// their public UDP mapping and decide whether a direct QUIC path is worth
// attempting. relayd is the only stable rendezvous both agents already share,
// which is why the responder lives here instead of behind a third-party STUN
// service.
//
// The responder is stateless and deliberately narrow: it answers a binding
// request with exactly one XOR-MAPPED-ADDRESS attribute and forgets the
// exchange. It does not authenticate, allocate, or relay, and it does not
// implement the RFC 5389 420 error path for unknown comprehension-required
// attributes, because every attribute such a client could send changes nothing
// about the observed source address it is asking for.
package stun

import (
	"encoding/binary"
	"net/netip"
)

const (
	// MagicCookie identifies an RFC 5389 message. Without it, the datagram is
	// not STUN (RFC 3489 layout is not supported) and is dropped unread.
	MagicCookie uint32 = 0x2112A442

	// headerBytes is the fixed message header: type, length, cookie, and the
	// 12-byte transaction id.
	headerBytes = 20
	// transactionIDBytes is both the transaction id length and the part of
	// the XOR key that follows the magic cookie.
	transactionIDBytes = 12

	messageTypeBindingRequest uint16 = 0x0001
	messageTypeBindingSuccess uint16 = 0x0101

	attributeXORMappedAddress uint16 = 0x0020

	familyIPv4 byte = 0x01
	familyIPv6 byte = 0x02

	// valueBytes is the aligned attribute value length for an IPv6 address:
	// one reserved byte, one family byte, two port bytes, sixteen address
	// bytes. IPv4 uses eight.
	valueBytesIPv4 = 4 + 4
	valueBytesIPv6 = 4 + 16
	// responseBytes bounds every response this package writes.
	responseBytes = headerBytes + 4 + valueBytesIPv6
	// maxPacketBytes is the datagram buffer. A binding request is a few dozen
	// bytes; a larger datagram cannot be a well-formed request once read into
	// this buffer, because its declared length will not fit.
	maxPacketBytes = 1500
)

// bindingRequest reports whether data is a well-formed binding request and
// returns its transaction id. Attributes are not inspected. Anything else — a
// short datagram, a different message type, a wrong magic cookie, or a declared
// length that does not fit the datagram — is not a request and must be dropped
// silently: answering would let a stranger use relayd to reflect traffic.
func bindingRequest(data []byte) (transactionID [transactionIDBytes]byte, ok bool) {
	if len(data) < headerBytes {
		return transactionID, false
	}
	if binary.BigEndian.Uint16(data[0:2]) != messageTypeBindingRequest {
		return transactionID, false
	}
	length := int(binary.BigEndian.Uint16(data[2:4]))
	// RFC 5389 requires attributes to be 4-byte aligned, so a message length
	// that is not a multiple of four is malformed.
	if length%4 != 0 || headerBytes+length > len(data) {
		return transactionID, false
	}
	if binary.BigEndian.Uint32(data[4:8]) != MagicCookie {
		return transactionID, false
	}
	copy(transactionID[:], data[8:headerBytes])
	return transactionID, true
}

// appendBindingSuccess writes a binding success response carrying one
// XOR-MAPPED-ADDRESS attribute for addr onto buf and returns it. buf must have
// room for responseBytes bytes; the read loop reuses one buffer so replying
// costs no allocation.
func appendBindingSuccess(buf []byte, transactionID [transactionIDBytes]byte, addr netip.AddrPort) []byte {
	// A v4-mapped v6 client is reported as the IPv4 address it actually used,
	// which is also the comparison an agent makes against its own candidates.
	ip := addr.Addr().Unmap()
	family := familyIPv4
	addressBytes := 4
	if ip.Is6() {
		family = familyIPv6
		addressBytes = 16
	}
	valueLength := 4 + addressBytes

	out := buf[:headerBytes+4+valueLength]
	binary.BigEndian.PutUint16(out[0:2], messageTypeBindingSuccess)
	binary.BigEndian.PutUint16(out[2:4], uint16(4+valueLength))
	binary.BigEndian.PutUint32(out[4:8], MagicCookie)
	copy(out[8:headerBytes], transactionID[:])

	// Attribute header: the XOR-MAPPED-ADDRESS value header plus the encoded
	// address. Its length excludes the four attribute header bytes.
	binary.BigEndian.PutUint16(out[20:22], attributeXORMappedAddress)
	binary.BigEndian.PutUint16(out[22:24], uint16(valueLength))
	out[24] = 0 // reserved, zero
	out[25] = family
	binary.BigEndian.PutUint16(out[26:28], addr.Port()^uint16(MagicCookie>>16))

	// The XOR key is the magic cookie followed by the transaction id, which is
	// what makes a mapped address useless to anyone who did not see the
	// request.
	var xorKey [16]byte
	binary.BigEndian.PutUint32(xorKey[0:4], MagicCookie)
	copy(xorKey[4:], transactionID[:])
	if family == familyIPv4 {
		raw := ip.As4()
		for i := range raw {
			out[28+i] = raw[i] ^ xorKey[i]
		}
	} else {
		raw := ip.As16()
		for i := range raw {
			out[28+i] = raw[i] ^ xorKey[i]
		}
	}
	return out
}
