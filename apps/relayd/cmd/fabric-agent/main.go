// Command fabric-agent is the per-machine Fabric forwarding hop. It accepts
// loopback IPC pipes from one Cradle Server and copies whole v3 envelopes
// between those pipes and relayd WebSockets. It never decrypts, holds no
// Fabric keys, and never signs; see protocol/README.md § "Fabric agent IPC" for
// the contract it implements.
package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"log/slog"
	"net"
	"os"
	"os/signal"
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
	)
	flag.StringVar(&stateDir, "state-dir", os.Getenv("CRADLE_FABRIC_AGENT_STATE_DIR"), "directory for agent.json and the IPC token")
	flag.BoolVar(&showVer, "version", false, "print fabric-agent version and exit")
	flag.Parse()

	if showVer {
		fmt.Println(fabricAgentVersion)
		return nil
	}
	if stateDir == "" {
		return errors.New("fabric-agent requires --state-dir or CRADLE_FABRIC_AGENT_STATE_DIR")
	}

	state, err := agent.PrepareState(stateDir)
	if err != nil {
		return err
	}
	runner, err := agent.New(agent.Config{Token: state.Token(), Logger: logger})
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
	logger.Info("starting fabric agent", "port", tcpAddr.Port, "locator", state.LocatorPath())
	return runner.Serve(ctx, listener)
}
