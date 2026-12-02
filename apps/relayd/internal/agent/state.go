package agent

import (
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
)

const (
	// TokenFileName is the mode-0600 file holding the shared IPC secret.
	TokenFileName = "ipc-token"
	// LocatorFileName is the mode-0600 file advertising a running agent.
	LocatorFileName = "agent.json"
	// tokenBytes is the size of a freshly generated secret.
	tokenBytes = 32
)

// Locator is the agent.json document the Cradle Server reads to discover a
// running agent. It names the token file instead of carrying the secret.
type Locator struct {
	Version   int    `json:"version"`
	Port      int    `json:"port"`
	TokenFile string `json:"tokenFile"`
	PID       int    `json:"pid"`
}

// State is an agent's state directory: the shared IPC token and the locator
// that publishes the listening port.
type State struct {
	locatorPath string
	token       []byte
}

// PrepareState opens the state directory, creating it when absent, and loads
// or creates the shared IPC token. An existing token is reused so a restarted
// agent keeps authenticating the same Cradle Server.
func PrepareState(dir string) (*State, error) {
	if dir == "" {
		return nil, errors.New("agent: state directory is required")
	}
	abs, err := filepath.Abs(dir)
	if err != nil {
		return nil, fmt.Errorf("resolving state directory: %w", err)
	}
	if err := os.MkdirAll(abs, 0o700); err != nil {
		return nil, fmt.Errorf("creating state directory: %w", err)
	}
	token, err := loadOrCreateToken(filepath.Join(abs, TokenFileName))
	if err != nil {
		return nil, err
	}
	return &State{locatorPath: filepath.Join(abs, LocatorFileName), token: token}, nil
}

// Token returns the shared IPC secret as the bytes to compare against.
func (s *State) Token() []byte { return s.token }

// LocatorPath returns the absolute path of the locator file.
func (s *State) LocatorPath() string { return s.locatorPath }

// PublishLocator writes agent.json for port atomically and with mode 0600, so
// a reader either sees the previous locator or the new one, never a partial
// document.
func (s *State) PublishLocator(port int) error {
	body, err := json.Marshal(Locator{
		Version:   protocolVersion,
		Port:      port,
		TokenFile: TokenFileName,
		PID:       os.Getpid(),
	})
	if err != nil {
		return fmt.Errorf("encoding locator: %w", err)
	}
	return writeFileAtomic(s.locatorPath, body)
}

// RemoveLocator deletes agent.json. A clean exit removes it, so a locator that
// outlives its agent always means "the process died badly".
func (s *State) RemoveLocator() error {
	if err := os.Remove(s.locatorPath); err != nil && !errors.Is(err, fs.ErrNotExist) {
		return fmt.Errorf("removing locator: %w", err)
	}
	return nil
}

// loadOrCreateToken reads the existing token or creates a fresh random
// base64url secret with mode 0600.
func loadOrCreateToken(path string) ([]byte, error) {
	content, err := os.ReadFile(path)
	switch {
	case err == nil:
		token := strings.TrimSpace(string(content))
		if token == "" {
			return nil, fmt.Errorf("agent: token file %s is empty", path)
		}
		return []byte(token), nil
	case !errors.Is(err, fs.ErrNotExist):
		return nil, fmt.Errorf("reading token file: %w", err)
	}
	random := make([]byte, tokenBytes)
	if _, err := rand.Read(random); err != nil {
		return nil, fmt.Errorf("generating token: %w", err)
	}
	token := base64.RawURLEncoding.EncodeToString(random)
	file, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		if errors.Is(err, fs.ErrExist) {
			// Another agent process created it first; use that secret.
			return loadOrCreateToken(path)
		}
		return nil, fmt.Errorf("creating token file: %w", err)
	}
	if _, err := io.WriteString(file, token+"\n"); err != nil {
		_ = file.Close()
		return nil, fmt.Errorf("writing token file: %w", err)
	}
	if err := file.Close(); err != nil {
		return nil, fmt.Errorf("writing token file: %w", err)
	}
	return []byte(token), nil
}

// writeFileAtomic replaces path through a same-directory temporary file.
func writeFileAtomic(path string, content []byte) error {
	temp, err := os.CreateTemp(filepath.Dir(path), filepath.Base(path)+".*")
	if err != nil {
		return fmt.Errorf("creating temporary file: %w", err)
	}
	tempName := temp.Name()
	defer func() { _ = os.Remove(tempName) }()
	if _, err := temp.Write(content); err != nil {
		_ = temp.Close()
		return fmt.Errorf("writing temporary file: %w", err)
	}
	if err := temp.Sync(); err != nil {
		_ = temp.Close()
		return fmt.Errorf("syncing temporary file: %w", err)
	}
	if err := temp.Close(); err != nil {
		return fmt.Errorf("closing temporary file: %w", err)
	}
	if err := os.Rename(tempName, path); err != nil {
		return fmt.Errorf("replacing %s: %w", path, err)
	}
	return nil
}
