package config

import (
	"errors"
	"fmt"
	"net"
	"strconv"
	"time"
)

type Config struct {
	ListenAddr string
	PublicURL  string
	// STUNListen is the UDP address of the STUN binding responder. Empty
	// selects the ListenAddr host and port over UDP, so agents can derive the
	// public mapping address from relayUrl without extra configuration.
	STUNListen string
	// STUNDisabled turns the STUN responder off. STUN only saves agents a
	// round trip through a third-party discovery service, so a deployment that
	// does not want a second listening port can drop it.
	STUNDisabled       bool
	FabricDatabasePath string
	// RelayKeySeed is the unpadded Base64URL Ed25519 seed that signs relay
	// allocations. Empty generates a key for the process lifetime, which makes
	// every restart look like a new authority to donor agents.
	RelayKeySeed       string
	ReadTimeout        time.Duration
	WriteTimeout       time.Duration
	AssertionMaxSkew   time.Duration
	MaxFrameBytes      int64
	MaxQueuedEnvelopes int
	MaxQueuedBytes     int64
	MetricsEnabled     bool
	PprofEnabled       bool
}

func (c Config) Validate() error {
	if c.ListenAddr == "" {
		return errors.New("listen address is required")
	}
	if c.PublicURL == "" {
		return errors.New("public url is required")
	}
	if c.FabricDatabasePath == "" {
		return errors.New("fabric database path is required")
	}
	if c.ReadTimeout <= 0 {
		return fmt.Errorf("read timeout must be positive")
	}
	if c.WriteTimeout <= 0 {
		return fmt.Errorf("write timeout must be positive")
	}
	if c.AssertionMaxSkew <= 0 {
		return fmt.Errorf("assertion max skew must be positive")
	}
	if c.MaxFrameBytes <= 0 {
		return fmt.Errorf("max frame bytes must be positive")
	}
	if c.MaxQueuedEnvelopes <= 0 {
		return fmt.Errorf("max queued envelopes must be positive")
	}
	if c.MaxQueuedBytes <= 0 {
		return fmt.Errorf("max queued bytes must be positive")
	}
	if !c.STUNDisabled && c.STUNListen != "" {
		if err := validateUDPListen(c.STUNListen); err != nil {
			return err
		}
	}
	return nil
}

// validateUDPListen rejects a STUN address that cannot be bound. The port is
// the part clients derive from relayUrl, so a typo in it silently breaks
// discovery; the host stays unvalidated because a deployment may legitimately
// bind by name.
func validateUDPListen(address string) error {
	_, port, err := net.SplitHostPort(address)
	if err != nil {
		return fmt.Errorf("stun listen address %q: %w", address, err)
	}
	if _, err := strconv.ParseUint(port, 10, 16); err != nil {
		return fmt.Errorf("stun listen address %q: port must be a number from 0 to 65535", address)
	}
	return nil
}
