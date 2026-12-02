package relayalloc

import (
	"errors"
	"fmt"
	"net"
	"strconv"
)

// MaxAllocationsLimit bounds how many concurrent allocations one donor may
// promise. A donor agent enforces the same number against its own resources.
const MaxAllocationsLimit = 64

// ErrInvalidCapacity rejects a donor configuration relayd will not distribute.
var ErrInvalidCapacity = errors.New("relayalloc: invalid relay capacity")

// Capacity is the donor-owned volunteering configuration. The donor decides
// what it is willing to spend; relayd only stores and distributes it.
type Capacity struct {
	Enabled           bool     `json:"enabled"`
	Endpoints         []string `json:"endpoints"`
	ByteCap           int64    `json:"byteCap"`
	DurationSeconds   int      `json:"durationSeconds"`
	MaxBytesPerSecond int64    `json:"maxBytesPerSecond"`
	MaxAllocations    int      `json:"maxAllocations"`
}

// Validate rejects a configuration that cannot be honored or verified. Caps and
// the allocation bound are always required, because a donor that disables and
// re-enables volunteering keeps the limits it already chose.
func (c Capacity) Validate() error {
	if c.ByteCap <= 0 {
		return fmt.Errorf("%w: byteCap must be positive", ErrInvalidCapacity)
	}
	if c.DurationSeconds <= 0 {
		return fmt.Errorf("%w: durationSeconds must be positive", ErrInvalidCapacity)
	}
	if c.MaxBytesPerSecond <= 0 {
		return fmt.Errorf("%w: maxBytesPerSecond must be positive", ErrInvalidCapacity)
	}
	if c.MaxAllocations < 1 || c.MaxAllocations > MaxAllocationsLimit {
		return fmt.Errorf("%w: maxAllocations must be 1..%d", ErrInvalidCapacity, MaxAllocationsLimit)
	}
	if c.Enabled && len(c.Endpoints) == 0 {
		return fmt.Errorf("%w: at least one endpoint is required", ErrInvalidCapacity)
	}
	for _, endpoint := range c.Endpoints {
		if err := validateEndpoint(endpoint); err != nil {
			return err
		}
	}
	return nil
}

func validateEndpoint(endpoint string) error {
	host, port, err := net.SplitHostPort(endpoint)
	if err != nil || host == "" {
		return fmt.Errorf("%w: endpoint %q must be host:port", ErrInvalidCapacity, endpoint)
	}
	value, err := strconv.Atoi(port)
	if err != nil || value < 1 || value > 65535 {
		return fmt.Errorf("%w: endpoint %q port must be 1..65535", ErrInvalidCapacity, endpoint)
	}
	return nil
}
