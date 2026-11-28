package relayalloc

import (
	"errors"
	"sync"
	"time"
)

// ErrCapacityExhausted rejects an allocation beyond the donor's maxAllocations.
var ErrCapacityExhausted = errors.New("relayalloc: relay capacity exhausted")

// Allocations tracks the grants this process has minted. The record is
// memory-only: a restart forgets live allocations, which fails their paths
// closed instead of stranding donor capacity that has already ended.
type Allocations struct {
	mu   sync.Mutex
	now  func() time.Time
	live map[string]Grant
}

func NewAllocations(now func() time.Time) *Allocations {
	if now == nil {
		now = time.Now
	}
	return &Allocations{now: now, live: map[string]Grant{}}
}

// Reserve records one grant against its donor, expiring grants whose deadline
// has passed first, so a finished allocation frees its slot immediately.
func (a *Allocations) Reserve(grant Grant, maxAllocations int) error {
	now := a.now()
	a.mu.Lock()
	defer a.mu.Unlock()
	inFlight := 0
	for id, live := range a.live {
		if !now.Before(time.Unix(live.ExpiresAt, 0)) {
			delete(a.live, id)
			continue
		}
		if live.RelayNodeID == grant.RelayNodeID {
			inFlight++
		}
	}
	if inFlight >= maxAllocations {
		return ErrCapacityExhausted
	}
	a.live[grant.AllocationID] = grant
	return nil
}
