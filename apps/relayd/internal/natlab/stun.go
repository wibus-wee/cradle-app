package natlab

// The reflex half of a device: the RFC 5389 binding exchange a private endpoint
// runs to learn its mapped address.
//
// internal/stun owns relayd's responder and internal/stunclient owns the client
// half the agent uses; neither can report an address other than the one it
// observed, and a device must report the mapping it created rather than the
// source it was asked from. The subset encoded here is therefore deliberately
// three attributes wide — one request with no attributes, one success response
// with XOR-MAPPED-ADDRESS — and matches the decoder that client already uses.

import (
	"encoding/binary"
	"net/netip"
)

const (
	stunMagicCookie uint32 = 0x2112A442

	stunHeaderBytes             = 20
	stunTransactionIDBytes      = 12
	stunBindingRequestType      = 0x0001
	stunBindingSuccessType      = 0x0101
	stunAttributeXORMapped      = 0x0020
	stunFamilyIPv4         byte = 0x01
	// attributeHeaderBytes is the type and length every attribute starts with;
	// mappedValueBytes is the reserved byte, the family, the port, and an IPv4
	// address.
	attributeHeaderBytes = 4
	mappedValueBytes     = 8
	bindingBodyBytes     = attributeHeaderBytes + mappedValueBytes
)

// parseBindingRequest reports the transaction id of a binding request and
// whether the datagram is one. A request that carries attributes is not
// answered: the client half never sends one, and anything else is traffic this
// device has no business replying to.
func parseBindingRequest(datagram []byte) ([stunTransactionIDBytes]byte, bool) {
	var transactionID [stunTransactionIDBytes]byte
	if len(datagram) != stunHeaderBytes {
		return transactionID, false
	}
	if binary.BigEndian.Uint16(datagram[0:2]) != stunBindingRequestType ||
		binary.BigEndian.Uint16(datagram[2:4]) != 0 ||
		binary.BigEndian.Uint32(datagram[4:8]) != stunMagicCookie {
		return transactionID, false
	}
	copy(transactionID[:], datagram[8:stunHeaderBytes])
	if transactionID == ([stunTransactionIDBytes]byte{}) {
		return transactionID, false
	}
	return transactionID, true
}

// buildBindingSuccess encodes one success response naming mapped.
func buildBindingSuccess(transactionID [stunTransactionIDBytes]byte, mapped netip.AddrPort) []byte {
	answer := make([]byte, stunHeaderBytes, stunHeaderBytes+bindingBodyBytes)
	binary.BigEndian.PutUint16(answer[0:2], stunBindingSuccessType)
	binary.BigEndian.PutUint16(answer[2:4], bindingBodyBytes)
	binary.BigEndian.PutUint32(answer[4:8], stunMagicCookie)
	copy(answer[8:stunHeaderBytes], transactionID[:])

	attribute := make([]byte, bindingBodyBytes)
	binary.BigEndian.PutUint16(attribute[0:2], stunAttributeXORMapped)
	binary.BigEndian.PutUint16(attribute[2:4], mappedValueBytes)
	// attribute[4] is the reserved zero byte of the address value.
	attribute[5] = stunFamilyIPv4
	binary.BigEndian.PutUint16(attribute[6:8], mapped.Port()^uint16(stunMagicCookie>>16))
	var key [4]byte
	binary.BigEndian.PutUint32(key[:], stunMagicCookie)
	address := mapped.Addr().Unmap().As4()
	for index := range address {
		attribute[8+index] = address[index] ^ key[index]
	}
	return append(answer, attribute...)
}
