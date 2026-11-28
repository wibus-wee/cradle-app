// Command fabric-agent is the per-machine Fabric forwarding hop. It accepts
// loopback IPC pipes from one Cradle Server and copies whole v3 envelopes
// between those pipes and whichever carrier reaches the peer: a relayd WebSocket
// it dials itself, or — when both agents negotiate one — a direct QUIC path. It
// never decrypts, holds no Fabric keys, and never signs; see protocol/README.md
// § "Fabric agent IPC" and § "Direct paths" for the contract it implements.
package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"log/slog"
	"net"
	"net/netip"
	"os"
	"os/signal"
	"strings"
	"syscall"

	"github.com/cradle/relayd/internal/agent"
)

var fabricAgentVersion = "dev"

func main() {
	if err := run(); err != nil {
		slog.Error("fabric-agent exited", "error", err)
		os.Exit(1)
	}
}

func run() error {
	// Every diagnostic goes to stderr: stdout is not a discovery channel, the
	// locator file is.
	logger := slog.New(slog.NewTextHandler(os.Stderr, nil))
	slog.SetDefault(logger)

	var (
		stateDir string
		showVer  bool
		udp      string
		stunAddr string
	)
	flag.StringVar(&stateDir, "state-dir", os.Getenv("CRADLE_FABRIC_AGENT_STATE_DIR"), "directory for agent.json and the IPC token")
	flag.BoolVar(&showVer, "version", false, "print fabric-agent version and exit")
	flag.StringVar(&udp, "udp", os.Getenv("CRADLE_FABRIC_AGENT_UDP"), "off disables direct QUIC paths and keeps every link on relayd")
	flag.StringVar(&stunAddr, "stun-addr", os.Getenv("CRADLE_FABRIC_AGENT_STUN_ADDR"), "STUN endpoint as host:port; defaults to the relay URL's host and port")
	flag.Parse()

	if showVer {
		fmt.Println(fabricAgentVersion)
		return nil
	}
	if stateDir == "" {
		return errors.New("fabric-agent requires --state-dir or CRADLE_FABRIC_AGENT_STATE_DIR")
	}

	direct, err := directPathConfig(udp, stunAddr)
	if err != nil {
		return err
	}

	state, err := agent.PrepareState(stateDir)
	if err != nil {
		return err
	}
	runner, err := agent.New(agent.Config{
		Token:      state.Token(),
		Logger:     logger,
		RelayOnly:  direct.relayOnly,
		STUNServer: direct.stunServer,
	})
	if err != nil {
		return err
	}

	listener, err := agent.Listen()
	if err != nil {
		return fmt.Errorf("listening: %w", err)
	}
	defer listener.Close()
	tcpAddr, ok := listener.Addr().(*net.TCPAddr)
	if !ok {
		return fmt.Errorf("unexpected listener address %s", listener.Addr())
	}

	// Publish only after the listener exists: a locator always points at a
	// port something is accepting on.
	if err := state.PublishLocator(tcpAddr.Port); err != nil {
		return err
	}
	// A clean exit removes the locator, so a stale one always means "the
	// process died badly".
	defer func() {
		if err := state.RemoveLocator(); err != nil {
			logger.Warn("removing fabric agent locator", "error", err)
		}
	}()

	ctx, stopSignals := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stopSignals()
	logger.Info("starting fabric agent",
		"port", tcpAddr.Port, "locator", state.LocatorPath(), "directPaths", !direct.relayOnly)
	return runner.Serve(ctx, listener)
}

// directPathConfig is the resolved direct-path switch set.
type directPathConfigSet struct {
	relayOnly  bool
	stunServer netip.AddrPort
}

// directPathConfig resolves the operator's direct-path switches. Direct paths
// are on unless the operator turns them off, because the agent is an
// optimization: relayd is always the floor, and every failure inside the direct
// path leaves the link there.
func directPathConfig(udp, stunAddr string) (directPathConfigSet, error) {
	var resolved directPathConfigSet
	switch strings.ToLower(strings.TrimSpace(udp)) {
	case "", "on", "true", "1":
	case "off", "false", "0":
		resolved.relayOnly = true
	default:
		return resolved, fmt.Errorf("CRADLE_FABRIC_AGENT_UDP=%q is neither on nor off", udp)
	}
	server, err := agent.ParseSTUNServer(stunAddr)
	if err != nil {
		return resolved, err
	}
	resolved.stunServer = server
	return resolved, nil
}
