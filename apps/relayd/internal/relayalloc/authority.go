// Package relayalloc owns relayd's authority over volunteer relay allocations:
// the Ed25519 key that signs grants, the canonical grant document clients
// verify, donor capacity validation, and the memory-only record of live
// allocations. A grant proves only that this relayd minted the allocation; it
// is not an identity root and grants no membership.
package relayalloc

import (
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"errors"
	"fmt"
	"time"

	"github.com/cradle/relayd/internal/membership"
)

// Algorithm names the signature algorithm published with the relay key.
const Algorithm = "ed25519"

// GrantVersion is the only allocation grant version relayd mints.
const GrantVersion = 1

// Grant is one relay allocation. The field order is the canonical JSON order
// defined by the protocol contract, and every field is mandatory, so the
// signed bytes are exactly the document a donor parses.
type Grant struct {
	Version           int    `json:"v"`
	AllocationID      string `json:"allocationId"`
	FabricID          string `json:"fabricId"`
	LinkID            string `json:"linkId"`
	RelayNodeID       string `json:"relayNodeId"`
	RequesterNodeID   string `json:"requesterNodeId"`
	TargetNodeID      string `json:"targetNodeId"`
	ExpiresAt         int64  `json:"expiresAt"`
	ByteCap           int64  `json:"byteCap"`
	DurationSeconds   int    `json:"durationSeconds"`
	MaxBytesPerSecond int64  `json:"maxBytesPerSecond"`
}

// Config configures the allocation authority for one relayd process. A seed
// keeps the published key stable across restarts, which is what lets a donor
// agent pin it; an empty seed generates a key that dies with the process.
type Config struct {
	Seed string
	Now  func() time.Time
}

// Authority is the process-lifetime relay signing key. The private key never
// leaves this type, and IssuedAt fixes the publication time of the public key
// so repeated /v1/relay-key reads stay byte-identical.
type Authority struct {
	privateKey ed25519.PrivateKey
	publicKey  string
	issuedAt   int64
}

func NewAuthority(cfg Config) (*Authority, error) {
	now := cfg.Now
	if now == nil {
		now = time.Now
	}
	privateKey, err := loadKey(cfg.Seed)
	if err != nil {
		return nil, err
	}
	return &Authority{
		privateKey: privateKey,
		publicKey:  base64.RawURLEncoding.EncodeToString(privateKey.Public().(ed25519.PublicKey)),
		issuedAt:   now().UTC().Unix(),
	}, nil
}

// PublicKey is the unpadded Base64URL Ed25519 public key donors verify
// grants against.
func (a *Authority) PublicKey() string {
	return a.publicKey
}

// IssuedAt is the Unix-second time the key was published.
func (a *Authority) IssuedAt() int64 {
	return a.issuedAt
}

// Sign encodes one grant as the contract's base64url(canonical JSON ||
// signature) value. The canonical bytes are produced by the same encoder the
// membership documents use, so a donor implements one signed-JSON rule.
func (a *Authority) Sign(grant Grant) (string, error) {
	payload, err := membership.MarshalSignedJSON(grant)
	if err != nil {
		return "", fmt.Errorf("encoding relay grant: %w", err)
	}
	signed := make([]byte, 0, len(payload)+ed25519.SignatureSize)
	signed = append(signed, payload...)
	signed = append(signed, ed25519.Sign(a.privateKey, payload)...)
	return base64.RawURLEncoding.EncodeToString(signed), nil
}

// NewAllocationID mints one random allocation id. It is never derived from a
// link id, so an observer cannot correlate links through published grants.
func NewAllocationID() (string, error) {
	value := make([]byte, 18)
	if _, err := rand.Read(value); err != nil {
		return "", fmt.Errorf("generating allocation id: %w", err)
	}
	return "alr_" + base64.RawURLEncoding.EncodeToString(value), nil
}

func loadKey(seed string) (ed25519.PrivateKey, error) {
	if seed == "" {
		_, privateKey, err := ed25519.GenerateKey(rand.Reader)
		if err != nil {
			return nil, fmt.Errorf("generating relay key: %w", err)
		}
		return privateKey, nil
	}
	raw, err := base64.RawURLEncoding.DecodeString(seed)
	if err != nil || len(raw) != ed25519.SeedSize {
		return nil, errors.New("relayalloc: seed must be an unpadded Base64URL Ed25519 seed")
	}
	return ed25519.NewKeyFromSeed(raw), nil
}
