package stun

import (
	"encoding/binary"
	"net/netip"
	"testing"
)

// RFC 5769 section 2.2 publishes this response for the request from
// 192.0.2.1:32853. Using the published bytes keeps the encoder honest about
// byte order, the XOR key, and the attribute layout instead of only agreeing
// with this package's own decoder.
func TestAppendBindingSuccessMatchesRFC5769Vector(t *testing.T) {
	transactionID := [transactionIDBytes]byte{0xb7, 0xe7, 0xa7, 0x01, 0xbc, 0x34, 0xd6, 0x86, 0xfa, 0x87, 0xdf, 0xae}
	want := []byte{
		0x01, 0x01, 0x00, 0x0c, 0x21, 0x12, 0xa4, 0x42,
		0xb7, 0xe7, 0xa7, 0x01, 0xbc, 0x34, 0xd6, 0x86, 0xfa, 0x87, 0xdf, 0xae,
		0x00, 0x20, 0x00, 0x08, 0x00, 0x01, 0xa1, 0x47, 0xe1, 0x12, 0xa6, 0x43,
	}
	var buf [responseBytes]byte
	got := appendBindingSuccess(buf[:0], transactionID, netip.MustParseAddrPort("192.0.2.1:32853"))
	if string(got) != string(want) {
		t.Fatalf("response = %x\nwant       %x", got, want)
	}
}

func TestAppendBindingSuccessEncodesIPv6(t *testing.T) {
	transactionID := [transactionIDBytes]byte{1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12}
	addr := netip.MustParseAddrPort("[2001:db8::1]:41234")
	var buf [responseBytes]byte
	got := appendBindingSuccess(buf[:0], transactionID, addr)
	if binary.BigEndian.Uint16(got[0:2]) != messageTypeBindingSuccess {
		t.Fatalf("type = %#x", binary.BigEndian.Uint16(got[0:2]))
	}
	if binary.BigEndian.Uint16(got[2:4]) != uint16(4+valueBytesIPv6) {
		t.Fatalf("message length = %d", binary.BigEndian.Uint16(got[2:4]))
	}
	if got[25] != familyIPv6 {
		t.Fatalf("family = %#x, want IPv6", got[25])
	}
	if decoded := decodeXORMappedAddress(t, got); decoded != addr {
		t.Fatalf("decoded = %s, want %s", decoded, addr)
	}
}

// A v4-mapped source must be reported as plain IPv4: agents compare the answer
// against IPv4 candidates, and 0x02-family answers would not match.
func TestAppendBindingSuccessUnmapsIPv4InIPv6(t *testing.T) {
	transactionID := [transactionIDBytes]byte{9}
	addr := netip.MustParseAddrPort("[::ffff:198.51.100.7]:9000")
	var buf [responseBytes]byte
	got := appendBindingSuccess(buf[:0], transactionID, addr)
	if got[25] != familyIPv4 {
		t.Fatalf("family = %#x, want IPv4", got[25])
	}
	if decoded := decodeXORMappedAddress(t, got); decoded != netip.MustParseAddrPort("198.51.100.7:9000") {
		t.Fatalf("decoded = %s", decoded)
	}
}

func TestBindingRequestRejectsNonRequests(t *testing.T) {
	valid := testBindingRequest([transactionIDBytes]byte{1})
	if _, ok := bindingRequest(valid); !ok {
		t.Fatal("well-formed binding request was rejected")
	}
	cases := map[string][]byte{
		"empty":            nil,
		"short header":     valid[:headerBytes-1],
		"non-binding type": withType(valid, 0x0003),
		"success response": withType(valid, messageTypeBindingSuccess),
		"bad magic cookie": withCookie(valid, 0xdeadbeef),
		"unaligned length": withLength(valid, 1),
		"oversized length": withLength(valid, 4096),
	}
	for name, data := range cases {
		if _, ok := bindingRequest(data); ok {
			t.Fatalf("%s: datagram was accepted", name)
		}
	}
}

// decodeXORMappedAddress reads back the single attribute this package writes.
// The server tests use it to verify what a real client would compute.
func decodeXORMappedAddress(t *testing.T, message []byte) netip.AddrPort {
	t.Helper()
	if len(message) < headerBytes+4 {
		t.Fatalf("message too short: %d bytes", len(message))
	}
	if binary.BigEndian.Uint16(message[0:2]) != messageTypeBindingSuccess {
		t.Fatalf("type = %#x", binary.BigEndian.Uint16(message[0:2]))
	}
	if binary.BigEndian.Uint32(message[4:8]) != MagicCookie {
		t.Fatalf("cookie = %#x", binary.BigEndian.Uint32(message[4:8]))
	}
	if binary.BigEndian.Uint16(message[20:22]) != attributeXORMappedAddress {
		t.Fatalf("attribute type = %#x", binary.BigEndian.Uint16(message[20:22]))
	}
	valueLength := int(binary.BigEndian.Uint16(message[22:24]))
	if len(message) < 24+valueLength {
		t.Fatalf("attribute length %d exceeds message", valueLength)
	}
	port := binary.BigEndian.Uint16(message[26:28]) ^ uint16(MagicCookie>>16)
	var xorKey [16]byte
	binary.BigEndian.PutUint32(xorKey[0:4], MagicCookie)
	copy(xorKey[4:], message[8:headerBytes])
	switch message[25] {
	case familyIPv4:
		var raw [4]byte
		for i := range raw {
			raw[i] = message[28+i] ^ xorKey[i]
		}
		return netip.AddrPortFrom(netip.AddrFrom4(raw), port)
	case familyIPv6:
		var raw [16]byte
		for i := range raw {
			raw[i] = message[28+i] ^ xorKey[i]
		}
		return netip.AddrPortFrom(netip.AddrFrom16(raw), port)
	default:
		t.Fatalf("family = %#x", message[25])
		return netip.AddrPort{}
	}
}

func testBindingRequest(transactionID [transactionIDBytes]byte) []byte {
	message := make([]byte, headerBytes)
	binary.BigEndian.PutUint16(message[0:2], messageTypeBindingRequest)
	binary.BigEndian.PutUint32(message[4:8], MagicCookie)
	copy(message[8:headerBytes], transactionID[:])
	return message
}

func withType(message []byte, messageType uint16) []byte {
	out := append([]byte(nil), message...)
	binary.BigEndian.PutUint16(out[0:2], messageType)
	return out
}

func withCookie(message []byte, cookie uint32) []byte {
	out := append([]byte(nil), message...)
	binary.BigEndian.PutUint32(out[4:8], cookie)
	return out
}

func withLength(message []byte, length uint16) []byte {
	out := append([]byte(nil), message...)
	binary.BigEndian.PutUint16(out[2:4], length)
	return out
}
