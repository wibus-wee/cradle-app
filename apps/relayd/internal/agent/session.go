package agent

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"sync"
	"time"

	"github.com/coder/websocket"

	"github.com/cradle/relayd/internal/fabricwire"
)

// Authentication failures. Every one of them closes the connection without a
// reply, so the Cradle Server falls back to relayd WebSockets.
var (
	errTokenMismatch = errors.New("agent: token mismatch")
	errBadAuthFrame  = errors.New("agent: unusable authentication frame")
)

// session is one IPC pipe and the relayd socket it owns. It carries two
// bounded envelope queues — one per direction — and no reconnection state.
type session struct {
	cfg Config

	nc     net.Conn
	frames *frameReader

	auth   authFrame
	target relayTarget
	ws     *websocket.Conn

	out *fabricwire.Queue
	in  *fabricwire.Queue

	done   chan struct{}
	once   sync.Once
	cancel context.CancelFunc
}

// newSession prepares one connection. reader already holds any bytes the
// dispatcher peeked, so no frame is lost between health probing and IPC.
func newSession(cfg Config, nc net.Conn, reader *bufio.Reader, cancel context.CancelFunc) *session {
	return &session{
		cfg:    cfg,
		nc:     nc,
		frames: &frameReader{r: reader},
		out:    fabricwire.NewQueue(cfg.MaxQueuedEnvelopes, cfg.MaxQueuedBytes, MaxFrameBytes, cfg.Metrics),
		in:     fabricwire.NewQueue(cfg.MaxQueuedEnvelopes, cfg.MaxQueuedBytes, MaxFrameBytes, cfg.Metrics),
		done:   make(chan struct{}),
		cancel: cancel,
	}
}

// serve runs the pipe from authentication to teardown: one JSON frame in,
// then one read loop and one write loop per socket. Each socket therefore has
// exactly one reader and one writer goroutine.
func (s *session) serve(ctx context.Context) error {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	if err := s.authenticate(ctx); err != nil {
		return err
	}
	var wg sync.WaitGroup
	wg.Add(3)
	for _, loop := range []func(context.Context){s.writeRelay, s.readRelay, s.writeIPC} {
		go func() {
			defer wg.Done()
			loop(ctx)
		}()
	}
	s.readIPC(ctx)
	s.close()
	cancel()
	wg.Wait()
	return nil
}

// authenticate reads the pipe's single JSON frame and dials the relayd socket
// it names. Every rejection closes the connection silently, and a relay that
// cannot be reached closes it too: both are "agent unavailable" to the server,
// which then falls back to WebSockets.
func (s *session) authenticate(ctx context.Context) error {
	body, err := s.frames.read()
	if err != nil {
		return err
	}
	var auth authFrame
	if err := json.Unmarshal(body, &auth); err != nil {
		return fmt.Errorf("%w: malformed JSON", errBadAuthFrame)
	}
	// The token is checked first: an unauthenticated peer learns only that the
	// connection closed.
	if !s.cfg.tokenMatches(auth.Token) {
		return errTokenMismatch
	}
	if auth.Version != protocolVersion {
		return fmt.Errorf("%w: version %d", errBadAuthFrame, auth.Version)
	}
	if auth.RelayURL == "" || auth.FabricID == "" || auth.NodeID == "" {
		return fmt.Errorf("%w: missing relayUrl, fabricId, or nodeId", errBadAuthFrame)
	}
	switch auth.Role {
	case roleNode:
	case roleController:
		if auth.LinkID == "" {
			return fmt.Errorf("%w: controller pipe without linkId", errBadAuthFrame)
		}
	default:
		return fmt.Errorf("%w: role %q", errBadAuthFrame, auth.Role)
	}
	target, err := relayTargetFor(auth.RelayURL, auth.Headers, auth.LinkID)
	if err != nil {
		return fmt.Errorf("%w: %v", errBadAuthFrame, err)
	}
	s.auth, s.target = auth, target
	if err := s.dial(ctx); err != nil {
		return fmt.Errorf("agent: relay unreachable: %w", err)
	}
	opened := []any{"role", auth.Role, "url", target.url, "fabricId", auth.FabricID, "nodeId", auth.NodeID}
	if auth.controller() {
		opened = append(opened, "linkId", auth.LinkID)
	}
	s.cfg.Logger.Info("fabric agent opened relay socket", opened...)
	return nil
}

// readIPC is the only reader of the IPC socket. It forwards envelopes into the
// relay queue, blocking while that queue is saturated instead of dropping.
func (s *session) readIPC(ctx context.Context) {
	for {
		body, err := s.frames.read()
		if err != nil {
			s.fail("ipc_read_failed", err)
			return
		}
		env, err := fabricwire.ParseEnvelope(body, MaxFrameBytes)
		if err != nil {
			s.fail("invalid_envelope", err)
			return
		}
		if !s.routeMatches(env) {
			s.fail("route_mismatch", fmt.Errorf("envelope %s/%s/%s does not belong to this pipe", env.FabricID, env.NodeID, env.LinkID))
			return
		}
		if err := s.out.EnqueueWait(ctx, s.done, fabricwire.NewItem(body), env.Priority, env.StreamID); err != nil {
			s.fail("ipc_enqueue_failed", err)
			return
		}
	}
}

// writeRelay is the only writer of the relay socket.
func (s *session) writeRelay(ctx context.Context) {
	for {
		item, err := s.out.Next(ctx)
		if err != nil {
			return
		}
		writeCtx, cancel := context.WithTimeout(ctx, s.cfg.WriteTimeout)
		err = s.ws.Write(writeCtx, websocket.MessageBinary, item.Data)
		cancel()
		if err != nil {
			s.fail("relay_write_failed", err)
			return
		}
	}
}

// readRelay is the only reader of the relay socket. It queues envelopes for
// the IPC writer, blocking while that queue is saturated.
func (s *session) readRelay(ctx context.Context) {
	for {
		messageType, data, err := s.ws.Read(ctx)
		if err != nil {
			s.fail("relay_read_failed", err)
			return
		}
		if messageType != websocket.MessageBinary {
			s.fail("relay_protocol_error", fmt.Errorf("relay sent a non-binary message"))
			return
		}
		env, err := fabricwire.ParseEnvelope(data, MaxFrameBytes)
		if err != nil {
			s.fail("invalid_envelope", err)
			return
		}
		if !s.routeMatches(env) {
			s.fail("route_mismatch", fmt.Errorf("envelope %s/%s/%s does not belong to this pipe", env.FabricID, env.NodeID, env.LinkID))
			return
		}
		if err := s.in.EnqueueWait(ctx, s.done, fabricwire.NewItem(encodeFrame(data)), env.Priority, env.StreamID); err != nil {
			s.fail("relay_enqueue_failed", err)
			return
		}
	}
}

// writeIPC is the only writer of the IPC socket.
func (s *session) writeIPC(ctx context.Context) {
	for {
		item, err := s.in.Next(ctx)
		if err != nil {
			return
		}
		if err := s.writeFrame(item.Data); err != nil {
			s.fail("ipc_write_failed", err)
			return
		}
	}
}

// writeFrame writes one complete length-prefixed frame within WriteTimeout.
func (s *session) writeFrame(frame []byte) error {
	if err := s.nc.SetWriteDeadline(time.Now().Add(s.cfg.WriteTimeout)); err != nil {
		return err
	}
	_, err := s.nc.Write(frame)
	return err
}

// routeMatches reports whether an envelope belongs to this pipe's
// authenticated route: a Node pipe carries only the authenticated Fabric and
// Node, and a Controller pipe carries only the authenticated link.
func (s *session) routeMatches(env fabricwire.Envelope) bool {
	if s.auth.controller() {
		return env.LinkID == s.auth.LinkID
	}
	return env.FabricID == s.auth.FabricID && env.NodeID == s.auth.NodeID
}

// fail records why the pipe ended and tears it down.
func (s *session) fail(reason string, err error) {
	attrs := []any{"role", s.auth.Role, "reason", reason}
	if err != nil {
		attrs = append(attrs, "error", err)
	}
	s.cfg.Logger.Debug("fabric agent pipe closing", attrs...)
	s.close()
}

// close tears both sockets down exactly once. The IPC pipe carries no close
// frame, so ending the connection is the whole signal; the relayd socket is
// closed with a WebSocket close handshake so relayd reaps the link promptly.
func (s *session) close() {
	s.once.Do(func() {
		_ = s.nc.Close()
		s.closeRelay()
		s.cancel()
		s.out.Close()
		s.in.Close()
		close(s.done)
	})
}

// closeRelay performs the WebSocket close handshake within closeHandshakeWindow
// and then lets the caller's cancel close the socket underneath it, so a relay
// that never answers cannot hold the session.
func (s *session) closeRelay() {
	ws := s.ws
	if ws == nil {
		return
	}
	closed := make(chan struct{})
	go func() {
		defer close(closed)
		_ = ws.Close(websocket.StatusNormalClosure, "fabric agent pipe closed")
	}()
	select {
	case <-closed:
	case <-time.After(closeHandshakeWindow):
	}
}
