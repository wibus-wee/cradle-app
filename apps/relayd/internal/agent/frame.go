package agent

import (
	"bufio"
	"errors"
	"fmt"

	"github.com/cradle/relayd/internal/fabricwire"
)

// protocolVersion is the version of the IPC contract in
// protocol/README.md § "Fabric agent IPC". It appears in the authentication
// frame and changes on any breaking framing or semantic change.
const protocolVersion = 1

const (
	// LengthPrefixBytes is the width of the big-endian length prefix that
	// starts every frame.
	LengthPrefixBytes = fabricwire.FrameHeaderBytes
	// MaxFrameBytes bounds one frame body in both directions: 1 MiB, matching
	// the relay frame cap. A length of 0 or above this bound closes the
	// connection.
	MaxFrameBytes = fabricwire.MaxFrameBytes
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

// frameReader decodes length-prefixed frames from one connection. The format is
// fabricwire's, shared with the direct QUIC lane, so both carriers cannot drift
// apart on the prefix width or the cap; this type only maps its errors onto the
// diagnostics the session logs.
type frameReader struct {
	r *bufio.Reader
}

// read returns the next frame body: either the authentication JSON object or
// one complete v3 envelope, depending on how far the pipe has progressed.
func (fr *frameReader) read() ([]byte, error) {
	body, err := fabricwire.ReadFrame(fr.r)
	var sizeErr fabricwire.FrameSizeError
	switch {
	case errors.As(err, &sizeErr):
		return nil, frameTooLargeError{length: sizeErr.Length}
	case errors.Is(err, fabricwire.ErrTruncatedFrame):
		// Preserve the session's existing diagnostics for a carrier that ends
		// mid-frame; io.EOF on a clean boundary stays io.EOF.
		return nil, errTruncatedFrame
	case err != nil:
		return nil, err
	}
	return body, nil
}

// encodeFrame prepends the length prefix to one frame body.
func encodeFrame(body []byte) []byte {
	return fabricwire.AppendFrame(nil, body)
}
