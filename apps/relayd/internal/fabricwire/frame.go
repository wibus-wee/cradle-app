package fabricwire

import (
	"encoding/binary"
	"errors"
	"fmt"
	"io"
)

// Length-prefixed framing of one complete Fabric v3 envelope. Two carrier
// paths use exactly this shape — the Cradle Server's IPC pipe
// (protocol/README.md § "Fabric agent IPC") and the direct QUIC lane
// (§ "QUIC profile") — so the codec lives here instead of being restated at
// each carrier, where a cap or prefix width could drift apart unnoticed.
const (
	// FrameHeaderBytes is the width of the big-endian payload length that
	// precedes each frame.
	FrameHeaderBytes = 4
	// MaxFrameBytes bounds one frame body in both directions: 1 MiB, matching
	// the relay frame cap.
	MaxFrameBytes = 1 << 20
)

// ErrTruncatedFrame reports a carrier that ended inside a frame. A length of 0
// or a length above MaxFrameBytes is a FrameSizeError instead: the format
// reserves 0 as a protocol error, so a bare prefix is never a keepalive.
var ErrTruncatedFrame = errors.New("relay: truncated frame")

// FrameSizeError reports a length prefix outside [1, MaxFrameBytes]. The error
// carries the rejected length because the carriers only hold it while
// decoding, and every rejection is logged with the value that caused it.
type FrameSizeError struct {
	Length uint32
}

// Error reports the rejected length against the accepted bounds.
func (e FrameSizeError) Error() string {
	return fmt.Sprintf("relay: frame length %d outside [1, %d]", e.Length, MaxFrameBytes)
}

// ReadFrame reads one frame body from a carrier. It validates the length
// prefix before allocating, so a hostile or corrupt peer cannot make the
// reader reserve more than MaxFrameBytes.
func ReadFrame(r io.Reader) ([]byte, error) {
	var header [FrameHeaderBytes]byte
	if _, err := io.ReadFull(r, header[:]); err != nil {
		if errors.Is(err, io.ErrUnexpectedEOF) {
			return nil, ErrTruncatedFrame
		}
		return nil, err
	}
	length := binary.BigEndian.Uint32(header[:])
	if length < 1 || int64(length) > MaxFrameBytes {
		return nil, FrameSizeError{Length: length}
	}
	body := make([]byte, length)
	if _, err := io.ReadFull(r, body); err != nil {
		if errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) {
			return nil, ErrTruncatedFrame
		}
		return nil, err
	}
	return body, nil
}

// AppendFrame appends body to dst, preceded by its length prefix. It does not
// validate the length: both callers only carry frames they already parsed or
// encoded against MaxFrameBytes, and a silent truncation here would be worse
// than a caller-side check.
func AppendFrame(dst, body []byte) []byte {
	start := len(dst)
	dst = append(dst, make([]byte, FrameHeaderBytes)...)
	binary.BigEndian.PutUint32(dst[start:], uint32(len(body)))
	return append(dst, body...)
}
