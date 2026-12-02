package agent

import (
	"bufio"
	"io"
	"net"
	"strings"
	"time"
)

const (
	// probeBytes is how many leading bytes the dispatcher inspects to tell an
	// HTTP health probe from an IPC pipe.
	probeBytes = 4
	// probePrefix starts every HTTP request, and no valid IPC frame can begin
	// with it: a length prefix of 0x47455420 is far above MaxFrameBytes.
	probePrefix = "GET "
	// probeTimeout bounds the health exchange so a half-written request cannot
	// hold a connection open.
	probeTimeout = 5 * time.Second
	// probeHeaderLines bounds how much request head the agent will read.
	probeHeaderLines = 100
)

// serveHealth answers the supervisor's health probe on the IPC listener. Only
// GET /healthz is meaningful; every other path is a 404 so a misdirected probe
// fails loudly instead of looking healthy.
func serveHealth(nc net.Conn, reader *bufio.Reader) {
	_ = nc.SetDeadline(time.Now().Add(probeTimeout))
	requestLine, err := reader.ReadString('\n')
	if err != nil {
		return
	}
	path := ""
	if fields := strings.Fields(requestLine); len(fields) >= 2 {
		path = fields[1]
		if index := strings.IndexByte(path, '?'); index >= 0 {
			path = path[:index]
		}
	}
	// Drain the request head so closing the socket does not discard the
	// response with a reset.
	for lines := 0; lines < probeHeaderLines; lines++ {
		header, err := reader.ReadString('\n')
		if err != nil {
			return
		}
		if header == "\r\n" || header == "\n" {
			break
		}
	}
	if path == "/healthz" {
		_, _ = io.WriteString(nc, "HTTP/1.1 200 OK\r\ncontent-length: 2\r\nconnection: close\r\n\r\nok")
		return
	}
	_, _ = io.WriteString(nc, "HTTP/1.1 404 Not Found\r\ncontent-length: 0\r\nconnection: close\r\n\r\n")
}
