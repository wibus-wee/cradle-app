package agent

import (
	"testing"
)

// TestRelayTargetForResolvesContractPaths covers URL construction: scheme
// mapping, the contract paths, a mounted relay prefix, and link id escaping.
func TestRelayTargetForResolvesContractPaths(t *testing.T) {
	cases := []struct {
		name     string
		relayURL string
		linkID   string
		wantURL  string
	}{
		{"node http", "http://relay.example:8787", "", "ws://relay.example:8787/v1/ws/nodes"},
		{"node https", "https://relay.example", "", "wss://relay.example/v1/ws/nodes"},
		{"node websocket scheme", "ws://127.0.0.1:8787/", "", "ws://127.0.0.1:8787/v1/ws/nodes"},
		{"controller", "http://relay.example:8787", "link-a", "ws://relay.example:8787/v1/ws/controllers/link-a"},
		{"mounted prefix", "https://relay.example/fabric/", "link-a", "wss://relay.example/fabric/v1/ws/controllers/link-a"},
		{"escaped link id", "http://relay.example/fabric", "link a/b", "ws://relay.example/fabric/v1/ws/controllers/link%20a%2Fb"},
		{"query dropped", "http://relay.example/fabric?token=leak", "", "ws://relay.example/fabric/v1/ws/nodes"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			target, err := relayTargetFor(tc.relayURL, nil, tc.linkID)
			if err != nil {
				t.Fatalf("relayTargetFor(%q) failed: %v", tc.relayURL, err)
			}
			if target.url != tc.wantURL {
				t.Fatalf("url = %q, want %q", target.url, tc.wantURL)
			}
			if target.controller != (tc.linkID != "") {
				t.Fatalf("controller = %v for link id %q", target.controller, tc.linkID)
			}
		})
	}
}

// TestRelayTargetForForwardsHeaders covers header forwarding without mutation
// of the caller's map.
func TestRelayTargetForForwardsHeaders(t *testing.T) {
	headers := map[string]string{"X-Cradle-Fabric-Proof": "proof-value", "": "ignored"}
	target, err := relayTargetFor("http://relay.example", headers, "")
	if err != nil {
		t.Fatalf("relayTargetFor failed: %v", err)
	}
	if got := target.header.Get("X-Cradle-Fabric-Proof"); got != "proof-value" {
		t.Fatalf("proof header = %q", got)
	}
	if values := target.header.Values(""); len(values) != 0 {
		t.Fatalf("empty header name was forwarded as %v", values)
	}
	if len(headers) != 2 {
		t.Fatalf("caller headers were mutated: %v", headers)
	}
}

// TestRelayTargetForRejectsUnusableURLs covers the open_request validation
// that turns into invalid_open.
func TestRelayTargetForRejectsUnusableURLs(t *testing.T) {
	for _, relayURL := range []string{"", "relay.example:8787", "ftp://relay.example", "http://"} {
		if _, err := relayTargetFor(relayURL, nil, ""); err == nil {
			t.Fatalf("relayTargetFor(%q) accepted an unusable URL", relayURL)
		}
	}
}
