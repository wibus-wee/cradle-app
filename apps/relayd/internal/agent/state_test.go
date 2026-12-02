package agent

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

// TestPrepareStateCreatesTokenOnce covers discovery: the token is created with
// mode 0600 on first start and reused afterwards, so a restarted agent keeps
// authenticating the same Cradle Server.
func TestPrepareStateCreatesTokenOnce(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "agent")
	state, err := PrepareState(dir)
	if err != nil {
		t.Fatalf("preparing state: %v", err)
	}
	if len(state.Token()) != 43 {
		t.Fatalf("token length = %d, want a 32-byte base64url secret", len(state.Token()))
	}
	tokenPath := filepath.Join(dir, TokenFileName)
	info, err := os.Stat(tokenPath)
	if err != nil {
		t.Fatalf("stat token file: %v", err)
	}
	if got := info.Mode().Perm(); got != 0o600 {
		t.Fatalf("token file mode = %04o, want 0600", got)
	}

	again, err := PrepareState(dir)
	if err != nil {
		t.Fatalf("preparing state again: %v", err)
	}
	if string(again.Token()) != string(state.Token()) {
		t.Fatal("a restart generated a new token instead of reusing the existing one")
	}
}

// TestPrepareStateRequiresDirectory covers the supervisor contract: without a
// state directory there is nowhere to publish the port.
func TestPrepareStateRequiresDirectory(t *testing.T) {
	if _, err := PrepareState(""); err == nil {
		t.Fatal("PrepareState accepted an empty directory")
	}
}

// TestPublishLocatorWritesContractDocument covers the locator the Cradle Server
// reads: its fields, its mode, atomic replacement, and removal on clean exit.
func TestPublishLocatorWritesContractDocument(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "agent")
	state, err := PrepareState(dir)
	if err != nil {
		t.Fatalf("preparing state: %v", err)
	}
	if state.LocatorPath() != filepath.Join(dir, LocatorFileName) {
		t.Fatalf("locator path = %q", state.LocatorPath())
	}
	if err := state.PublishLocator(54321); err != nil {
		t.Fatalf("publishing locator: %v", err)
	}

	info, err := os.Stat(state.LocatorPath())
	if err != nil {
		t.Fatalf("stat locator: %v", err)
	}
	if got := info.Mode().Perm(); got != 0o600 {
		t.Fatalf("locator mode = %04o, want 0600", got)
	}
	content, err := os.ReadFile(state.LocatorPath())
	if err != nil {
		t.Fatalf("reading locator: %v", err)
	}
	var locator Locator
	if err := json.Unmarshal(content, &locator); err != nil {
		t.Fatalf("decoding locator %q: %v", content, err)
	}
	want := Locator{Version: protocolVersion, Port: 54321, TokenFile: TokenFileName, PID: os.Getpid()}
	if locator != want {
		t.Fatalf("locator = %#v, want %#v", locator, want)
	}

	if err := state.PublishLocator(54322); err != nil {
		t.Fatalf("republishing locator: %v", err)
	}
	content, err = os.ReadFile(state.LocatorPath())
	if err != nil {
		t.Fatalf("reading republished locator: %v", err)
	}
	if err := json.Unmarshal(content, &locator); err != nil {
		t.Fatalf("decoding republished locator %q: %v", content, err)
	}
	if locator.Port != 54322 {
		t.Fatalf("republished port = %d, want 54322", locator.Port)
	}

	if err := state.RemoveLocator(); err != nil {
		t.Fatalf("removing locator: %v", err)
	}
	if _, err := os.Stat(state.LocatorPath()); !os.IsNotExist(err) {
		t.Fatalf("locator still present after removal: %v", err)
	}
	// Removing twice is a clean exit followed by another clean exit, not an error.
	if err := state.RemoveLocator(); err != nil {
		t.Fatalf("removing an absent locator: %v", err)
	}
}
