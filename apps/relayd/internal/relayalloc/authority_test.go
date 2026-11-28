package relayalloc

import (
	"bytes"
	"crypto/ed25519"
	"encoding/base64"
	"testing"
	"time"
)

// A donor pins the published key, so a configured seed has to produce the same
// key in every process while an absent seed must not.
func TestAuthoritySeedPinsThePublishedKey(t *testing.T) {
	at := time.Date(2026, 8, 16, 12, 0, 0, 0, time.UTC)
	clock := func() time.Time { return at }
	seed := base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{7}, ed25519.SeedSize))

	first, err := NewAuthority(Config{Seed: seed, Now: clock})
	if err != nil {
		t.Fatal(err)
	}
	second, err := NewAuthority(Config{Seed: seed, Now: clock})
	if err != nil {
		t.Fatal(err)
	}
	if first.PublicKey() != second.PublicKey() {
		t.Fatalf("same seed published %q and %q", first.PublicKey(), second.PublicKey())
	}
	if first.IssuedAt() != at.Unix() {
		t.Fatalf("issuedAt = %d, want %d", first.IssuedAt(), at.Unix())
	}
	other, err := NewAuthority(Config{
		Seed: base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{9}, ed25519.SeedSize)),
		Now:  clock,
	})
	if err != nil {
		t.Fatal(err)
	}
	if other.PublicKey() == first.PublicKey() {
		t.Fatal("a different seed produced the same published key")
	}
	generated, err := NewAuthority(Config{Now: clock})
	if err != nil {
		t.Fatal(err)
	}
	again, err := NewAuthority(Config{Now: clock})
	if err != nil {
		t.Fatal(err)
	}
	if generated.PublicKey() == again.PublicKey() {
		t.Fatal("unseeded processes shared a key")
	}
	if _, err := NewAuthority(Config{Seed: "not-a-seed"}); err == nil {
		t.Fatal("a malformed seed was accepted")
	}
}
