package fabricwire

import (
	"bytes"
	"encoding/binary"
	"errors"
	"io"
	"testing"
)

// TestFrameRoundTrip covers the codec both carriers share: a body survives the
// prefix unchanged, and an empty destination works like an appended one.
func TestFrameRoundTrip(t *testing.T) {
	bodies := [][]byte{
		{0x01},
		[]byte("a v3 envelope"),
		bytes.Repeat([]byte{0xff}, MaxFrameBytes),
	}
	for _, body := range bodies {
		frame := AppendFrame(nil, body)
		got, err := ReadFrame(bytes.NewReader(frame))
		if err != nil {
			t.Fatalf("reading a %d-byte body: %v", len(body), err)
		}
		if !bytes.Equal(got, body) {
			t.Fatalf("body of %d bytes came back as %d bytes", len(body), len(got))
		}
	}
}

// TestAppendFrameExtends covers appending into a buffer that already holds
// bytes, which the lane's writer relies on to reuse one buffer per frame.
func TestAppendFrameExtends(t *testing.T) {
	frame := AppendFrame([]byte("prefix"), []byte("body"))
	if string(frame[:len("prefix")]) != "prefix" {
		t.Fatalf("existing bytes were not preserved: %q", frame)
	}
	body, err := ReadFrame(bytes.NewReader(frame[len("prefix"):]))
	if err != nil {
		t.Fatalf("reading the appended frame: %v", err)
	}
	if string(body) != "body" {
		t.Fatalf("body = %q, want %q", body, "body")
	}
}

// TestReadFrameRejectsUnusableLengths covers both ends of the length contract:
// zero and the frame cap plus one are refused before any body is read.
func TestReadFrameRejectsUnusableLengths(t *testing.T) {
	cases := map[string]uint32{
		"empty":     0,
		"oversized": MaxFrameBytes + 1,
	}
	for name, length := range cases {
		t.Run(name, func(t *testing.T) {
			var header [FrameHeaderBytes]byte
			binary.BigEndian.PutUint32(header[:], length)
			_, err := ReadFrame(bytes.NewReader(header[:]))
			var sizeErr FrameSizeError
			if !errors.As(err, &sizeErr) {
				t.Fatalf("error = %v, want a FrameSizeError", err)
			}
			if sizeErr.Length != length {
				t.Fatalf("rejected length = %d, want %d", sizeErr.Length, length)
			}
		})
	}
}

// TestReadFrameRejectsTruncation covers a carrier that ends inside a frame,
// including one that ends inside the prefix itself.
func TestReadFrameRejectsTruncation(t *testing.T) {
	frame := AppendFrame(nil, []byte("truncated body"))
	if _, err := ReadFrame(bytes.NewReader(frame[:len(frame)-1])); !errors.Is(err, ErrTruncatedFrame) {
		t.Fatalf("error = %v, want ErrTruncatedFrame", err)
	}
	if _, err := ReadFrame(bytes.NewReader(frame[:2])); !errors.Is(err, ErrTruncatedFrame) {
		t.Fatalf("error = %v, want ErrTruncatedFrame", err)
	}
	if _, err := ReadFrame(bytes.NewReader(nil)); !errors.Is(err, io.EOF) {
		t.Fatalf("error = %v, want io.EOF at a clean end of carrier", err)
	}
}
