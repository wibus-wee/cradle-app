package quiclane

import (
	"context"
	"errors"
	"fmt"
	"sync"

	"github.com/quic-go/quic-go"
)

// waiter is one Accept call: the key it is waiting for and the slot a lane is
// delivered through.
type waiter struct {
	lanes chan *Lane
	// abandoned is set when the Accept call returns without a lane. Delivery
	// happens under the listener lock, so a lane can never be handed over after
	// the waiter stopped looking.
	abandoned bool
}

// Listener accepts inbound lanes for one agent.
//
// One endpoint serves every link this agent takes part in, so inbound
// connections are dispatched by the peer key rather than by arrival order: a
// Node multiplexes many links over one socket, and handing a lane to the wrong
// link would mix sessions that must never see each other. A connection whose
// key no Accept call is waiting for is closed on arrival.
type Listener struct {
	quic *quic.Listener

	mu      sync.Mutex
	waiters map[string]*waiter
	closed  bool
	cause   error

	done      chan struct{}
	closeOnce sync.Once
	wg        sync.WaitGroup

	// baseCtx releases prepares that are still waiting for a stream when the
	// listener shuts down, so Close cannot be held up by an uncooperative peer.
	baseCtx context.Context
	cancel  context.CancelFunc
}

// newListener starts the single goroutine that owns accepting connections.
func newListener(ql *quic.Listener) *Listener {
	baseCtx, cancel := context.WithCancel(context.Background())
	listener := &Listener{
		quic:    ql,
		waiters: map[string]*waiter{},
		done:    make(chan struct{}),
		baseCtx: baseCtx,
		cancel:  cancel,
	}
	listener.wg.Add(1)
	go func() {
		defer listener.wg.Done()
		listener.dispatch()
	}()
	return listener
}

// Accept waits for the inbound lane whose certificate carries peerKey. The lane
// may still be waiting for the initiator's first frame: QUIC only announces an
// opened stream once data is written, so the stream is resolved inside the lane.
//
// The caller is expected to be waiting before the peer starts punching: the key
// comes from the path message that also starts the punch, and a connection that
// arrives while nobody waits for its key is rejected rather than queued, so no
// unauthenticated peer can occupy memory here.
func (l *Listener) Accept(ctx context.Context, peerKey string) (*Lane, error) {
	if _, err := parsePeerKey(peerKey); err != nil {
		return nil, err
	}
	pending, err := l.register(peerKey)
	if err != nil {
		return nil, err
	}
	defer l.abandon(peerKey, pending)

	select {
	case lane := <-pending.lanes:
		return lane, nil
	case <-l.done:
		if lane := l.retract(pending); lane != nil {
			return lane, nil
		}
		return nil, l.closeCause()
	case <-ctx.Done():
		if lane := l.retract(pending); lane != nil {
			_ = lane.CloseWithError(ctx.Err())
		}
		return nil, ctx.Err()
	}
}

// Close stops accepting. Lanes that were already accepted keep working: the
// contract makes path death an explicit event, so closing the listener must not
// silently kill live links.
func (l *Listener) Close() error {
	err := l.quic.Close()
	<-l.done
	l.wg.Wait()
	return err
}

// dispatch accepts connections until the listener closes. Each connection is
// prepared in its own goroutine so a peer that handshakes and then stalls
// cannot hold up the next one.
func (l *Listener) dispatch() {
	for {
		conn, err := l.quic.Accept(context.Background())
		if err != nil {
			l.shutdown(err)
			return
		}
		l.wg.Add(1)
		go func() {
			defer l.wg.Done()
			l.prepare(conn)
		}()
	}
}

// prepare pins a connection to the key waiting for it and turns it into a
// lane. The stream is not awaited here: QUIC only announces an opened stream
// once the initiator writes to it, so the lane resolves the stream itself and
// Accept can return before the first frame.
func (l *Listener) prepare(conn *quic.Conn) {
	peerKey, err := peerKeyOf(conn)
	if err != nil {
		_ = conn.CloseWithError(applicationErrorCode, truncateReason(err.Error()))
		return
	}
	if !l.wanted(peerKey) {
		_ = conn.CloseWithError(applicationErrorCode, "no negotiation is waiting for this peer")
		return
	}
	lane := newAcceptingLane(conn, peerKey)
	if !l.deliver(peerKey, lane) {
		// Nobody is waiting for this key: the lane is aborted, never queued.
		_ = lane.CloseWithError(errors.New("no negotiation is waiting for this peer"))
	}
}

// deliver hands a lane to the waiter registered for peerKey, reporting false
// when no Accept call is waiting. The handover happens under the lock so it
// cannot race an Accept that is giving up.
func (l *Listener) deliver(peerKey string, lane *Lane) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	pending := l.waiters[peerKey]
	if pending == nil || pending.abandoned || l.closed {
		return false
	}
	select {
	case pending.lanes <- lane:
		return true
	default:
		// A second connection for the same key cannot be delivered: one lane per
		// link, and the waiter already has its lane.
		return false
	}
}

// wanted reports whether an Accept call is waiting for peerKey. It is checked
// before a lane is built so an unexpected peer is refused at once instead of
// occupying resources until its stream timeout.
func (l *Listener) wanted(peerKey string) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	pending := l.waiters[peerKey]
	return pending != nil && !pending.abandoned
}

// register reserves the slot for one Accept call. Two concurrent accepts for
// the same key would race for one lane, so the second is refused instead of
// silently competing.
func (l *Listener) register(peerKey string) (*waiter, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.closed {
		return nil, l.closeCauseLocked()
	}
	if _, taken := l.waiters[peerKey]; taken {
		return nil, fmt.Errorf("quiclane: another Accept call is already waiting for peer %s", peerKey)
	}
	pending := &waiter{lanes: make(chan *Lane, 1)}
	l.waiters[peerKey] = pending
	return pending, nil
}

// abandon gives up the reservation and drops a lane that arrived too late.
func (l *Listener) abandon(peerKey string, pending *waiter) {
	l.mu.Lock()
	pending.abandoned = true
	if l.waiters[peerKey] == pending {
		delete(l.waiters, peerKey)
	}
	l.mu.Unlock()
}

// retract takes a lane that was delivered between the caller's select and its
// abandonment, so the lane is closed by its new owner instead of leaking.
func (l *Listener) retract(pending *waiter) *Lane {
	select {
	case lane := <-pending.lanes:
		return lane
	default:
		return nil
	}
}

// shutdown ends every Accept call. The first cause wins.
func (l *Listener) shutdown(cause error) {
	l.closeOnce.Do(func() {
		l.mu.Lock()
		l.closed = true
		l.cause = cause
		l.mu.Unlock()
		l.cancel()
		close(l.done)
	})
}

// closeCause reports why the listener stopped accepting.
func (l *Listener) closeCause() error {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.closeCauseLocked()
}

func (l *Listener) closeCauseLocked() error {
	if l.cause != nil {
		return fmt.Errorf("quiclane: listener closed: %w", l.cause)
	}
	return ErrLaneClosed
}

// peerKeyOf is the base64url key an accepted connection presented. The
// handshake requested a client certificate (serverTLSConfig) and refused one
// without it, so the leaf is always present here.
func peerKeyOf(conn *quic.Conn) (string, error) {
	certificates := conn.ConnectionState().TLS.PeerCertificates
	if len(certificates) == 0 {
		return "", errors.New("quiclane: peer presented no certificate")
	}
	key, err := certificateKey(certificates[0].Raw)
	if err != nil {
		return "", err
	}
	return encodeKey(key), nil
}
