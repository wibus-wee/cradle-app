package agent

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"strings"

	"github.com/coder/websocket"
)

// relayTarget is the relayd WebSocket an open_node or open_controller request
// names: the resolved ws(s) URL plus the proof-of-possession headers the agent
// must present on upgrade.
type relayTarget struct {
	url        string
	header     http.Header
	controller bool
}

// relayTargetFor resolves an open request into the socket the agent dials.
// relayUrl keeps its base path so a relay mounted under a prefix still works;
// the contract's /v1/ws/nodes and /v1/ws/controllers/{linkId} paths are
// appended to it. An empty linkID means Node mode.
func relayTargetFor(relayURL string, headers map[string]string, linkID string) (relayTarget, error) {
	parsed, err := url.Parse(strings.TrimSpace(relayURL))
	if err != nil {
		return relayTarget{}, fmt.Errorf("parsing relay url: %w", err)
	}
	if parsed.Host == "" {
		return relayTarget{}, errors.New("relay url has no host")
	}
	switch strings.ToLower(parsed.Scheme) {
	case "http", "ws":
		parsed.Scheme = "ws"
	case "https", "wss":
		parsed.Scheme = "wss"
	default:
		return relayTarget{}, fmt.Errorf("unsupported relay url scheme %q", parsed.Scheme)
	}

	escaped := strings.TrimSuffix(parsed.EscapedPath(), "/")
	if linkID == "" {
		escaped += "/v1/ws/nodes"
	} else {
		escaped += "/v1/ws/controllers/" + url.PathEscape(linkID)
	}
	decoded, err := url.PathUnescape(escaped)
	if err != nil {
		return relayTarget{}, fmt.Errorf("resolving relay path: %w", err)
	}
	// RawPath keeps the escaped form so url.String re-encodes nothing twice.
	parsed.Path, parsed.RawPath = decoded, escaped
	parsed.RawQuery, parsed.Fragment, parsed.RawFragment = "", "", ""

	header := make(http.Header, len(headers))
	for name, value := range headers {
		if name == "" {
			continue
		}
		header.Set(name, value)
	}
	return relayTarget{url: parsed.String(), header: header, controller: linkID != ""}, nil
}

// dial opens the relayd WebSocket for a resolved target. Headers are used once
// for the upgrade and never stored.
func (s *session) dial(ctx context.Context) error {
	dialCtx, cancel := context.WithTimeout(ctx, s.cfg.DialTimeout)
	defer cancel()
	ws, _, err := websocket.Dial(dialCtx, s.target.url, &websocket.DialOptions{HTTPHeader: s.target.header})
	if err != nil {
		return err
	}
	ws.SetReadLimit(MaxFrameBytes)
	s.ws = ws
	return nil
}
