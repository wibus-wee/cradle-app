package relayrole

import (
	"bytes"
	"crypto/ed25519"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/cradle/relayd/internal/membership"
	"github.com/cradle/relayd/internal/relayalloc"
)

// signatureBytes is the Ed25519 signature appended to the canonical JSON
// inside the base64url grant value.
const signatureBytes = ed25519.SignatureSize

var (
	// ErrMalformedGrant reports a grant that does not decode, does not carry the
	// documented fields in canonical form, or carries impossible values.
	ErrMalformedGrant = errors.New("relayrole: malformed grant")
	// ErrGrantSignature reports a grant whose signature does not verify under
	// the configured relayd key.
	ErrGrantSignature = errors.New("relayrole: grant signature does not verify")
	// ErrGrantRelay reports a grant minted for a different relay node. A donor
	// that accepted it would spend its own bandwidth on someone else's
	// allocation.
	ErrGrantRelay = errors.New("relayrole: grant names another relay node")
	// ErrGrantExpired reports a grant whose window has closed.
	ErrGrantExpired = errors.New("relayrole: grant expired")
)

// verifyGrant decodes a base64url grant, verifies it against key, and checks
// that it is still valid for this relay node.
//
// The grant document belongs to relayalloc, the minting side, and the canonical
// JSON rule belongs to membership; this verifier decodes into the minting
// side's type and re-encodes with the minting side's encoder, so a change to
// either cannot leave the donor checking different bytes than relayd signed.
//
// It returns the granted fields and the exact canonical payload the signature
// covered, which is the allocation's identity: two binds for one allocation
// must present the same bytes, not just the same allocation id.
//
// Every rejection is one error and no state change: a donor that cannot verify
// a grant keeps relaying nothing.
func verifyGrant(key ed25519.PublicKey, encoded string, self string, now time.Time) (relayalloc.Grant, []byte, error) {
	payload, signature, err := splitGrant(encoded)
	if err != nil {
		return relayalloc.Grant{}, nil, err
	}
	if !ed25519.Verify(key, payload, signature) {
		return relayalloc.Grant{}, nil, ErrGrantSignature
	}
	grant, err := unmarshalCanonicalGrant(payload)
	if err != nil {
		return relayalloc.Grant{}, nil, err
	}
	if grant.RelayNodeID != self {
		return relayalloc.Grant{}, nil, ErrGrantRelay
	}
	// Expiry is compared at second granularity because the grant carries Unix
	// seconds; a grant is valid strictly before its expiry second.
	if now.Unix() >= grant.ExpiresAt {
		return relayalloc.Grant{}, nil, ErrGrantExpired
	}
	return grant, payload, nil
}

// splitGrant decodes the grant value into the signed payload and its signature.
// Both padded and unpadded base64url are accepted, because the contract says
// "base64url" without pinning the padding.
func splitGrant(encoded string) ([]byte, []byte, error) {
	raw, err := base64.RawURLEncoding.DecodeString(strings.TrimRight(encoded, "="))
	if err != nil {
		return nil, nil, fmt.Errorf("%w: base64url: %v", ErrMalformedGrant, err)
	}
	if len(raw) <= signatureBytes {
		return nil, nil, fmt.Errorf("%w: %d bytes cannot hold a signature", ErrMalformedGrant, len(raw))
	}
	payload := raw[:len(raw)-signatureBytes]
	// The signature slice must not alias the payload: callers keep the payload
	// as the allocation's identity, and ed25519.Verify requires an exact-length
	// slice anyway.
	signature := make([]byte, signatureBytes)
	copy(signature, raw[len(raw)-signatureBytes:])
	return payload, signature, nil
}

// unmarshalCanonicalGrant decodes a signed payload and rejects anything that is
// not exactly its own canonical form.
//
// The signature verifies over the raw bytes, so a re-encoded document would
// still verify while carrying fields this package never read; comparing against
// the canonical re-encoding turns "unknown field", "duplicate field", and
// "wrong order" into failures instead of differences in meaning.
func unmarshalCanonicalGrant(payload []byte) (relayalloc.Grant, error) {
	decoder := json.NewDecoder(bytes.NewReader(payload))
	decoder.DisallowUnknownFields()
	var grant relayalloc.Grant
	if err := decoder.Decode(&grant); err != nil {
		return relayalloc.Grant{}, fmt.Errorf("%w: %v", ErrMalformedGrant, err)
	}
	// Any trailing token means the signed bytes were not one JSON object.
	if _, err := decoder.Token(); err == nil {
		return relayalloc.Grant{}, fmt.Errorf("%w: trailing data after the grant object", ErrMalformedGrant)
	}
	canonical, err := membership.MarshalSignedJSON(grant)
	if err != nil {
		return relayalloc.Grant{}, fmt.Errorf("%w: re-encoding: %v", ErrMalformedGrant, err)
	}
	if !bytes.Equal(canonical, payload) {
		return relayalloc.Grant{}, fmt.Errorf("%w: payload is not canonical JSON for these fields", ErrMalformedGrant)
	}
	if err := validateGrant(grant); err != nil {
		return relayalloc.Grant{}, err
	}
	return grant, nil
}

// validateGrant rejects grants that decode but cannot describe a usable
// allocation. Every budget field must be positive: a grant with no budget would
// make the donor's own caps the only limit, and "unlimited" is not something a
// grant is allowed to ask for.
func validateGrant(grant relayalloc.Grant) error {
	switch {
	case grant.Version != relayalloc.GrantVersion:
		return fmt.Errorf("%w: version %d", ErrMalformedGrant, grant.Version)
	case grant.AllocationID == "":
		return fmt.Errorf("%w: empty allocationId", ErrMalformedGrant)
	case grant.FabricID == "":
		return fmt.Errorf("%w: empty fabricId", ErrMalformedGrant)
	case grant.LinkID == "":
		return fmt.Errorf("%w: empty linkId", ErrMalformedGrant)
	case grant.RelayNodeID == "":
		return fmt.Errorf("%w: empty relayNodeId", ErrMalformedGrant)
	case grant.RequesterNodeID == "":
		return fmt.Errorf("%w: empty requesterNodeId", ErrMalformedGrant)
	case grant.TargetNodeID == "":
		return fmt.Errorf("%w: empty targetNodeId", ErrMalformedGrant)
	case grant.ExpiresAt <= 0:
		return fmt.Errorf("%w: expiresAt %d", ErrMalformedGrant, grant.ExpiresAt)
	case grant.DurationSeconds <= 0:
		return fmt.Errorf("%w: durationSeconds %d", ErrMalformedGrant, grant.DurationSeconds)
	case grant.ByteCap <= 0:
		return fmt.Errorf("%w: byteCap %d", ErrMalformedGrant, grant.ByteCap)
	case grant.MaxBytesPerSecond <= 0:
		return fmt.Errorf("%w: maxBytesPerSecond %d", ErrMalformedGrant, grant.MaxBytesPerSecond)
	}
	return nil
}
