// Package stunclient implements the client half of RFC 5389 binding requests
// for the fabric agent: it learns which ip:port the network shows the agent's
// shared UDP socket as, so peers know where to punch.
//
// The client never opens a socket. A mapping only means something for the
// socket that will later carry the QUIC lane, so it borrows the agent's one
// UDP socket through Socket and shares it with the transport that owns it
// (a QUIC transport routes non-QUIC datagrams to the client instead of
// dropping them).
//
// Nothing here is persisted and nothing is published to relayd: the mapping is
// an input to agent-to-agent path negotiation, and it is re-learned on a timer
// because a NAT mapping can expire or change.
package stunclient

import (
	"bytes"
	"encoding/binary"
	"errors"
	"fmt"
	"net/netip"
)

// RFC 5389 message layout and the attributes this client reads. The colourful
// set is deliberately small: a binding request carries no attributes, and the
// responder is relayd, whose reply is one mapped address.
const (
	magicCookie          uint32 = 0x2112A442
	headerBytes                 = 20
	transactionIDBytes          = 12
	attributeHeaderBytes        = 4

	messageTypeBindingRequest uint16 = 0x0001
	messageTypeBindingSuccess uint16 = 0x0101
	messageTypeBindingError   uint16 = 0x0111

	attributeMappedAddress    uint16 = 0x0001
	attributeXORMappedAddress uint16 = 0x0020
	attributeErrorCode        uint16 = 0x0009

	familyIPv4 byte = 0x01
	familyIPv6 byte = 0x02
)

// ErrMalformedResponse reports a binding response that cannot be decoded.
// It is not retryable: a responder that answers our transaction id with
// garbage will answer garbage again, so failing the probe beats burning the
// remaining attempts.
var ErrMalformedResponse = errors.New("stun: malformed binding response")

// errForeignDatagram reports a datagram that does not answer our transaction.
// The shared socket also delivers responses to other probes and any stray
// traffic the network sends, so the client skips these and keeps waiting
// inside its own deadline.
var errForeignDatagram = errors.New("stun: datagram belongs to another transaction")

// bindingError is an RFC 5389 error response (message type 0x0111) addressed
// to our transaction id.
type bindingError struct {
	Code   int
	Reason string
}

// Error reports the responder's code and reason phrase.
func (e bindingError) Error() string {
	return fmt.Sprintf("stun: binding failed with code %d (%s)", e.Code, e.Reason)
}

// buildBindingRequest encodes a binding request with an empty attribute list.
// RFC 5389 requires a request and a success response to differ only in message
// type and body, so the header is the whole message here.
func buildBindingRequest(transactionID [transactionIDBytes]byte) []byte {
	request := make([]byte, headerBytes, headerBytes)
	binary.BigEndian.PutUint16(request[0:2], messageTypeBindingRequest)
	// Body length stays zero: no attributes are sent.
	binary.BigEndian.PutUint32(request[4:8], magicCookie)
	copy(request[8:headerBytes], transactionID[:])
	return request
}

// parseBindingResponse decodes a datagram as the answer to one transaction.
// It returns errForeignDatagram for anything that is not a well-formed STUN
// message for this transaction id, because the shared socket carries more than
// this client's replies.
func parseBindingResponse(data []byte, transactionID [transactionIDBytes]byte) (netip.AddrPort, error) {
	if len(data) < headerBytes || binary.BigEndian.Uint32(data[4:8]) != magicCookie {
		return netip.AddrPort{}, errForeignDatagram
	}
	if !bytes.Equal(data[8:headerBytes], transactionID[:]) {
		return netip.AddrPort{}, errForeignDatagram
	}
	messageType := binary.BigEndian.Uint16(data[0:2])
	bodyLength := int(binary.BigEndian.Uint16(data[2:4]))
	// Attributes are 4-byte aligned, so a body length that is not a multiple
	// of four, or one that runs past the datagram, is not a STUN message.
	if bodyLength%4 != 0 || headerBytes+bodyLength > len(data) {
		return netip.AddrPort{}, fmt.Errorf("%w: body length %d does not fit %d bytes", ErrMalformedResponse, bodyLength, len(data))
	}
	body := data[headerBytes : headerBytes+bodyLength]

	switch messageType {
	case messageTypeBindingSuccess:
		return mappedAddressFrom(body, transactionID)
	case messageTypeBindingError:
		return netip.AddrPort{}, errorFrom(body)
	default:
		return netip.AddrPort{}, fmt.Errorf("%w: message type %#04x", ErrMalformedResponse, messageType)
	}
}

// mappedAddressFrom walks the attribute list of a success response. An
// XOR-MAPPED-ADDRESS wins; the deprecated MAPPED-ADDRESS is accepted as a
// fallback so a conventional third-party responder still works, even though
// relayd always sends the XOR form.
func mappedAddressFrom(body []byte, transactionID [transactionIDBytes]byte) (netip.AddrPort, error) {
	var fallback netip.AddrPort
	for offset := 0; offset+attributeHeaderBytes <= len(body); {
		attributeType := binary.BigEndian.Uint16(body[offset : offset+2])
		length := int(binary.BigEndian.Uint16(body[offset+2 : offset+4]))
		valueStart := offset + attributeHeaderBytes
		if valueStart+length > len(body) {
			return netip.AddrPort{}, fmt.Errorf("%w: attribute %#04x runs past the body", ErrMalformedResponse, attributeType)
		}
		value := body[valueStart : valueStart+length]
		switch attributeType {
		case attributeXORMappedAddress:
			mapped, err := decodeMappedAddress(value, transactionID, true)
			if err != nil {
				return netip.AddrPort{}, err
			}
			return mapped, nil
		case attributeMappedAddress:
			mapped, err := decodeMappedAddress(value, transactionID, false)
			if err != nil {
				return netip.AddrPort{}, err
			}
			fallback = mapped
		}
		// Advance to the next attribute, rounding the value up to the 4-byte
		// alignment the format requires.
		offset = valueStart + length + (4-length%4)%4
	}
	if fallback.IsValid() {
		return fallback, nil
	}
	return netip.AddrPort{}, fmt.Errorf("%w: no mapped address attribute", ErrMalformedResponse)
}

// decodeMappedAddress decodes MAPPED-ADDRESS and XOR-MAPPED-ADDRESS, which
// share a layout: reserved byte, family, port, address. The XOR form masks the
// port with the cookie's high half and the address with the cookie followed by
// the transaction id.
func decodeMappedAddress(value []byte, transactionID [transactionIDBytes]byte, obfuscated bool) (netip.AddrPort, error) {
	const prefixBytes = 4
	if len(value) < prefixBytes {
		return netip.AddrPort{}, fmt.Errorf("%w: mapped address value is %d bytes", ErrMalformedResponse, len(value))
	}
	port := binary.BigEndian.Uint16(value[2:4])
	// An IPv6 address is masked with the cookie followed by the transaction id,
	// an IPv4 address with the cookie alone; one array covers both.
	var key [4 + transactionIDBytes]byte
	if obfuscated {
		binary.BigEndian.PutUint32(key[0:4], magicCookie)
		copy(key[4:], transactionID[:])
		port ^= uint16(magicCookie >> 16)
	}

	family := value[1]
	switch family {
	case familyIPv4:
		const addressBytes = 4
		if len(value) < prefixBytes+addressBytes {
			return netip.AddrPort{}, fmt.Errorf("%w: IPv4 mapped address value is %d bytes", ErrMalformedResponse, len(value))
		}
		var address [addressBytes]byte
		for i := range address {
			address[i] = value[prefixBytes+i] ^ key[i]
		}
		if port == 0 {
			return netip.AddrPort{}, fmt.Errorf("%w: mapped address has port 0", ErrMalformedResponse)
		}
		return netip.AddrPortFrom(netip.AddrFrom4(address), port), nil
	case familyIPv6:
		const addressBytes = 16
		if len(value) < prefixBytes+addressBytes {
			return netip.AddrPort{}, fmt.Errorf("%w: IPv6 mapped address value is %d bytes", ErrMalformedResponse, len(value))
		}
		var address [addressBytes]byte
		for i := range address {
			address[i] = value[prefixBytes+i] ^ key[i]
		}
		if port == 0 {
			return netip.AddrPort{}, fmt.Errorf("%w: mapped address has port 0", ErrMalformedResponse)
		}
		return netip.AddrPortFrom(netip.AddrFrom16(address), port), nil
	default:
		return netip.AddrPort{}, fmt.Errorf("%w: address family %#02x", ErrMalformedResponse, family)
	}
}

// errorFrom decodes the ERROR-CODE attribute of an error response. A response
// without one is still an error reply, so it keeps the message type as the
// only evidence of failure.
func errorFrom(body []byte) error {
	for offset := 0; offset+attributeHeaderBytes <= len(body); {
		attributeType := binary.BigEndian.Uint16(body[offset : offset+2])
		length := int(binary.BigEndian.Uint16(body[offset+2 : offset+4]))
		valueStart := offset + attributeHeaderBytes
		if valueStart+length > len(body) {
			break
		}
		if attributeType == attributeErrorCode && length >= 4 {
			value := body[valueStart : valueStart+length]
			class := int(value[2] & 0x07)
			number := int(value[3])
			return bindingError{Code: class*100 + number, Reason: string(bytes.TrimRight(value[4:], "\x00"))}
		}
		offset = valueStart + length + (4-length%4)%4
	}
	return bindingError{Code: 0, Reason: "no ERROR-CODE attribute"}
}
