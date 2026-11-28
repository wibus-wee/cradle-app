package agent

import (
	"bufio"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
)

// protocolVersion is the version of the IPC contract in
// protocol/README.md § "Fabric agent IPC". It appears in the authentication
// frame and changes on any breaking framing or semantic change.
const protocolVersion = 1

const (
	// LengthPrefixBytes is the width of the big-endian length prefix that
	// starts every frame.
	LengthPrefixBytes = 4
	// MaxFrameBytes bounds one frame body in both directions: 1 MiB, matching
	// the relay frame cap. A length of 0 or above this bound closes the
	// connection.
	MaxFrameBytes = 1 << 20
)

// Roles accepted in the authentication frame.
const (
	roleNode       = "node"
	roleController = "controller"
)

// authFrame is the first and only JSON frame on a connection. It carries the
// shared token, the pipe role, the relay endpoint, the authenticated route,
// and the pre-signed upgrade headers. The agent uses it once and never
// persists it.
//
// An authentication frame the agent cannot accept closes the connection with
// no reply at all: the Cradle Server treats any pre-frame close as "agent
// unavailable" and falls back to relayd WebSockets.
type authFrame struct {
	Version  int               `json:"version"`
	Token    string            `json:"token"`
	Role     string            `json:"role"`
	RelayURL string            `json:"relayUrl"`
	FabricID string            `json:"fabricId"`
	NodeID   string            `json:"nodeId"`
	LinkID   string            `json:"linkId"`
	Headers  map[string]string `json:"headers"`
}

// controller reports whether the frame authenticates a Controller pipe, which
// carries exactly one link.
func (a authFrame) controller() bool { return a.Role == roleController }

// frameTooLargeError reports a length prefix outside [1, MaxFrameBytes]. The
// connection is closed without a reply; the type exists so the session can log
// why it ended.
type frameTooLargeError struct {
	length uint32
}

// Error reports the rejected length against the accepted bounds.
func (e frameTooLargeError) Error() string {
	return fmt.Sprintf("frame length %d outside [1, %d]", e.length, MaxFrameBytes)
}

// errTruncatedFrame reports a connection that ended inside a frame.
var errTruncatedFrame = errors.New("agent: truncated frame")

// frameReader decodes length-prefixed frames from one connection. It never
// allocates more than MaxFrameBytes and rejects larger frames before reading a
// body.
type frameReader struct {
	r *bufio.Reader
}

// read returns the next frame body: either the authentication JSON object or
// one complete v3 envelope, depending on how far the pipe has progressed.
func (fr *frameReader) read() ([]byte, error) {
	var header [LengthPrefixBytes]byte
	if _, err := io.ReadFull(fr.r, header[:]); err != nil {
		return nil, err
	}
	length := binary.BigEndian.Uint32(header[:])
	if length < 1 || int64(length) > MaxFrameBytes {
		return nil, frameTooLargeError{length: length}
	}
	body := make([]byte, length)
	if _, err := io.ReadFull(fr.r, body); err != nil {
		if errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) {
			return nil, errTruncatedFrame
		}
		return nil, err
	}
	return body, nil
}

// encodeFrame prepends the length prefix to one frame body.
func encodeFrame(body []byte) []byte {
	frame := make([]byte, LengthPrefixBytes+len(body))
	binary.BigEndian.PutUint32(frame, uint32(len(body)))
	copy(frame[LengthPrefixBytes:], body)
	return frame
}
