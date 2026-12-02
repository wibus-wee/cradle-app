package quiclane

import (
	"context"
	"crypto/ed25519"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"fmt"
	"net"
	"net/netip"
	"sync"
	"time"

	"github.com/quic-go/quic-go"
)

const (
	// keepAlivePeriod keeps a quiet path from being reaped by QUIC's idle
	// timeout or by a NAT that forgets a binding it has not used. A live link
	// may legitimately carry nothing for minutes, and under the Fabric contract
	// path death is link death, so silence must not be mistaken for a failure.
	keepAlivePeriod = 15 * time.Second
	// streamOpenTimeout bounds how long an accepted connection may take to open
	// the single stream a lane consists of. A peer that completes a handshake
	// and then opens nothing is not a link, and waiting for it must not pin a
	// goroutine forever.
	streamOpenTimeout = 10 * time.Second
)

// Endpoint is one agent's QUIC lane factory, bound to the UDP socket the agent
// shares with STUN probing.
//
// The socket is the reason this type exists rather than package-level helpers:
// a QUIC transport must own the socket's reads, and the same socket is what
// carries a STUN probe and every lane. One transport therefore serves a listen
// side and any number of dialed links, and it hands non-QUIC datagrams (STUN
// responses) back to the caller instead of dropping them.
type Endpoint struct {
	conn      *net.UDPConn
	transport *quic.Transport
	identity  *Identity
	config    *quic.Config

	mu       sync.Mutex
	listener *Listener
	closed   bool
}

// NewEndpoint takes ownership of the socket's packet traffic — the caller must
// not read from or write to conn afterwards, except through this endpoint — but
// not of closing it: the socket outlives individual lanes and the agent closes
// it when the process ends.
func NewEndpoint(conn *net.UDPConn, identity *Identity) (*Endpoint, error) {
	if conn == nil {
		return nil, errors.New("quiclane: endpoint needs the shared UDP socket")
	}
	if identity == nil {
		return nil, errors.New("quiclane: endpoint needs an identity")
	}
	return &Endpoint{
		conn:      conn,
		transport: &quic.Transport{Conn: conn},
		identity:  identity,
		config: &quic.Config{
			// A Fabric session is one ordered stream with no replay, so 0-RTT
			// would buy one round trip on a path that is raced, not resumed, and
			// add a second failure mode in exchange. Connection migration stays
			// at quic-go's defaults: a link may outlive an address change.
			Allow0RTT:             false,
			KeepAlivePeriod:       keepAlivePeriod,
			MaxIncomingStreams:    1,
			MaxIncomingUniStreams: -1,
		},
	}, nil
}

// Key is the base64url Ed25519 public key to advertise as `quicKey` in a path
// message. It is generated per process and never persisted.
func (e *Endpoint) Key() string { return e.identity.Key() }

// LocalAddr is the shared socket's address, i.e. the address every candidate a
// peer is offered was derived from.
func (e *Endpoint) LocalAddr() net.Addr { return e.conn.LocalAddr() }

// WriteTo sends one non-QUIC datagram (a STUN request) on the shared socket.
func (e *Endpoint) WriteTo(b []byte, addr net.Addr) (int, error) { return e.transport.WriteTo(b, addr) }

// ReadNonQUICPacket returns the next datagram the QUIC transport did not claim.
// STUN responses arrive here because a STUN message never parses as QUIC; the
// transport keeps reading the socket, so probing and live lanes coexist.
func (e *Endpoint) ReadNonQUICPacket(ctx context.Context, b []byte) (int, net.Addr, error) {
	return e.transport.ReadNonQUICPacket(ctx, b)
}

// Listen starts accepting inbound lanes for this agent. Only one listener
// exists per endpoint, because one QUIC transport owns the socket.
func (e *Endpoint) Listen() (*Listener, error) {
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.closed {
		return nil, errEndpointClosed
	}
	if e.listener != nil {
		return nil, errors.New("quiclane: endpoint is already listening")
	}
	ql, err := e.transport.Listen(e.serverTLSConfig(), e.config)
	if err != nil {
		return nil, fmt.Errorf("quiclane: listening: %w", err)
	}
	e.listener = newListener(ql)
	return e.listener, nil
}

// Dial opens one lane to a peer candidate. peerAddr is an ip:port from a path
// message and peerKey is that peer's advertised `quicKey`: a certificate whose
// key differs fails the handshake, which aborts this path and leaves the link
// on relayd.
func (e *Endpoint) Dial(ctx context.Context, peerAddr string, peerKey string) (*Lane, error) {
	key, err := parsePeerKey(peerKey)
	if err != nil {
		return nil, err
	}
	// Candidates are literal addresses, so parsing them is a validation step,
	// not a lookup: a DNS name would mean the peer lied about its candidate.
	address, err := netip.ParseAddrPort(peerAddr)
	if err != nil {
		return nil, fmt.Errorf("quiclane: peer address %q is not ip:port: %w", peerAddr, err)
	}

	e.mu.Lock()
	closed := e.closed
	e.mu.Unlock()
	if closed {
		return nil, errEndpointClosed
	}

	conn, err := e.transport.Dial(ctx, net.UDPAddrFromAddrPort(address), e.clientTLSConfig(key), e.config)
	if err != nil {
		return nil, fmt.Errorf("quiclane: dialing %s: %w", peerAddr, err)
	}
	// The initiating side opens the lane's only stream; the accepting side
	// accepts it, so neither has to guess who speaks first.
	stream, err := conn.OpenStreamSync(ctx)
	if err != nil {
		_ = conn.CloseWithError(applicationErrorCode, "opening lane stream")
		return nil, fmt.Errorf("quiclane: opening stream to %s: %w", peerAddr, err)
	}
	return newInitiatingLane(conn, stream, peerKey), nil
}

// Close stops listening and tears down every lane and handshake this endpoint
// owns. The shared socket is the caller's and stays open, so a caller that
// keeps probing STUN after this must not expect QUIC traffic any more.
func (e *Endpoint) Close() error {
	e.mu.Lock()
	if e.closed {
		e.mu.Unlock()
		return nil
	}
	e.closed = true
	listener := e.listener
	e.mu.Unlock()

	if listener != nil {
		_ = listener.Close()
	}
	return e.transport.Close()
}

// errEndpointClosed reports use of an endpoint after Close.
var errEndpointClosed = errors.New("quiclane: endpoint closed")

// baseTLSConfig is what both sides share: TLS 1.3 only, and the single ALPN
// the contract names. Older TLS versions have no place on a path that pins a
// key, and a different ALPN is a version skew.
func (e *Endpoint) baseTLSConfig() *tls.Config {
	return &tls.Config{
		MinVersion:   tls.VersionTLS13,
		NextProtos:   []string{ALPN},
		Certificates: []tls.Certificate{e.identity.certificate},
	}
}

// clientTLSConfig pins the server certificate to the key from the path message.
// The certificate is self-signed by construction, so chain verification is
// replaced by exact key equality rather than disabled: InsecureSkipVerify turns
// off the chain check, and VerifyPeerCertificate then decides on the key alone.
func (e *Endpoint) clientTLSConfig(key ed25519.PublicKey) *tls.Config {
	config := e.baseTLSConfig()
	config.InsecureSkipVerify = true
	config.VerifyPeerCertificate = func(rawCerts [][]byte, _ [][]*x509.Certificate) error {
		return verifyPinnedKey(rawCerts, key)
	}
	return config
}

// serverTLSConfig requests the client certificate, which carries the key a
// peering lane is pinned to. It cannot verify that key here: one listener
// serves every link this agent accepts, and which key is expected is decided
// per connection in Accept, immediately after the handshake and before any
// frame is read.
func (e *Endpoint) serverTLSConfig() *tls.Config {
	config := e.baseTLSConfig()
	config.ClientAuth = tls.RequireAnyClientCert
	return config
}
