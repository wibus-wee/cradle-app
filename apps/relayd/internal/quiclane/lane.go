package quiclane

import (
	"context"
	"errors"
	"fmt"
	"net"
	"sync"

	"github.com/quic-go/quic-go"

	"github.com/cradle/relayd/internal/fabricwire"
)

// Bounds on one lane. Both queues are bounded and block instead of dropping:
// the Fabric session above a lane requires every envelope to arrive exactly
// once and in order, so a slow consumer has to slow its peer down rather than
// lose a frame.
const (
	// maxQueuedFrames is how many frames may wait to be written or consumed.
	maxQueuedFrames = 32
	// maxQueuedBytes bounds the same queues in bytes. It is four maximum frames
	// plus slack: the frame cap alone would let 32 full-size frames reserve
	// 32 MiB per lane per direction.
	maxQueuedBytes = 4 << 20
	// applicationErrorCode is the QUIC application error code this transport
	// reports when it tears a lane down. The contract does not define one, so it
	// stays an implementation detail; only the reason string is meant to be read
	// by an operator.
	applicationErrorCode quic.ApplicationErrorCode = 0x1
	// maxReasonBytes keeps a close reason inside the space QUIC allows for it.
	maxReasonBytes = 256
)

// ErrLaneClosed reports an operation on a lane that is already dead. It is
// distinct from a peer error so a caller can tell "we closed it" from "the path
// failed".
var ErrLaneClosed = errors.New("quiclane: lane closed")

// Lane is one direct QUIC connection carrying one Fabric link's envelopes over
// its single bidirectional stream.
//
// A Lane preserves submission order and nothing else: it has no sessions, no
// envelope routing, no retries, and no reconnection. Death is final — path
// death after a switch is link death under the Fabric contract, and
// re-establishment races all paths again from the negotiation layer.
//
// A lane's stream may not exist yet. QUIC does not announce an opened stream
// until the initiator writes to it, so the accepting side gets its lane at
// handshake completion and resolves the stream with the first frame. Send
// queues frames from the start and Receive waits for the first one; a stream
// that never arrives ends as a dead lane instead of a leak.
type Lane struct {
	conn    *quic.Conn
	peerKey string

	out *writeQueue
	in  chan []byte

	done     chan struct{}
	shutdown sync.Once
	mu       sync.Mutex
	failure  error
	stream   *quic.Stream
	writeBuf []byte

	// ctx is cancelled when the lane dies, which releases anything still waiting
	// on the connection for it.
	ctx    context.Context
	cancel context.CancelFunc
}

// newLane builds a lane without a stream. The constructors below decide how the
// stream is obtained and when the loops start.
func newLane(conn *quic.Conn, peerKey string) *Lane {
	ctx, cancel := context.WithCancel(context.Background())
	return &Lane{
		conn:    conn,
		peerKey: peerKey,
		out:     newWriteQueue(maxQueuedFrames, maxQueuedBytes),
		in:      make(chan []byte, maxQueuedFrames),
		done:    make(chan struct{}),
		ctx:     ctx,
		cancel:  cancel,
	}
}

// newInitiatingLane is the side that dialed: it opened the stream itself, so
// the lane is fully operational when it is returned.
func newInitiatingLane(conn *quic.Conn, stream *quic.Stream, peerKey string) *Lane {
	lane := newLane(conn, peerKey)
	lane.stream = stream
	lane.start()
	return lane
}

// newAcceptingLane is the side that was dialed. It returns immediately because
// the stream only becomes visible with the initiator's first frame; the loops
// start then, and a peer that never sends one kills its own lane after
// streamOpenTimeout.
func newAcceptingLane(conn *quic.Conn, peerKey string) *Lane {
	lane := newLane(conn, peerKey)
	go lane.resolveStream()
	return lane
}

// resolveStream waits for the initiator's stream and then starts the loops.
func (l *Lane) resolveStream() {
	ctx, cancel := context.WithTimeout(l.ctx, streamOpenTimeout)
	defer cancel()

	stream, err := l.conn.AcceptStream(ctx)
	if err != nil {
		l.fail(fmt.Errorf("quiclane: accepting lane stream: %w", err))
		return
	}
	// Written before the loops start, so they read it without a lock.
	l.stream = stream
	l.start()
}

// start launches the lane's two goroutines: one writer draining the outbound
// queue, one reader filling the inbound one. The stream must be set already;
// the goroutines read it without a lock.
func (l *Lane) start() {
	go l.writeLoop()
	go l.readLoop()
}

// PeerKey is the base64url Ed25519 key the peer's certificate carries, i.e. the
// key the handshake was pinned to. A caller compares it against the key the
// negotiation expected when it needs the lane's identity rather than just its
// liveness.
func (l *Lane) PeerKey() string { return l.peerKey }

// RemoteAddr is the peer's UDP address as the QUIC connection sees it. After a
// connection migration this is the newest address, which is why it is read from
// the connection instead of being cached at handshake time.
func (l *Lane) RemoteAddr() net.Addr { return l.conn.RemoteAddr() }

// Err reports why the lane died, or nil while it is usable. A dead lane never
// revives, so a caller polls this only for diagnostics.
func (l *Lane) Err() error {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.failure
}

// Send queues one frame for the peer and returns once it is queued, which is
// not the same as delivered. It blocks while the outbound queue is saturated:
// blocking the caller is how backpressure reaches the Fabric session's flow
// control, and dropping the frame instead would break the session's ordering
// guarantee.
func (l *Lane) Send(frame []byte) error {
	if len(frame) == 0 || len(frame) > fabricwire.MaxFrameBytes {
		return fmt.Errorf("quiclane: frame is %d bytes, want 1..%d", len(frame), fabricwire.MaxFrameBytes)
	}
	if err := l.Err(); err != nil {
		return err
	}
	return l.out.push(frame, l.done)
}

// Receive returns the next frame from the peer, waits for one, or reports why
// the lane died.
//
// A dead lane reports its death instead of draining what it had already
// received: the caller must treat path death as link death, so handing it more
// frames would only delay the teardown decision.
func (l *Lane) Receive(ctx context.Context) ([]byte, error) {
	if err := l.Err(); err != nil {
		return nil, err
	}
	select {
	case frame := <-l.in:
		return frame, nil
	case <-l.done:
		return nil, l.deathError()
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

// CloseWithError tears the lane down and tells the peer why. It is the clean
// way to end a path: the peer's Receive returns the same reason instead of
// waiting for an idle timeout. Passing nil reports a plain close.
func (l *Lane) CloseWithError(cause error) error {
	reason := ""
	failure := ErrLaneClosed
	if cause != nil {
		reason = truncateReason(cause.Error())
		failure = fmt.Errorf("quiclane: lane closed: %w", cause)
	}
	err := l.conn.CloseWithError(applicationErrorCode, reason)
	l.shutdownOnce(failure)
	return err
}

// writeLoop is the lane's only writer: it prefixes each queued frame with its
// length and writes it to the stream.
func (l *Lane) writeLoop() {
	for {
		frame, err := l.out.pop(l.done)
		if err != nil {
			return
		}
		l.writeBuf = fabricwire.AppendFrame(l.writeBuf[:0], frame)
		written, err := l.stream.Write(l.writeBuf)
		if err != nil {
			l.fail(fmt.Errorf("quiclane: writing frame: %w", err))
			return
		}
		if written != len(l.writeBuf) {
			l.fail(fmt.Errorf("quiclane: wrote %d of %d frame bytes", written, len(l.writeBuf)))
			return
		}
	}
}

// readLoop is the lane's only reader. It blocks on the stream when the inbound
// queue is full, so a slow consumer applies QUIC flow control to the peer
// instead of dropping frames here.
func (l *Lane) readLoop() {
	for {
		frame, err := fabricwire.ReadFrame(l.stream)
		if err != nil {
			l.fail(fmt.Errorf("quiclane: reading frame: %w", err))
			return
		}
		select {
		case l.in <- frame:
		case <-l.done:
			return
		}
	}
}

// fail records why the lane died and tears the connection down, so the peer
// sees a close instead of an idle ghost that only times out much later.
func (l *Lane) fail(cause error) {
	l.shutdownOnce(cause)
	_ = l.conn.CloseWithError(applicationErrorCode, truncateReason(cause.Error()))
}

// shutdownOnce publishes the death reason and releases both loops and every
// waiting caller. The first cause wins: later ones are consequences.
func (l *Lane) shutdownOnce(cause error) {
	l.shutdown.Do(func() {
		l.mu.Lock()
		if l.failure == nil {
			l.failure = cause
		}
		l.mu.Unlock()
		l.out.close()
		l.cancel()
		close(l.done)
	})
}

// deathError reports the stored cause, or ErrLaneClosed for a lane that was
// never given one.
func (l *Lane) deathError() error {
	if err := l.Err(); err != nil {
		return err
	}
	return ErrLaneClosed
}

// truncateReason bounds a close reason to what QUIC will carry.
func truncateReason(reason string) string {
	if len(reason) <= maxReasonBytes {
		return reason
	}
	return reason[:maxReasonBytes]
}

// writeQueue is the lane's outbound FIFO, bounded in frames and bytes. Ordering
// is the whole point: frames leave in the order the Fabric session produced
// them, which is why this is a FIFO rather than the priority scheduler relayd
// uses.
type writeQueue struct {
	mu     sync.Mutex
	frames [][]byte
	bytes  int

	maxFrames int
	maxBytes  int

	// notEmpty and space are edge signals with room for one notification each,
	// so waking a waiter can never block the signaller.
	notEmpty chan struct{}
	space    chan struct{}
	closed   bool
}

func newWriteQueue(maxFrames, maxBytes int) *writeQueue {
	return &writeQueue{
		maxFrames: maxFrames,
		maxBytes:  maxBytes,
		notEmpty:  make(chan struct{}, 1),
		space:     make(chan struct{}, 1),
	}
}

// push appends a frame, blocking while the queue is saturated. It returns
// ErrLaneClosed when the queue closes, which is how a Send racing the lane's
// death stops waiting.
func (q *writeQueue) push(frame []byte, done <-chan struct{}) error {
	for {
		q.mu.Lock()
		if q.closed {
			q.mu.Unlock()
			return ErrLaneClosed
		}
		// A single frame larger than maxBytes would never fit, so the size check
		// allows one frame to sit in an otherwise empty queue.
		if len(q.frames) < q.maxFrames && (len(q.frames) == 0 || q.bytes+len(frame) <= q.maxBytes) {
			q.frames = append(q.frames, frame)
			q.bytes += len(frame)
			q.mu.Unlock()
			signal(q.notEmpty)
			return nil
		}
		q.mu.Unlock()
		select {
		case <-q.space:
		case <-done:
			return ErrLaneClosed
		}
	}
}

// pop returns the oldest frame, blocking until one is queued or the queue
// closes.
func (q *writeQueue) pop(done <-chan struct{}) ([]byte, error) {
	for {
		q.mu.Lock()
		if len(q.frames) > 0 {
			frame := q.frames[0]
			q.frames[0] = nil
			q.frames = q.frames[1:]
			q.bytes -= len(frame)
			q.mu.Unlock()
			signal(q.space)
			return frame, nil
		}
		if q.closed {
			q.mu.Unlock()
			return nil, ErrLaneClosed
		}
		q.mu.Unlock()
		select {
		case <-q.notEmpty:
		case <-done:
			return nil, ErrLaneClosed
		}
	}
}

// close releases every waiter and drops what is left. Queued frames are
// discarded on purpose: the lane is dead, and a dead path never replays.
func (q *writeQueue) close() {
	q.mu.Lock()
	q.closed = true
	q.frames = nil
	q.bytes = 0
	q.mu.Unlock()
	signal(q.notEmpty)
	signal(q.space)
}

// signal notifies a waiter if it is not already notified.
func signal(notify chan struct{}) {
	select {
	case notify <- struct{}{}:
	default:
	}
}
