// Package quiclane carries one Fabric link over one QUIC connection between two
// fabric agents.
//
// It is a transport and nothing more: it frames envelopes (4-byte big-endian
// length, 1 MiB cap), preserves their order, and reports when the connection
// dies. It does not negotiate, retry, re-establish, or read the payload. The
// contract it implements is protocol/README.md § "QUIC profile" and § "Path
// messages"; path selection, the switch barrier, and the lifetime rules belong
// to the caller.
package quiclane

import (
	"crypto/ed25519"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/base64"
	"errors"
	"fmt"
	"math/big"
	"time"
)

const (
	// ALPN is the only protocol name both peers accept. Nodes and Controllers
	// run the same binary and the same wire contract, so a different ALPN means
	// a version skew that must not silently interoperate.
	ALPN = "cradle-fabric/1"

	// certificateLifetime is how long the self-signed certificate claims to be
	// valid. The certificate carries a key, not an authorization: peers pin the
	// key and never check the validity window, so the lifetime only has to
	// outlive the process.
	certificateLifetime = 10 * 365 * 24 * time.Hour
)

// Identity is one agent process's QUIC key material: a freshly generated
// Ed25519 key and the self-signed certificate that proves possession of it.
//
// The key is generated per process and never stored, because it is only ever
// used to authenticate one direct path. It reaches the peer inside the
// end-to-end encrypted Fabric session (the path-message `quicKey` field), which
// replaces any certificate authority: pinning the handshake to that key is as
// strong as the session that carried it.
type Identity struct {
	certificate tls.Certificate
	publicKey   string
}

// NewIdentity generates a fresh key and its self-signed certificate.
func NewIdentity() (*Identity, error) {
	public, private, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		return nil, fmt.Errorf("quiclane: generating key: %w", err)
	}
	serial, err := rand.Int(rand.Reader, new(big.Int).Lsh(big.NewInt(1), 128))
	if err != nil {
		return nil, fmt.Errorf("quiclane: generating certificate serial: %w", err)
	}
	now := time.Now()
	template := &x509.Certificate{
		SerialNumber:          serial,
		Subject:               pkix.Name{CommonName: "cradle-fabric-agent"},
		NotBefore:             now.Add(-time.Hour),
		NotAfter:              now.Add(certificateLifetime),
		KeyUsage:              x509.KeyUsageDigitalSignature,
		ExtKeyUsage:           []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth, x509.ExtKeyUsageClientAuth},
		BasicConstraintsValid: true,
	}
	der, err := x509.CreateCertificate(rand.Reader, template, template, public, private)
	if err != nil {
		return nil, fmt.Errorf("quiclane: creating certificate: %w", err)
	}
	return &Identity{
		certificate: tls.Certificate{Certificate: [][]byte{der}, PrivateKey: private},
		publicKey:   encodeKey(public),
	}, nil
}

// Key returns the identity's public key as unpadded base64url, the form the
// path-message `quicKey` field uses. It is the value a peer pins.
func (i *Identity) Key() string { return i.publicKey }

// parsePeerKey decodes a base64url Ed25519 public key from a path message.
func parsePeerKey(key string) (ed25519.PublicKey, error) {
	raw, err := base64.RawURLEncoding.DecodeString(key)
	if err != nil {
		return nil, fmt.Errorf("quiclane: peer key %q is not base64url: %w", key, err)
	}
	if len(raw) != ed25519.PublicKeySize {
		return nil, fmt.Errorf("quiclane: peer key %q is %d bytes, want %d", key, len(raw), ed25519.PublicKeySize)
	}
	return ed25519.PublicKey(raw), nil
}

// encodeKey is the inverse of parsePeerKey.
func encodeKey(public ed25519.PublicKey) string {
	return base64.RawURLEncoding.EncodeToString(public)
}

// certificateKey extracts the Ed25519 public key a peer certificate carries.
// Only Ed25519 is accepted: the contract defines `quicKey` as an Ed25519 key,
// and a certificate with any other algorithm cannot be the key the path message
// named.
func certificateKey(raw []byte) (ed25519.PublicKey, error) {
	certificate, err := x509.ParseCertificate(raw)
	if err != nil {
		return nil, fmt.Errorf("quiclane: parsing peer certificate: %w", err)
	}
	public, ok := certificate.PublicKey.(ed25519.PublicKey)
	if !ok {
		return nil, fmt.Errorf("quiclane: peer certificate key is %T, want ed25519", certificate.PublicKey)
	}
	return public, nil
}

// verifyPinnedKey is the client's certificate verification: the leaf must carry
// exactly the key the path message named. A mismatch fails the handshake, which
// leaves the relayd path untouched.
func verifyPinnedKey(rawCerts [][]byte, key ed25519.PublicKey) error {
	if len(rawCerts) == 0 {
		return errors.New("quiclane: peer presented no certificate")
	}
	presented, err := certificateKey(rawCerts[0])
	if err != nil {
		return err
	}
	if !presented.Equal(key) {
		return fmt.Errorf("quiclane: peer key %s does not match the expected %s", encodeKey(presented), encodeKey(key))
	}
	return nil
}
