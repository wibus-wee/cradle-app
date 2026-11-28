package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/cradle/relayd/internal/config"
	"github.com/cradle/relayd/internal/directory"
	"github.com/cradle/relayd/internal/fabric"
	"github.com/cradle/relayd/internal/httpapi"
	"github.com/cradle/relayd/internal/membership"
	"github.com/cradle/relayd/internal/metrics"
	"github.com/cradle/relayd/internal/relay"
	"github.com/cradle/relayd/internal/relayalloc"
	"github.com/cradle/relayd/internal/stun"
)

var relaydVersion = "dev"

func main() {
	if err := run(); err != nil {
		slog.Error("relayd exited", "error", err)
		os.Exit(1)
	}
}

func run() error {
	var cfg config.Config
	var showVersion bool
	flag.StringVar(&cfg.ListenAddr, "listen", envString("CRADLE_RELAYD_LISTEN", "127.0.0.1:8787"), "HTTP listen address")
	flag.StringVar(&cfg.PublicURL, "public-url", envString("CRADLE_RELAYD_PUBLIC_URL", "http://127.0.0.1:8787"), "public relay URL")
	flag.StringVar(&cfg.STUNListen, "stun-listen", envString("CRADLE_RELAYD_STUN_LISTEN", ""), "UDP listen address for the STUN binding responder (default: the --listen port over UDP)")
	flag.BoolVar(&cfg.STUNDisabled, "stun-disable", envBool("CRADLE_RELAYD_STUN_DISABLE", false), "disable the STUN binding responder")
	flag.StringVar(&cfg.FabricDatabasePath, "fabric-db", envString("CRADLE_RELAYD_FABRIC_DB", "cradle-relayd.sqlite3"), "SQLite path for the durable Fabric directory")
	flag.StringVar(&cfg.RelayKeySeed, "relay-key-seed", envString("CRADLE_RELAYD_RELAY_KEY_SEED", ""), "unpadded base64url Ed25519 seed that signs relay allocations (default: a key for this process only)")
	flag.DurationVar(&cfg.ReadTimeout, "read-timeout", envDuration("CRADLE_RELAYD_READ_TIMEOUT", 10*time.Second), "HTTP read timeout")
	flag.DurationVar(&cfg.WriteTimeout, "write-timeout", envDuration("CRADLE_RELAYD_WRITE_TIMEOUT", 10*time.Second), "HTTP write timeout")
	flag.DurationVar(&cfg.AssertionMaxSkew, "assertion-max-skew", envDuration("CRADLE_RELAYD_ASSERTION_MAX_SKEW", time.Minute), "maximum relay assertion clock skew")
	flag.Int64Var(&cfg.MaxFrameBytes, "max-frame-bytes", envInt64("CRADLE_RELAYD_MAX_FRAME_BYTES", 1<<20), "maximum WebSocket frame bytes")
	flag.IntVar(&cfg.MaxQueuedEnvelopes, "max-queued-envelopes", envInt("CRADLE_RELAYD_MAX_QUEUED_ENVELOPES", 64), "maximum queued envelopes per connection")
	flag.Int64Var(&cfg.MaxQueuedBytes, "max-queued-bytes", envInt64("CRADLE_RELAYD_MAX_QUEUED_BYTES", 4<<20), "maximum queued bytes per connection")
	flag.BoolVar(&cfg.MetricsEnabled, "metrics", envBool("CRADLE_RELAYD_METRICS", true), "enable /metrics")
	flag.BoolVar(&cfg.PprofEnabled, "pprof", envBool("CRADLE_RELAYD_PPROF", false), "enable /debug/pprof")
	flag.BoolVar(&showVersion, "version", false, "print relayd version and exit")
	flag.Parse()

	if showVersion {
		fmt.Println(relaydVersion)
		return nil
	}

	if err := cfg.Validate(); err != nil {
		return fmt.Errorf("validating config: %w", err)
	}

	logger := slog.New(slog.NewJSONHandler(os.Stdout, &slog.HandlerOptions{}))
	slog.SetDefault(logger)

	signalCtx, stopSignals := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stopSignals()
	return serve(signalCtx, cfg, logger)
}

// serve composes relayd's surfaces and runs them until ctx is cancelled or a
// surface fails. It takes the whole process lifecycle so a deployment test can
// start relayd without the flag parser and without a signal.
func serve(parent context.Context, cfg config.Config, logger *slog.Logger) error {
	fabricStore, err := fabric.OpenStore(fabric.StoreConfig{Path: cfg.FabricDatabasePath, Now: time.Now})
	if err != nil {
		return fmt.Errorf("opening Fabric directory: %w", err)
	}
	defer fabricStore.Close()
	metricSet := metrics.New(relaydVersion)
	// The allocation authority is not an identity root: it only states that
	// relayd minted an allocation, so it signs nothing else and its seed is
	// independent of every Fabric owner key.
	relayAuthority, err := relayalloc.NewAuthority(relayalloc.Config{Seed: cfg.RelayKeySeed, Now: time.Now})
	if err != nil {
		return fmt.Errorf("creating relay allocation authority: %w", err)
	}
	logger.Info("relay allocation authority ready", "publicKey", relayAuthority.PublicKey())
	fabricHub := relay.NewFabricHub(relay.FabricHubConfig{
		MaxFrameBytes:      cfg.MaxFrameBytes,
		MaxQueuedEnvelopes: cfg.MaxQueuedEnvelopes,
		MaxQueuedBytes:     cfg.MaxQueuedBytes,
		Metrics:            metricSet,
	})
	// The directory is the only component allowed to create Fabric links; the
	// hub only routes already-authorized opaque v3 envelopes.
	fabricDirectory, err := directory.NewServer(directory.Config{
		Store:     fabricStore,
		Validator: membership.NewValidator(time.Now, cfg.AssertionMaxSkew),
		Links:     fabricHub,
		Authority: relayAuthority,
		Now:       time.Now,
		Metrics:   metricSet,
	})
	if err != nil {
		return fmt.Errorf("creating Fabric transport directory: %w", err)
	}
	api, err := httpapi.NewServer(httpapi.ServerConfig{
		Config:    cfg,
		Directory: fabricDirectory,
		Metrics:   metricSet,
		Logger:    logger,
	})
	if err != nil {
		return fmt.Errorf("creating HTTP API: %w", err)
	}

	httpServer := &http.Server{
		Addr:              cfg.ListenAddr,
		Handler:           api.Handler(),
		ReadHeaderTimeout: cfg.ReadTimeout,
		ReadTimeout:       cfg.ReadTimeout,
		WriteTimeout:      cfg.WriteTimeout,
	}

	ctx, cancel := context.WithCancel(parent)
	defer cancel()

	if envBool("CRADLE_RELAYD_EXIT_ON_STDIN_CLOSE", false) {
		go func() {
			_, err := io.Copy(io.Discard, os.Stdin)
			if err != nil {
				logger.Warn("managed relayd owner stdin read failed", "error", err)
			}
			logger.Info("managed relayd owner stdin closed; shutting down")
			cancel()
		}()
	}

	stunServer := startSTUN(ctx, cfg, logger)

	errCh := make(chan error, 1)
	go func() {
		logger.Info("starting relayd", "listen", cfg.ListenAddr, "publicUrl", cfg.PublicURL)
		if err := httpServer.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
			errCh <- err
			return
		}
		errCh <- nil
	}()

	select {
	case <-ctx.Done():
	case err := <-errCh:
		if err != nil {
			return fmt.Errorf("serving HTTP: %w", err)
		}
		return nil
	}

	shutdownCtx, cancelShutdown := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancelShutdown()
	if err := httpServer.Shutdown(shutdownCtx); err != nil {
		return fmt.Errorf("shutting down HTTP server: %w", err)
	}
	if err := <-errCh; err != nil {
		return fmt.Errorf("serving HTTP: %w", err)
	}
	if stunServer != nil {
		if err := stunServer.Shutdown(shutdownCtx); err != nil {
			logger.Warn("STUN responder did not shut down cleanly", "error", err)
		}
	}
	return nil
}

// startSTUN binds the direct-path STUN responder and serves it for the life of
// ctx. It returns nil when STUN is disabled or cannot bind: learning a public
// UDP mapping only saves agents a round trip, so a taken port must never stop
// relayd from serving the relay path it was deployed for.
func startSTUN(ctx context.Context, cfg config.Config, logger *slog.Logger) *stun.Server {
	if cfg.STUNDisabled {
		logger.Info("STUN responder disabled")
		return nil
	}
	addr := stunListenAddr(cfg)
	server, err := stun.Listen(addr)
	if err != nil {
		logger.Warn("STUN responder unavailable; agents fall back to the relay path", "addr", addr, "error", err)
		return nil
	}
	logger.Info("STUN responder listening", "addr", server.Addr().String())
	go func() {
		if err := server.Serve(ctx); err != nil {
			logger.Warn("STUN responder stopped", "error", err)
		}
	}()
	return server
}

// stunListenAddr returns the UDP address the STUN responder binds. The default
// is the HTTP listen address, whose port number is the one clients derive from
// relayUrl.
func stunListenAddr(cfg config.Config) string {
	if cfg.STUNListen != "" {
		return cfg.STUNListen
	}
	return cfg.ListenAddr
}

func envString(name string, fallback string) string {
	if value := os.Getenv(name); value != "" {
		return value
	}
	return fallback
}

func envDuration(name string, fallback time.Duration) time.Duration {
	value := os.Getenv(name)
	if value == "" {
		return fallback
	}
	parsed, err := time.ParseDuration(value)
	if err != nil {
		return fallback
	}
	return parsed
}

func envInt(name string, fallback int) int {
	value := os.Getenv(name)
	if value == "" {
		return fallback
	}
	var parsed int
	if _, err := fmt.Sscanf(value, "%d", &parsed); err != nil {
		return fallback
	}
	return parsed
}

func envInt64(name string, fallback int64) int64 {
	value := os.Getenv(name)
	if value == "" {
		return fallback
	}
	var parsed int64
	if _, err := fmt.Sscanf(value, "%d", &parsed); err != nil {
		return fallback
	}
	return parsed
}

func envBool(name string, fallback bool) bool {
	value := os.Getenv(name)
	switch value {
	case "":
		return fallback
	case "1", "true", "TRUE", "yes", "YES":
		return true
	case "0", "false", "FALSE", "no", "NO":
		return false
	default:
		return fallback
	}
}
