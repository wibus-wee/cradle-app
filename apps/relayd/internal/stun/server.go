package stun

import (
	"context"
	"errors"
	"fmt"
	"net"
	"sync"
)

// Server answers binding requests on one UDP socket. It holds no state and
// keeps no transaction table, so it is safe to run behind any number of
// clients at once.
type Server struct {
	conn *net.UDPConn

	// mu guards serving, which tells Shutdown whether the read loop exists and
	// therefore whether loopDone will ever close.
	mu      sync.Mutex
	serving bool
	// loopDone closes when Serve returns.
	loopDone chan struct{}

	closeOnce sync.Once
}

// Listen binds addr over UDP. An empty port selects one: relayd derives the
// public UDP address from its HTTP listen address, but tests and port-forwarded
// deployments bind explicitly.
func Listen(addr string) (*Server, error) {
	udpAddr, err := net.ResolveUDPAddr("udp", addr)
	if err != nil {
		return nil, fmt.Errorf("stun: resolving %q: %w", addr, err)
	}
	conn, err := net.ListenUDP("udp", udpAddr)
	if err != nil {
		return nil, fmt.Errorf("stun: listening on %q: %w", addr, err)
	}
	return &Server{conn: conn, loopDone: make(chan struct{})}, nil
}

// Addr reports the address the socket is bound to, including the port the
// kernel chose for a zero port.
func (s *Server) Addr() net.Addr {
	return s.conn.LocalAddr()
}

// Serve reads requests until ctx is cancelled or the socket is closed, and
// returns nil for both, matching a graceful stop.
//
// There is one read loop and no goroutine per packet: a stateless responder
// answers in microseconds from a fixed buffer, so per-client scheduling would
// only add allocation and latency. Both the request and the response buffer are
// reused across iterations, which is why Serve must not be called twice
// concurrently.
func (s *Server) Serve(ctx context.Context) error {
	s.mu.Lock()
	if s.serving {
		s.mu.Unlock()
		return errors.New("stun: server already serving")
	}
	s.serving = true
	s.mu.Unlock()
	defer func() {
		s.mu.Lock()
		s.serving = false
		s.mu.Unlock()
		close(s.loopDone)
	}()

	// Cancelling ctx closes the socket, which is the only way to unblock a
	// pending read without a per-packet deadline.
	stopWatcher := make(chan struct{})
	defer close(stopWatcher)
	go func() {
		select {
		case <-ctx.Done():
			_ = s.conn.Close()
		case <-stopWatcher:
		}
	}()

	var packet [maxPacketBytes]byte
	var response [responseBytes]byte
	for {
		n, from, err := s.conn.ReadFromUDPAddrPort(packet[:])
		if err != nil {
			if errors.Is(err, net.ErrClosed) || ctx.Err() != nil {
				return nil
			}
			return fmt.Errorf("stun: reading: %w", err)
		}
		transactionID, ok := bindingRequest(packet[:n])
		if !ok {
			continue
		}
		// A failed reply is dropped like an unreadable request: the client
		// retries on its own schedule and relayd must not tear down over one
		// unreachable peer.
		if _, err := s.conn.WriteToUDPAddrPort(appendBindingSuccess(response[:0], transactionID, from), from); err != nil {
			if errors.Is(err, net.ErrClosed) || ctx.Err() != nil {
				return nil
			}
		}
	}
}

// Shutdown closes the socket and waits for the read loop to exit, bounded by
// ctx. It is idempotent and safe before Serve.
func (s *Server) Shutdown(ctx context.Context) error {
	s.closeOnce.Do(func() { _ = s.conn.Close() })
	s.mu.Lock()
	serving := s.serving
	s.mu.Unlock()
	if !serving {
		return nil
	}
	select {
	case <-s.loopDone:
		return nil
	case <-ctx.Done():
		return fmt.Errorf("stun: shutting down: %w", ctx.Err())
	}
}
