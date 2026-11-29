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
//
// The IPC connection is no longer the only carrier: each link may also own a
// direct QUIC lane, and paths decides which carrier an envelope uses. The
// relayd socket stays open either way, because revocation and peer-close
// notification still arrive there.
type session struct {
	cfg   Config
	agent *Agent

	nc     net.Conn
	frames *frameReader

	auth   authFrame
	target relayTarget
	ws     *websocket.Conn

	out   *fabricwire.Queue
	in    *fabricwire.Queue
	paths *pathManager

	// bg tracks the per-link goroutines a direct path adds: the lane reader,
	// the outbound switch, the offer loop, and the accept race. They all end
	// once the session is cancelled, and serve waits for them.
	bg sync.WaitGroup

	done   chan struct{}
	once   sync.Once
	cancel context.CancelFunc

	// relayStatusMu guards the donor accounting reporter. The loop itself runs
	// on bg, and a new relay-config replaces it rather than adding a second one.
	relayStatusMu     sync.Mutex
	relayStatusCancel context.CancelFunc
}

// newSession prepares one connection. reader already holds any bytes the
// dispatcher peeked, so no frame is lost between health probing and IPC.
func newSession(cfg Config, parent *Agent, nc net.Conn, reader *bufio.Reader, cancel context.CancelFunc) *session {
	s := &session{
		cfg:    cfg,
		agent:  parent,
		nc:     nc,
		frames: &frameReader{r: reader},
		out:    fabricwire.NewQueue(cfg.MaxQueuedEnvelopes, cfg.MaxQueuedBytes, MaxFrameBytes, cfg.Metrics),
		in:     fabricwire.NewQueue(cfg.MaxQueuedEnvelopes, cfg.MaxQueuedBytes, MaxFrameBytes, cfg.Metrics),
		done:   make(chan struct{}),
		cancel: cancel,
	}
	s.paths = newPathManager(s)
	return s
}

// lanes returns the QUIC half of this agent's UDP runtime, for a pipe that
// wants to race a path. An error means "no lanes": direct paths are disabled,
// the socket is owned by the relay role, or the transport could not be set up.
// None of those is a link failure — the link stays on relayd.
func (s *session) lanes() (*laneRuntime, error) {
	runtime := s.agent.directRuntime()
	if runtime == nil {
		return nil, errors.New("agent: direct paths are disabled")
	}
	return runtime.lanesFor(s.auth.RelayURL)
}

// spawn runs one piece of per-link work on the session's background set, so
// serve waits for it and the pipe's cancellation ends it.
func (s *session) spawn(ctx context.Context, work func(context.Context)) {
	s.bg.Add(1)
	go func() {
		defer s.bg.Done()
		work(ctx)
	}()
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
	if s.cfg.KeepaliveInterval > 0 {
		s.bg.Add(1)
		go func() {
			defer s.bg.Done()
			s.paths.keepaliveLoop(ctx, s.cfg.KeepaliveInterval)
		}()
	}
	s.readIPC(ctx)
	s.close()
	cancel()
	wg.Wait()
	s.bg.Wait()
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

// readIPC is the only reader of the IPC socket. It dispatches on the first body
// byte — a v3 envelope or a path-control frame — and hands envelopes to their
// link, blocking while a carrier is saturated instead of dropping.
func (s *session) readIPC(ctx context.Context) {
	for {
		body, err := s.frames.read()
		if err != nil {
			s.fail("ipc_read_failed", err)
			return
		}
		switch body[0] {
		case pathFrameType:
			// A path message the agent cannot interpret is ignored; a framing
			// defect is fatal, like any other malformed frame.
			if err := s.handlePathFrame(ctx, body); err != nil {
				s.fail("invalid_path_frame", err)
				return
			}
		case fabricwire.ProtocolVersion:
			env, err := fabricwire.ParseEnvelope(body, MaxFrameBytes)
			if err != nil {
				s.fail("invalid_envelope", err)
				return
			}
			if !s.routeMatches(env) {
				s.fail("route_mismatch", fmt.Errorf("envelope %s/%s/%s does not belong to this pipe", env.FabricID, env.NodeID, env.LinkID))
				return
			}
			if err := s.paths.routeOutbound(ctx, env, body); err != nil {
				s.fail("ipc_route_failed", err)
				return
			}
		default:
			s.fail("invalid_frame_type", fmt.Errorf("IPC frame type %d is neither a v3 envelope nor path control", body[0]))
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
		// Only now is the envelope behind us: a link's switch barrier may not
		// be queued before every envelope ahead of it has left this socket.
		s.paths.relayWrote(item.Tag)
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
		if env.Kind == fabricwire.KindLinkSwitch {
			// A barrier is addressed to this agent, never to its Cradle Server.
			s.paths.peerBarrier(ctx, env)
			continue
		}
		if err := s.enqueueIn(ctx, data, env.Priority, env.StreamID); err != nil {
			s.fail("relay_enqueue_failed", err)
			return
		}
	}
}

// enqueueIn queues one envelope body for the IPC writer, length-prefixed on the
// way out. Both carriers call it, so a body is framed in exactly one place.
func (s *session) enqueueIn(ctx context.Context, body []byte, priority, streamID string) error {
	return s.in.EnqueueWait(ctx, s.done, fabricwire.NewItem(encodeFrame(body)), priority, streamID)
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
// close tears both sockets down exactly once. The IPC pipe carries no close
// frame, so ending the connection is the whole signal; the relayd socket is
// closed with a WebSocket close handshake so relayd reaps the link promptly.
//
// Order matters: the queues and the cancellation go first so every producer
// blocked on a carrier wakes up, and only then are the lanes closed. Closing a
// lane first would leave a goroutine holding a link lock while it waits for
// queue space that this same function is about to stop draining.
func (s *session) close() {
	s.once.Do(func() {
		_ = s.nc.Close()
		s.closeRelay()
		s.cancel()
		s.out.Close()
		s.in.Close()
		close(s.done)
		// Lanes die with the pipe: a path never outlives the link it carries.
		s.paths.close()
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
