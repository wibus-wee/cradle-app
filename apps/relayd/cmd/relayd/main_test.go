package main

import (
	"bytes"
	"context"
	"log/slog"
	"net"
	"net/http"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/cradle/relayd/internal/config"
)

// relayd's relay path must come up even when the STUN socket cannot bind: a
// taken port costs agents address discovery, not connectivity.
func TestServeStartsWhenSTUNPortIsTaken(t *testing.T) {
	taken, err := net.ListenPacket("udp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("occupying a UDP port: %v", err)
	}
	defer taken.Close()

	httpAddr := reserveTCPAddr(t)
	cfg := testConfig(t)
	cfg.ListenAddr = httpAddr
	cfg.PublicURL = "http://" + httpAddr
	cfg.STUNListen = taken.LocalAddr().String()

	var logs bytes.Buffer
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	served := make(chan error, 1)
	go func() {
		served <- serve(ctx, cfg, slog.New(slog.NewJSONHandler(&logs, nil)))
	}()

	waitForHealth(t, httpAddr)

	cancel()
	select {
	case err := <-served:
		if err != nil {
			t.Fatalf("serve returned %v", err)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("relayd did not shut down")
	}
	if !strings.Contains(logs.String(), "STUN responder unavailable") {
		t.Fatalf("relayd did not warn about the taken STUN port:\n%s", logs.String())
	}
}

// The default STUN address is the HTTP listen address, because clients derive
// the UDP port from relayUrl and know nothing else.
func TestSTUNListenAddrDefaultsToHTTPListenAddress(t *testing.T) {
	cfg := testConfig(t)
	cfg.ListenAddr = "127.0.0.1:8787"
	if got := stunListenAddr(cfg); got != "127.0.0.1:8787" {
		t.Fatalf("derived STUN address = %q", got)
	}
	cfg.STUNListen = "0.0.0.0:3478"
	if got := stunListenAddr(cfg); got != "0.0.0.0:3478" {
		t.Fatalf("explicit STUN address = %q", got)
	}
}

func TestStartSTUNBindsTheHTTPPortNumber(t *testing.T) {
	// Reserve a port number that is free for UDP, then claim it by number.
	reservation, err := net.ListenPacket("udp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("reserving a UDP port: %v", err)
	}
	port := reservation.LocalAddr().(*net.UDPAddr).Port
	_ = reservation.Close()

	cfg := testConfig(t)
	cfg.ListenAddr = net.JoinHostPort("127.0.0.1", strconv.Itoa(port))
	var logs bytes.Buffer
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	server := startSTUN(ctx, cfg, slog.New(slog.NewJSONHandler(&logs, nil)))
	if server == nil {
		t.Fatalf("STUN did not bind: %s", logs.String())
	}
	defer func() {
		cancel()
		_ = server.Shutdown(context.Background())
	}()
	if got := server.Addr().(*net.UDPAddr).Port; got != port {
		t.Fatalf("STUN port = %d, want the HTTP port %d", got, port)
	}
	if !strings.Contains(logs.String(), "STUN responder listening") {
		t.Fatalf("bound address was not logged:\n%s", logs.String())
	}
}

func TestStartSTUNSkipsWhenDisabled(t *testing.T) {
	cfg := testConfig(t)
	cfg.STUNDisabled = true
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	if server := startSTUN(ctx, cfg, slog.New(slog.NewJSONHandler(&bytes.Buffer{}, nil))); server != nil {
		t.Fatalf("STUN bound although disabled: %s", server.Addr())
	}
}

func testConfig(t *testing.T) config.Config {
	t.Helper()
	return config.Config{
		ListenAddr:         "127.0.0.1:0",
		PublicURL:          "http://127.0.0.1:0",
		FabricDatabasePath: filepath.Join(t.TempDir(), "relayd.sqlite3"),
		ReadTimeout:        10 * time.Second,
		WriteTimeout:       10 * time.Second,
		AssertionMaxSkew:   time.Minute,
		MaxFrameBytes:      1 << 20,
		MaxQueuedEnvelopes: 64,
		MaxQueuedBytes:     4 << 20,
	}
}

func reserveTCPAddr(t *testing.T) string {
	t.Helper()
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("reserving a TCP port: %v", err)
	}
	addr := listener.Addr().String()
	_ = listener.Close()
	return addr
}

func waitForHealth(t *testing.T, addr string) {
	t.Helper()
	client := &http.Client{Timeout: time.Second}
	deadline := time.Now().Add(10 * time.Second)
	for {
		response, err := client.Get("http://" + addr + "/healthz")
		if err == nil {
			_ = response.Body.Close()
			if response.StatusCode == http.StatusOK {
				return
			}
		}
		if time.Now().After(deadline) {
			t.Fatalf("relayd never answered /healthz: %v", err)
		}
		time.Sleep(10 * time.Millisecond)
	}
}
