package fabricwire

import (
	"context"
	"errors"
	"net"
	"sync"
	"time"
)

var (
	ErrPeerNotConnected = errors.New("relay: peer not connected")
	ErrSlowConsumer     = errors.New("relay: slow consumer")
)

// Item is one encoded envelope waiting for its outbound socket.
type Item struct {
	Data []byte
	Size int64
	// Tag is opaque to the queue. A hop that has to know what it has already
	// written can label an item; the fabric agent labels an envelope with its
	// link so it can tell when that link's relay path has gone quiet, which is
	// what lets the direct-path barrier be ordered behind everything before it.
	Tag string

	usesDataBudget bool
	priority       string
}

// NewItem wraps an encoded envelope for the queue.
func NewItem(data []byte) Item {
	return Item{Data: data, Size: int64(len(data))}
}

// Queue reserves capacity for control traffic and serves bulk data
// round-robin by stream. Every hop in the fabric learns only the coarse
// priority and stream id from the outer envelope; the payload stays opaque.
type Queue struct {
	mu              sync.Mutex
	control         []Item
	dataByStream    map[string][]Item
	streamOrder     []string
	nextStream      int
	queuedBytes     int64
	queuedCount     int
	queuedDataBytes int64
	queuedDataCount int
	maxBytes        int64
	maxCount        int
	maxDataBytes    int64
	maxDataCount    int
	signal          chan struct{}
	space           chan struct{}
	metrics         QueueMetrics
}

// NewQueue builds a queue with relayd's fairness and backpressure invariants.
func NewQueue(maxCount int, maxBytes, maxFrameBytes int64, metrics QueueMetrics) *Queue {
	controlReserveCount := max(1, maxCount/8)
	controlReserveCount = min(controlReserveCount, maxCount)
	controlReserveBytes := max(maxBytes/8, maxFrameBytes)
	controlReserveBytes = min(controlReserveBytes, maxBytes)
	if metrics == nil {
		metrics = noopQueueMetrics{}
	}
	return &Queue{
		dataByStream: map[string][]Item{},
		maxCount:     maxCount,
		maxBytes:     maxBytes,
		maxDataCount: maxCount - controlReserveCount,
		maxDataBytes: maxBytes - controlReserveBytes,
		signal:       make(chan struct{}, 1),
		space:        make(chan struct{}, 1),
		metrics:      metrics,
	}
}

// EnqueueWait blocks while the queue is saturated instead of failing the
// connection, and releases when the queue drains, ctx is cancelled, or done
// closes.
func (q *Queue) EnqueueWait(ctx context.Context, done <-chan struct{}, item Item, priority, streamID string) error {
	waitStartedAt := time.Time{}
	for {
		q.mu.Lock()
		err := q.EnqueueLocked(item, priority, streamID)
		q.mu.Unlock()
		if !errors.Is(err, ErrSlowConsumer) {
			if err == nil && !waitStartedAt.IsZero() {
				q.metrics.ObserveQueueWait(normalizePriority(priority), time.Since(waitStartedAt))
			}
			return err
		}
		if waitStartedAt.IsZero() {
			waitStartedAt = time.Now()
		}
		q.metrics.QueueBackpressure(normalizePriority(priority))
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-done:
			return net.ErrClosed
		case <-q.space:
		}
	}
}

// EnqueueLocked appends without blocking and reports ErrSlowConsumer when
// either the connection or the data budget is full.
func (q *Queue) EnqueueLocked(item Item, priority, streamID string) error {
	item.priority = normalizePriority(priority)
	if q.queuedBytes+item.Size > q.maxBytes || q.queuedCount >= q.maxCount {
		return ErrSlowConsumer
	}
	// A control frame for a stream must not overtake data already queued for
	// that stream. Older Fabric clients classify stream_close as control, so
	// preserving arrival order here is required for HTTP response integrity.
	// It still consumes the reserved control budget while waiting in the
	// stream lane.
	_, streamHasQueuedData := q.dataByStream[streamID]
	if priority == PriorityControl && (!streamHasQueuedData || streamID == "") {
		q.control = append(q.control, item)
	} else {
		// Data must leave space for at least one maximum-sized control frame.
		// Without this separate budget, a bulk sender can fill the shared queue
		// and force an ACK, close, or peer notification to be rejected.
		if priority != PriorityControl {
			if q.queuedDataBytes+item.Size > q.maxDataBytes || q.queuedDataCount >= q.maxDataCount {
				return ErrSlowConsumer
			}
			item.usesDataBudget = true
		}
		if streamID == "" {
			streamID = "_unclassified"
		}
		if _, exists := q.dataByStream[streamID]; !exists {
			q.streamOrder = append(q.streamOrder, streamID)
		}
		q.dataByStream[streamID] = append(q.dataByStream[streamID], item)
		if item.usesDataBudget {
			q.queuedDataBytes += item.Size
			q.queuedDataCount++
		}
	}
	q.queuedBytes += item.Size
	q.queuedCount++
	q.metrics.QueueEnqueued(item.priority, item.Size)
	select {
	case q.signal <- struct{}{}:
	default:
	}
	return nil
}

// Close drops every queued item and accounts for it.
func (q *Queue) Close() {
	q.mu.Lock()
	queued := append([]Item{}, q.control...)
	for _, items := range q.dataByStream {
		queued = append(queued, items...)
	}
	q.control = nil
	q.dataByStream = map[string][]Item{}
	q.streamOrder = nil
	q.queuedBytes = 0
	q.queuedCount = 0
	q.queuedDataBytes = 0
	q.queuedDataCount = 0
	q.mu.Unlock()

	for _, item := range queued {
		q.metrics.QueueDequeued(item.priority, item.Size)
	}
}

// Next returns the next envelope to write, blocking until one exists or ctx
// is cancelled.
func (q *Queue) Next(ctx context.Context) (Item, error) {
	for {
		q.mu.Lock()
		if len(q.control) > 0 {
			item := q.control[0]
			q.control[0] = Item{}
			q.control = q.control[1:]
			q.queuedBytes -= item.Size
			q.queuedCount--
			q.metrics.QueueDequeued(item.priority, item.Size)
			q.mu.Unlock()
			q.signalSpace()
			return item, nil
		}
		for checked := 0; checked < len(q.streamOrder); checked++ {
			index := q.nextStream % len(q.streamOrder)
			streamID := q.streamOrder[index]
			items := q.dataByStream[streamID]
			if len(items) == 0 {
				continue
			}
			item := items[0]
			items[0] = Item{}
			if len(items) == 1 {
				delete(q.dataByStream, streamID)
				q.streamOrder = append(q.streamOrder[:index], q.streamOrder[index+1:]...)
				if len(q.streamOrder) == 0 {
					q.nextStream = 0
				} else {
					q.nextStream = index % len(q.streamOrder)
				}
			} else {
				q.dataByStream[streamID] = items[1:]
				q.nextStream = (index + 1) % len(q.streamOrder)
			}
			q.queuedBytes -= item.Size
			q.queuedCount--
			q.metrics.QueueDequeued(item.priority, item.Size)
			if item.usesDataBudget {
				q.queuedDataBytes -= item.Size
				q.queuedDataCount--
			}
			q.mu.Unlock()
			q.signalSpace()
			return item, nil
		}
		q.mu.Unlock()
		select {
		case <-ctx.Done():
			return Item{}, ctx.Err()
		case <-q.signal:
		}
	}
}

// Pending reports the current queue occupancy for diagnostics.
func (q *Queue) Pending() (count int, bytes int64) {
	q.mu.Lock()
	defer q.mu.Unlock()
	return q.queuedCount, q.queuedBytes
}

// signalSpace wakes one blocked producer after a dequeue.
func (q *Queue) signalSpace() {
	select {
	case q.space <- struct{}{}:
	default:
	}
}

func normalizePriority(priority string) string {
	if priority == PriorityControl {
		return PriorityControl
	}
	return PriorityData
}
