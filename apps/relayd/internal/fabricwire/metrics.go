package fabricwire

import "time"

// QueueMetrics is the observability surface of a Queue. relayd's relay
// metrics satisfy it today; the fabric-agent exposes the same counters so an
// operator can compare hop behaviour between the two.
type QueueMetrics interface {
	QueueEnqueued(priority string, size int64)
	QueueDequeued(priority string, size int64)
	QueueBackpressure(priority string)
	ObserveQueueWait(priority string, elapsed time.Duration)
}

type noopQueueMetrics struct{}

func (noopQueueMetrics) QueueEnqueued(string, int64)            {}
func (noopQueueMetrics) QueueDequeued(string, int64)            {}
func (noopQueueMetrics) QueueBackpressure(string)               {}
func (noopQueueMetrics) ObserveQueueWait(string, time.Duration) {}
