// Package natlab provides a deterministic virtual NAT for the fabric agent's
// tests: a device that owns one external UDP socket per mapping and forwards
// datagrams between that socket and the single private endpoint behind it.
// Tests drive real loopback sockets through it, so a path either crosses the
// device or it does not — the difference is not asserted, it is observed.
//
// # The two addresses of a device
//
// GatewayAddr is where the private endpoint sends outbound traffic and the STUN
// endpoint it probes. A userland device on real sockets cannot intercept a
// private endpoint's arbitrary outbound datagram, so the gateway is the one
// address that stands for the whole external network as seen from behind the
// NAT: an agent is configured with it as Config.STUNServer, and every mapping it
// opens is the device's answer to that probe.
//
// The mapped address is what a peer on the public side must send to. It is the
// device's external socket for that mapping, and it is the address the device
// reports in the binding response it answers itself. The device answers STUN
// rather than forwarding to a separate responder because the mapping a NAT
// creates and the address a STUN server reports have to be the same fact, and
// one component owns both.
//
// # Mapping behaviour
//
// An endpoint-independent device keeps one external socket per private endpoint,
// so every destination sees the same mapped address and inbound traffic from any
// source is admitted once that mapping exists. An address-dependent device opens
// one external socket per destination, so the mapped address varies with the
// destination and inbound traffic is admitted only from a destination that
// already has a mapping. Both are the protocol's "easy" and "hard" NATs
// (protocol/README.md § "STUN") with the guesswork removed.
//
// # What it does not model
//
// A device mediates the traffic addressed to it and nothing else. A private
// endpoint's datagram to a foreign public address reaches that address directly,
// because its socket is a real one; only the device it is addressed to can
// refuse it, and a device therefore exercises ingress admission rather than
// egress translation. That asymmetry does not weaken what the agent tests
// measure: a punch is decided by the receiving side's ingress policy, which is
// exactly the copy of it the dialling agent has to get through.
//
// A device also carries one external peer per external socket at a time: the
// private endpoint cannot be shown a translated peer address without
// intercepting its socket, so the device terminates that view and remembers the
// peer it last forwarded toward it. One link per device is what the agent tests
// need, and a second simultaneous peer on one mapping is not modelled.
package natlab

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/netip"
	"sync"
)

// datagramBytes bounds one datagram either direction. It is larger than any
// QUIC packet and than a STUN message, so nothing a device carries is truncated.
const datagramBytes = 64 << 10

// errClosed reports a device that was closed while a datagram was being routed.
var errClosed = errors.New("natlab: device is closed")

// Mapping is a device's translation behaviour.
type Mapping int

const (
	// EndpointIndependent keeps one external socket per private endpoint: every
	// destination sees the same mapped address, and inbound is admitted from any
	// source once that mapping exists. The protocol calls this an easy NAT.
	EndpointIndependent Mapping = iota
	// AddressDependent opens one external socket per destination, so the mapped
	// address varies by destination and inbound is admitted only from a
	// destination that already has a mapping. The protocol calls this a hard NAT.
	AddressDependent
)

// Config configures one device. The zero value is an endpoint-independent device
// that answers binding requests and forwards nothing else.
type Config struct {
	// Mapping selects the translation behaviour.
	Mapping Mapping
	// Route reports which external address one outbound datagram is destined
	// for, and whether the device has a destination at all. Nil means the only
	// traffic the device carries outward is the reflex probe: a binding request
	// is answered and any other datagram has no route and is dropped.
	Route func(datagram []byte) (netip.AddrPort, bool)
}

// Stats is one snapshot of what a device has done.
type Stats struct {
	// Forwarded counts datagrams the device admitted and forwarded to its
	// private endpoint.
	Forwarded int
	// Dropped counts datagrams the device refused: inbound traffic its policy
	// does not admit, outbound traffic with no route, and traffic that arrived
	// at the gateway from anything but the private endpoint.
	Dropped int
	// Outbound counts datagrams the device forwarded from the private endpoint
	// toward an external destination.
	Outbound int
	// Mappings counts the external sockets currently open.
	Mappings int
}

// Device is one virtual NAT: a private endpoint, a gateway, and the external
// sockets that stand for its mapped addresses.
type Device struct {
	mapping Mapping
	route   func([]byte) (netip.AddrPort, bool)

	// cancel stops the device's goroutines. It is derived from the context New
	// was given, so a cancelled parent shuts the device down as well.
	cancel context.CancelFunc
	done   chan struct{}

	// gateway is the private side's egress point and its STUN endpoint. Only the
	// private endpoint uses it: an external datagram that arrives here is not
	// inbound traffic, it is someone sending to an address behind the NAT.
	gateway *net.UDPConn
	// reflexDest keys the mapping a probe opens. It is the gateway's own
	// address, the only destination a private endpoint can address without a
	// Route, and it stands in for the STUN endpoint's public address.
	reflexDest netip.AddrPort

	mu      sync.Mutex
	closed  bool
	private netip.AddrPort
	single  *mapping
	perDest map[netip.AddrPort]*mapping

	forwarded int
	dropped   int
	outbound  int

	wg   sync.WaitGroup
	once sync.Once
}

// mapping is one external socket: the address a destination sees the private
// endpoint as, and the point inbound traffic arrives at.
type mapping struct {
	device *Device
	dest   netip.AddrPort
	conn   *net.UDPConn
	// peer is the external address the device last forwarded toward the private
	// endpoint. The private endpoint's answer goes back to it, because that
	// answer is addressed to this socket.
	peer netip.AddrPort
}

// New binds one device. It owns loopback sockets only: the gateway and every
// external mapping bind 127.0.0.1 with an ephemeral port, so a test on a machine
// with no usable interface still gets a full forwarding path.
func New(ctx context.Context, cfg Config) (*Device, error) {
	gateway, err := net.ListenUDP("udp", loopback())
	if err != nil {
		return nil, fmt.Errorf("natlab: binding the gateway socket: %w", err)
	}
	runCtx, cancel := context.WithCancel(ctx)
	device := &Device{
		mapping: cfg.Mapping,
		route:   cfg.Route,
		cancel:  cancel,
		done:    make(chan struct{}),
		gateway: gateway,
		perDest: map[netip.AddrPort]*mapping{},
	}
	device.reflexDest = gateway.LocalAddr().(*net.UDPAddr).AddrPort()
	device.wg.Add(1)
	go device.serveGateway()
	// A read loop is blocked in a UDP read, which only a closed socket ends, so
	// cancellation has to reach the sockets rather than the reads.
	go func() {
		<-runCtx.Done()
		device.shutdown()
	}()
	// The gateway loop is added before this waiter starts and only returns once
	// Close has run, so the counter cannot reach zero while a mapping is being
	// added; see mappingFor.
	go func() {
		device.wg.Wait()
		close(device.done)
	}()
	return device, nil
}

// loopback is the address every socket of a device binds.
func loopback() *net.UDPAddr { return &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)} }

// GatewayAddr is the address the private endpoint sends outbound datagrams to
// and probes as its STUN endpoint.
func (d *Device) GatewayAddr() netip.AddrPort { return d.reflexDest }

// PrivateAddr reports the private endpoint the device learned from its first
// outbound datagram, and whether it has seen one.
func (d *Device) PrivateAddr() (netip.AddrPort, bool) {
	d.mu.Lock()
	defer d.mu.Unlock()
	return d.private, d.private.IsValid()
}

// MappedAddr reports the external address the device presents for the private
// endpoint's reflex destination — the address its probe reported, and therefore
// the one every peer punches. An endpoint-independent device presents it to
// every destination; an address-dependent one only to that destination. It
// reports false until the private endpoint has sent anything.
func (d *Device) MappedAddr() (netip.AddrPort, bool) {
	d.mu.Lock()
	defer d.mu.Unlock()
	open := d.single
	if d.mapping == AddressDependent {
		open = d.perDest[d.reflexDest]
	}
	if open == nil {
		return netip.AddrPort{}, false
	}
	return open.conn.LocalAddr().(*net.UDPAddr).AddrPort(), true
}

// MappedAddrFor reports the external address one destination sees, and whether
// that destination has a mapping at all.
func (d *Device) MappedAddrFor(dest netip.AddrPort) (netip.AddrPort, bool) {
	d.mu.Lock()
	defer d.mu.Unlock()
	open := d.single
	if d.mapping == AddressDependent {
		open = d.perDest[dest]
	}
	if open == nil {
		return netip.AddrPort{}, false
	}
	return open.conn.LocalAddr().(*net.UDPAddr).AddrPort(), true
}

// Stats snapshots the device's counters.
func (d *Device) Stats() Stats {
	d.mu.Lock()
	defer d.mu.Unlock()
	mappings := len(d.perDest)
	if d.single != nil {
		mappings = 1
	}
	return Stats{Forwarded: d.forwarded, Dropped: d.dropped, Outbound: d.outbound, Mappings: mappings}
}

// Close stops every read loop and releases every socket. It is idempotent, and
// it returns only once each loop has exited, bounded by ctx.
func (d *Device) Close(ctx context.Context) error {
	d.shutdown()
	select {
	case <-d.done:
		return nil
	case <-ctx.Done():
		return fmt.Errorf("natlab: closing: %w", ctx.Err())
	}
}

// shutdown marks the device closed, releases every socket, and cancels the run
// context. It runs once, from Close or from the parent context's cancellation.
func (d *Device) shutdown() {
	d.once.Do(func() {
		d.mu.Lock()
		d.closed = true
		conns := make([]*net.UDPConn, 0, len(d.perDest)+2)
		conns = append(conns, d.gateway)
		if d.single != nil {
			conns = append(conns, d.single.conn)
		}
		for _, open := range d.perDest {
			conns = append(conns, open.conn)
		}
		d.mu.Unlock()

		for _, conn := range conns {
			_ = conn.Close()
		}
		d.cancel()
	})
}

// serveGateway is the private side's only reader: everything the private
// endpoint sends outward arrives here.
func (d *Device) serveGateway() {
	defer d.wg.Done()
	buffer := make([]byte, datagramBytes)
	for {
		n, from, err := d.gateway.ReadFromUDPAddrPort(buffer)
		if err != nil {
			return
		}
		d.handleOutbound(buffer[:n], from)
	}
}

// handleOutbound processes one datagram the private endpoint sent.
func (d *Device) handleOutbound(datagram []byte, from netip.AddrPort) {
	d.mu.Lock()
	if d.closed {
		d.mu.Unlock()
		return
	}
	switch {
	case !d.private.IsValid():
		d.private = from
	case d.private != from:
		// Someone else addressed the gateway. A gateway is the private side's
		// egress, never an entry point.
		d.dropped++
		d.mu.Unlock()
		return
	}
	d.mu.Unlock()

	if transactionID, ok := parseBindingRequest(datagram); ok {
		d.answerBinding(transactionID, from)
		return
	}
	if d.route == nil {
		// Without a Route the only traffic a device carries is the reflex
		// probe; a data datagram has no destination to be forwarded to.
		d.drop()
		return
	}
	dest, ok := d.route(datagram)
	if !ok {
		d.drop()
		return
	}
	open, err := d.mappingFor(dest)
	if err != nil {
		d.drop()
		return
	}
	if _, err := open.conn.WriteToUDPAddrPort(datagram, dest); err != nil {
		d.drop()
		return
	}
	d.mu.Lock()
	d.outbound++
	d.mu.Unlock()
}

// answerBinding reports the mapping the private endpoint already has, or opens
// the one this probe asks for. A binding response is written from the gateway,
// which is the address the private endpoint probed, and it names the external
// socket's address as the mapping — the reflex answer and the admission
// decision are then the same fact.
func (d *Device) answerBinding(transactionID [stunTransactionIDBytes]byte, from netip.AddrPort) {
	open, err := d.mappingFor(d.reflexDest)
	if err != nil {
		return
	}
	answer := buildBindingSuccess(transactionID, open.conn.LocalAddr().(*net.UDPAddr).AddrPort())
	_, _ = d.gateway.WriteToUDPAddrPort(answer, from)
}

// mappingFor returns the external socket for one destination, opening it when
// the device's behaviour calls for a new one.
func (d *Device) mappingFor(dest netip.AddrPort) (*mapping, error) {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.closed {
		return nil, errClosed
	}
	if d.mapping == EndpointIndependent {
		if d.single != nil {
			return d.single, nil
		}
	} else if open := d.perDest[dest]; open != nil {
		return open, nil
	}
	conn, err := net.ListenUDP("udp", loopback())
	if err != nil {
		return nil, fmt.Errorf("natlab: binding an external socket: %w", err)
	}
	open := &mapping{device: d, dest: dest, conn: conn}
	if d.mapping == EndpointIndependent {
		d.single = open
	} else {
		d.perDest[dest] = open
	}
	// Adding a loop while holding the lock that Close also takes is what keeps
	// Add ordered before the Wait in New's closer: a mapping cannot be created
	// after closed is set, and the gateway loop keeps the counter above zero
	// until then.
	d.wg.Add(1)
	go open.serve()
	return open, nil
}

// serve is one external socket's reader: inbound traffic from the world, and the
// private endpoint's answers to it.
func (m *mapping) serve() {
	defer m.device.wg.Done()
	buffer := make([]byte, datagramBytes)
	for {
		n, from, err := m.conn.ReadFromUDPAddrPort(buffer)
		if err != nil {
			return
		}
		m.handle(buffer[:n], from)
	}
}

// handle applies the device's inbound policy to one datagram.
func (m *mapping) handle(datagram []byte, from netip.AddrPort) {
	device := m.device
	device.mu.Lock()
	if device.closed {
		device.mu.Unlock()
		return
	}
	private := device.private
	if private.IsValid() && from == private {
		// The private endpoint answering what was just forwarded to it. It
		// addressed this socket because that is the source it saw, so the
		// answer belongs to the peer this socket last carried inbound traffic
		// from.
		peer := m.peer
		if !peer.IsValid() {
			// Nothing was forwarded in, so there is no address this answer could
			// belong to.
			device.dropped++
			device.mu.Unlock()
			return
		}
		device.mu.Unlock()
		_, _ = m.conn.WriteToUDPAddrPort(datagram, peer)
		return
	}
	admitted := private.IsValid() &&
		(device.mapping == EndpointIndependent || from == m.dest)
	if !admitted {
		device.dropped++
		device.mu.Unlock()
		return
	}
	m.peer = from
	device.forwarded++
	device.mu.Unlock()
	_, _ = m.conn.WriteToUDPAddrPort(datagram, private)
}

// drop counts one refused datagram.
func (d *Device) drop() {
	d.mu.Lock()
	d.dropped++
	d.mu.Unlock()
}
