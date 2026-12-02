package stunclient

import (
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"net"
	"net/netip"
	"sync"
	"time"
)

// Defaults for one binding exchange. The probe runs behind a ~24 second
// refresh timer, so a mapping has to be re-learned quickly or not at all; three
// attempts with a doubling timeout answer a dropped datagram in well under two
// seconds and then give up instead of stalling the refresh.
const (
	DefaultAttempts = 3
	DefaultTimeout  = 500 * time.Millisecond

	// receiveBufferBytes holds any datagram this client could care about. A
	// binding response is smaller than a minimum-MTU packet, and anything
	// larger is not one.
	receiveBufferBytes = 1500
	// maxAttemptTimeout caps the doubling backoff so a caller that configured a
	// long Timeout still returns promptly.
	maxAttemptTimeout = 4 * time.Second
)

// Socket is the agent's shared UDP socket, viewed by the parts that must not
// own it. Probing a different socket would learn the mapping of a port no peer
// can punch toward, so the client borrows the one the QUIC lane will use.
//
// Implementations may already have a transport reading that socket. The lane
// transport claims QUIC packets and hands every other datagram to
// ReadNonQUICPacket; a STUN message never parses as QUIC, so this is where a
// binding response arrives.
type Socket interface {
	// LocalAddr reports the socket's bound address, used to tell an untranslated
	// mapping from a NATed one.
	LocalAddr() net.Addr
	// WriteTo sends one datagram to the STUN endpoint.
	WriteTo(b []byte, addr net.Addr) (int, error)
	// ReadNonQUICPacket blocks until a non-QUIC datagram arrives, copies it into
	// b, and reports its source. It returns ctx's error when the deadline
	// expires.
	ReadNonQUICPacket(ctx context.Context, b []byte) (int, net.Addr, error)
}

// Config tunes one client. Zero values select the documented defaults.
type Config struct {
	// Attempts is how many binding requests one probe sends before giving up.
	Attempts int
	// Timeout bounds the wait for the first reply; each later attempt doubles
	// it up to 4 seconds.
	Timeout time.Duration
}

// Result is one successful binding exchange.
type Result struct {
	// Mapped is the address the STUN endpoint observed for the shared socket.
	Mapped netip.AddrPort
	// RTT is the time from sending the answered request to reading its reply.
	RTT time.Duration
}

// Client probes one STUN endpoint over the agent's shared socket. It holds no
// transaction table and no goroutines: a probe is a request, a bounded wait,
// and a reply.
type Client struct {
	socket Socket
	server netip.AddrPort
	cfg    Config

	// mu serializes probes. Every response is matched to a transaction id, but
	// two probes reading the same socket would consume each other's replies
	// until their deadlines expired, so the cheap fix is one probe at a time.
	mu sync.Mutex
}

// New prepares a client for one endpoint. The endpoint must be a literal
// ip:port: the agent derives it from the relay URL, and probes never justify a
// DNS lookup on the packet path.
func New(socket Socket, server netip.AddrPort, cfg Config) (*Client, error) {
	if socket == nil {
		return nil, errors.New("stun: socket is required")
	}
	if !server.IsValid() || server.Port() == 0 {
		return nil, fmt.Errorf("stun: invalid endpoint %q", server)
	}
	if cfg.Attempts <= 0 {
		cfg.Attempts = DefaultAttempts
	}
	if cfg.Timeout <= 0 {
		cfg.Timeout = DefaultTimeout
	}
	return &Client{socket: socket, server: server, cfg: cfg}, nil
}

// Server reports the endpoint being probed.
func (c *Client) Server() netip.AddrPort { return c.server }

// Binding learns the public mapping of the shared socket. It retries a lost
// request, reports a responder error as that error, and returns ctx's error
// when the caller cancels instead of waiting out the attempts.
func (c *Client) Binding(ctx context.Context) (Result, error) {
	c.mu.Lock()
	defer c.mu.Unlock()

	var lastErr error
	for attempt := range c.cfg.Attempts {
		if err := ctx.Err(); err != nil {
			return Result{}, err
		}
		var transactionID [transactionIDBytes]byte
		if _, err := rand.Read(transactionID[:]); err != nil {
			return Result{}, fmt.Errorf("stun: generating transaction id: %w", err)
		}
		request := buildBindingRequest(transactionID)
		startedAt := time.Now()
		if _, err := c.socket.WriteTo(request, net.UDPAddrFromAddrPort(c.server)); err != nil {
			lastErr = fmt.Errorf("stun: sending binding request to %s: %w", c.server, err)
			continue
		}
		attemptCtx, cancel := context.WithTimeout(ctx, c.attemptTimeout(attempt))
		mapped, err := c.awaitBindingResponse(attemptCtx, transactionID)
		cancel()
		if err == nil {
			return Result{Mapped: mapped, RTT: time.Since(startedAt)}, nil
		}
		if ctx.Err() != nil {
			return Result{}, ctx.Err()
		}
		if errors.Is(err, ErrMalformedResponse) {
			return Result{}, err
		}
		var responderErr bindingError
		if errors.As(err, &responderErr) {
			return Result{}, responderErr
		}
		lastErr = err
	}
	return Result{}, fmt.Errorf("stun: no binding response from %s after %d attempts: %w", c.server, c.cfg.Attempts, lastErr)
}

// awaitBindingResponse reads datagrams until one answers transactionID, the
// attempt deadline expires, or ctx is cancelled. Datagrams belonging to other
// transactions are skipped: they are other probes' replies or unrelated
// traffic on the same port.
func (c *Client) awaitBindingResponse(ctx context.Context, transactionID [transactionIDBytes]byte) (netip.AddrPort, error) {
	buffer := make([]byte, receiveBufferBytes)
	for {
		length, _, err := c.socket.ReadNonQUICPacket(ctx, buffer)
		if err != nil {
			return netip.AddrPort{}, err
		}
		mapped, err := parseBindingResponse(buffer[:length], transactionID)
		if errors.Is(err, errForeignDatagram) {
			continue
		}
		if err != nil {
			return netip.AddrPort{}, err
		}
		return mapped, nil
	}
}

// attemptTimeout is the wait for attempt number n: Timeout doubled each time,
// capped so a misconfigured Timeout cannot outlast the refresh interval.
func (c *Client) attemptTimeout(attempt int) time.Duration {
	timeout := c.cfg.Timeout
	for range attempt {
		timeout *= 2
		if timeout >= maxAttemptTimeout {
			return maxAttemptTimeout
		}
	}
	return timeout
}
