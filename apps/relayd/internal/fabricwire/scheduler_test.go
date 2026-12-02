package fabricwire

import (
	"context"
	"testing"
)

func TestQueuePreservesSameStreamOrderAcrossPriorities(t *testing.T) {
	queue := NewQueue(16, 16*1024, 1024, nil)
	if err := queue.EnqueueLocked(NewItem([]byte("response data")), PriorityData, "stream-a"); err != nil {
		t.Fatalf("enqueue data: %v", err)
	}
	if err := queue.EnqueueLocked(NewItem([]byte("stream close")), PriorityControl, "stream-a"); err != nil {
		t.Fatalf("enqueue close: %v", err)
	}

	first, err := queue.Next(context.Background())
	if err != nil {
		t.Fatalf("first next: %v", err)
	}
	second, err := queue.Next(context.Background())
	if err != nil {
		t.Fatalf("second next: %v", err)
	}
	if string(first.Data) != "response data" || string(second.Data) != "stream close" {
		t.Fatalf("same-stream order = %q then %q", first.Data, second.Data)
	}
	queue.mu.Lock()
	defer queue.mu.Unlock()
	if queue.queuedDataBytes != 0 || queue.queuedDataCount != 0 {
		t.Fatalf("data budget not released: bytes=%d count=%d", queue.queuedDataBytes, queue.queuedDataCount)
	}
}

func TestQueueStillPrioritizesUnrelatedControl(t *testing.T) {
	queue := NewQueue(16, 16*1024, 1024, nil)
	if err := queue.EnqueueLocked(NewItem([]byte("stream-a data")), PriorityData, "stream-a"); err != nil {
		t.Fatalf("enqueue data: %v", err)
	}
	if err := queue.EnqueueLocked(NewItem([]byte("stream-b ack")), PriorityControl, "stream-b"); err != nil {
		t.Fatalf("enqueue control: %v", err)
	}

	first, err := queue.Next(context.Background())
	if err != nil {
		t.Fatalf("next: %v", err)
	}
	if string(first.Data) != "stream-b ack" {
		t.Fatalf("first item = %q, want unrelated control", first.Data)
	}
}

func TestQueueRejectsOversizedFrameAndKeepsControlReserve(t *testing.T) {
	queue := NewQueue(8, 4096, 1024, nil)
	// Fill the data budget with one maximum data item; the reserved control
	// budget must still accept a control frame.
	if err := queue.EnqueueLocked(NewItem(make([]byte, 3072)), PriorityData, "stream-a"); err != nil {
		t.Fatalf("enqueue data: %v", err)
	}
	if err := queue.EnqueueLocked(NewItem([]byte("ack")), PriorityControl, "stream-b"); err != nil {
		t.Fatalf("control must bypass a saturated data budget: %v", err)
	}
	if err := queue.EnqueueLocked(NewItem(make([]byte, 2048)), PriorityData, "stream-b"); err == nil {
		t.Fatal("expected the data budget to reject another bulk frame")
	}
}
