# Relay Transport

This module owns the encrypted data plane between Cradle Servers that pass
through relayd. It is used when a Node machine cannot accept inbound
connections. relayd only verifies Fabric-authorized admission and forwards
opaque envelopes; the Cradle servers encrypt the inner stream end to end.

All connections are Fabric Node/link connections: a Node holds one
long-lived `/v1/ws/nodes/:nodeId` socket, and each authorized Controller opens
a short-lived `/v1/ws/controllers/:linkId` link to that Node. Enrollment and
discovery live in `modules/fabric`.

## Ownership

`relay-transport` owns:

- the Node-side connector (`node-connector.ts`) that maintains the persistent
  Fabric Node connection and demultiplexes per-link encrypted sessions to this
  server's local HTTP port.
- the demand-driven Controller link manager (`node-link-manager.ts`); a Node
  never gets a pre-opened tunnel just because it appears in the directory.
- the controller-side local TCP listener (`controller-transport.ts`) used by
  the Fabric upstream gateway.
- the relayd transport seam (`envelope-pipe.ts`) and its two implementations,
  direct WebSockets (`websocket-envelope-pipe.ts`) and loopback IPC to the
  per-machine fabric-agent (`agent-envelope-pipe.ts`).
- the encrypted inner protocol, stream multiplexing, and flow control.
- the Fabric v3 outer-envelope codec (`fabric-envelope.ts`) injected into the
  shared session state machine.

Fabric membership rows, certificates, and directory access remain owned by
`modules/fabric`; this module reads them through that module's service API.

## Files

- `protocol.ts`: Fabric Session envelope and encrypted inner frame schemas.
- `crypto.ts`: X25519 key agreement, Fabric-route-scoped HKDF key derivation,
  public-key fingerprints, and negotiated AES-256-GCM or
  XChaCha20-Poly1305 frame encryption.
- `compression.ts`: independent Zstandard chunk encoding with bounded decode
  output and raw fallback for data that does not shrink.
- `session.ts`: shared node/controller handshake state machine, encrypted frame
  handling, stream multiplexing, and credit-based flow control.
- `fabric-envelope.ts`: Fabric v3 outer route envelope (`fabricId`, `nodeId`,
  `linkId`) wrapping Fabric Session frames.
- `websocket-data.ts`: zero-copy WebSocket `RawData` views for the endpoint hot
  path.
- `websocket.ts`: shared state-aware teardown. Open sockets close gracefully;
  connecting or already-closing sockets terminate without calling the `ws`
  library's synchronously throwing CONNECTING `close()` path.
- `controller-transport.ts`: controller-side WebSocket connection and local TCP
  listener for one Fabric link. It returns the shared `LocalTunnelHandle`
  contract owned by `src/runtime/local-tunnel.ts`.
- `node-connector.ts`: Node-side always-on connector with reconnect backoff and
  per-link `FabricSession` demultiplexing.
- `envelope-pipe.ts`: the `EnvelopePipe` contract both relayd transports
  satisfy, and the selection between them.
- `websocket-envelope-pipe.ts`: direct relayd WebSocket transport. Unchanged
  behaviour, the fallback, and the only transport in development and tests.
- `agent-envelope-pipe.ts`: fabric-agent IPC transport — locator discovery, the
  authentication frame, length-prefixed envelope and control-frame framing, and
  write backpressure.
- `relay-allocation.ts`: the per-pipe at-most-once guard that answers an agent's
  `relay-request` by asking the Fabric module for one allocation.

## Relay transport selection

Both the Node connector and the controller transport carry complete Fabric v3
envelopes through one `EnvelopePipe`: async `connect()`, `send(Uint8Array)`,
`close()`, and `onEnvelope`/`onClose` callbacks, plus the agent-only
`sendPathControl`, `sendRelayConfig`, and `sendRelayGrant` lanes. Routing,
`FabricSession`, flow control, and reconnect policy stay in the callers, so a
dropped pipe is indistinguishable from a dropped WebSocket: the Node
connector's reconnect backoff and the controller's `fireExit` path run exactly
as before.

A pipe also carries an optional path-negotiation channel: `sendPathControl`
hands one opaque payload for a named link to the local agent, and
`onPathControl` receives one from it. The payload is opaque here; it reaches
the peer inside that link's encrypted session as inner kind `path_control` and
only the two agents interpret it. The direct WebSocket pipe has no such channel
— its `sendPathControl` drops the payload and `onPathControl` is never called —
because a direct path only exists between agents. Losing a payload therefore
costs at most an optimization, and the link stays on the relayd path.

When a locator points at a live agent, the pipe is opened over loopback IPC
first. The locator path is `CRADLE_FABRIC_AGENT_LOCATOR` when set, otherwise
`<CRADLE_DATA_DIR>/fabric-agent/agent.json` — the same path a desktop or
headless supervisor starts the agent with, so no environment has to be injected
into the server. The locator is re-read for every attempt, so a restarted agent
on a new port needs no server restart; an absent locator means no agent is
expected, while an unreadable locator, a dead pid, or a failed `GET /healthz`
is reported once and costs only the agent hop. The agent is an optimization, never a dependency: it holds no Fabric
keys and only forwards headers this server already signed. The wire contract is
[`apps/relayd/protocol/README.md`](../../../../relayd/protocol/README.md) §
"Fabric agent IPC".

The choice is per connection attempt. The first frame carries a token plus the
base relay URL, role, and route identity; the agent appends the relayd path and
holds the upstream socket. After that every frame in both directions is one
complete v3 envelope (type byte `3`) or one path-control frame (type byte `1`),
capped at 1 MiB. Because there is no acknowledgement, a
connection that dies before the first envelope has been exchanged in either
direction is a setup failure: the same attempt continues over the direct
WebSocket, and the reason is logged at most once per minute. A close after
envelopes have flowed is an ordinary link death and is surfaced to the caller
exactly like a WebSocket close, with no retry inside the pipe.

A path-control frame encodes `{ "type": "path-message", "linkId": "...",
"payload": "<base64url>" }` in UTF-8 JSON. `linkId` names the Fabric link the
payload belongs to: the Node connector routes it into that link's
`FabricSession` only, and a controller pipe requires it to match the link it
authenticated. Unknown frame types, a mismatched JSON length, broken JSON, a
missing `linkId`, or a payload outside 1..8192 bytes close the pipe as a
protocol error, the same way relayd refuses envelopes it cannot parse. That is
the framing contract only: a path *message* the agent cannot interpret is its
own concern and never fails a link there. A frame naming a link whose session
is not open yet is dropped with one debug log per link, because the peer's
agent may legitimately speak before the session exists and path negotiation is
optional.

### Peer-relay control messages

Four messages share that lane, distinguished by `type`.

```json
{ "type": "relay-config", "enabled": true, "relayPublicKey": "<base64url>",
  "caps": { "durationSeconds": 7200, "byteCap": 10737418240,
            "maxBytesPerSecond": 8388608, "maxAllocations": 8 } }

{ "type": "relay-grant", "linkId": "...", "grant": "<base64url>",
  "endpoints": ["203.0.113.7:8787"] }

{ "type": "relay-request", "linkId": "..." }

{ "type": "relay-status", "nodeId": "...", "uptimeSeconds": 42,
  "active": 1, "expired": 2, "rejected": 3, "bytesForwarded": 65536,
  "datagramsForwarded": 32, "datagramsDropped": 5,
  "allocations": [{ "allocationId": "...", "fabricId": "...", "linkId": "...",
                    "bytes": 65536, "forwarded": 32, "throttled": 5,
                    "byteCap": 10737418240, "maxBytesPerSecond": 8388608,
                    "expiresAt": 1764007200 }] }
```

`relay-config` is pushed once per agent-carried pipe while the Node volunteers,
with the key relayd signs allocations with and the donor's own caps.
`relay-grant` carries one relayd-minted allocation for a named link.
`EnvelopePipe.sendRelayConfig`, `sendRelayGrant`, and the answering flow for
`relay-request` are advisory in the same way as path payloads: a direct
WebSocket pipe drops them, a pipe that has not connected yet drops them, and a
settled or closed pipe drops them. Losing any of them costs a relayed path,
never a link.

`relay-request` is the one relay control message the agent may send. The pipe
validates it — `linkId` must be a non-empty string, and on a controller pipe it
must be the link that pipe authenticated — then calls
`EnvelopePipeCallbacks.onRelayRequest`. The controller transport is the only
subscriber, because only the controller's agent starts the race: it asks
`PeerRelayAllocator`, which enforces the at-most-once rule for the pipe
lifetime, and answers `relay-grant` on the same pipe. A Node pipe has no
subscriber and drops the request, which is also what a caller that cannot
allocate does.

An inbound `relay-config` or `relay-grant` is out of contract — only the agent
has a handler for them — but harmless: the pipe ignores the message (one debug
log per type per pipe) and keeps the link. Any other unrecognised `type`, and a
`relay-request` without a usable `linkId`, remains a framing defect and closes
the pipe, as above.

`relay-status` is the donor agent's accounting report and the only message here
that describes the donor rather than a link. It reaches
`EnvelopePipeCallbacks.onRelayStatus`, which the Node connector forwards to
`modules/fabric` as the latest snapshot behind `GET /fabric/relay`, and it
bypasses the controller pipe's single-link check for that reason. Every counter
must be a non-negative integer: a frame that fails that test is ignored once per
pipe like an out-of-contract type, because a lost accounting frame may never
cost a link. The donor reports once as soon as `relay-config` enables it and
every 15 seconds after that, so a `relay-status` that stops arriving is itself
the signal that the donation ended.

### Relay allocation limits

Allocation is bounded twice, and both counters are memory-only:

| Limit | Value | Owner |
| --- | --- | --- |
| Allocations per link | 1 | `PeerRelayAllocator`, recreated per pipe. A repeated request for the same link is a skip with reason `duplicate`. |
| Allocations per window | 8 in 60 seconds, successes only | `modules/fabric` service, per process, across every pipe and donor. |

A skip is logged at debug with its reason (`duplicate`, `no-candidate`,
`rate-limited`, `rejected`, `invalid-response`); only a granted allocation
produces a frame. Nothing here retries: the contract allows one attempt inside
the race window, and a link without an allocation stays on the relayd path.

The optional `transport` field on `RelayControllerPerformanceSnapshot`, and the
matching `transport` log field on the Node connector, report which hop is
carrying the connection. They are diagnostic only; no behaviour branches on
them.

## Runtime Tunnel

The controller side opens a local listener on `127.0.0.1:<port>` and returns
`localBaseUrl` to the Fabric module. The upstream gateway at
`/nodes/:nodeId/upstream/*` then forwards HTTP bytes into that local socket;
they become encrypted `stream_data` frames over relayd and exit on the Node
side as a TCP connection to the Node Cradle Server's own local HTTP port.

Fabric Session v2 negotiates one AEAD and one compression mode during its hello
exchange. AES-256-GCM with no compression is the portable baseline for native
clients. Server peers also advertise XChaCha20-Poly1305 and Zstandard; the Node
selects them only when the Controller offered them. The stream protocol uses
64 KiB maximum uncompressed chunks. With Zstandard selected, chunks of at least
1 KiB are compressed independently at level 1 only when the result is at least
64 bytes smaller. Both cipher choices are authenticated end to end and opaque
to relayd. The byte-level contract is
[`apps/relayd/protocol`](../../../../relayd/protocol/README.md).

Native Zstandard requires Node.js 22.15.0 or newer. Server bootstrap validates
that both compression and decompression APIs exist and reports the current and
minimum Node versions if the runtime is unsupported; package metadata enforces
the same minimum for development and standalone server installs.

Each stream starts with a 512 KiB unacknowledged credit window. Send-side credit
(`peerAckedBytes` / `bytesInFlight`) and receive-side progress
(`appliedBytes` / `ackedToPeerBytes`) are tracked separately on each stream —
HTTP request and response share one `streamId` and must not corrupt each
other's windows. After sustained successful application acknowledgements, the
sender may grow its bounded window up to 8 MiB. The receiver only emits
cumulative `stream_ack` frames after the local transport has applied the bytes
(TCP write success), typically every 256 KiB, so a slow consumer cannot inflate
the peer's send window. A separate 16 MiB connection-wide cap bounds the sum
of all streams' in-flight data, so concurrent transfers cannot multiply the
per-stream maximum without limit. FabricSession serves ready streams round-robin,
and relayd backpressures a saturated peer queue instead of disconnecting it;
control frames retain reserved capacity and priority. A local stream close is
deferred until every byte already accepted from the local socket has been framed;
later acknowledgements release credit and resume that drain. `stream_close`
shares the stream's ordered data lane, and relayd preserves same-stream arrival
order even for older clients that label close as control. Unrelated control
traffic can still bypass bulk data on other streams.

## Performance checkpoints and benchmark

`RelayControllerTransportHandle.getPerformanceSnapshot()` records a bounded,
in-memory timeline for each controller link: connection attempt start,
WebSocket open, encrypted handshake ready, local listener ready, and the
open/first-request-byte/first-response-byte/close timestamps for recent
streams. It retains no HTTP path, header, or payload bytes.

Run the reproducible V2 before/after model with:

    pnpm --filter @cradle/server benchmark:relay

It prints a named Run, Markdown table, and machine-readable JSON for codec
bytes, FIFO-versus-priority scheduling, and bounded-window behavior at several
RTTs. Run `pnpm --filter @cradle/server benchmark:relay:runtime` for endpoint
codec CPU throughput and deterministic bandwidth/RTT/jitter/loss scenarios.

## Validation

Focused validation:

    pnpm --filter @cradle/server exec vitest run tests/relay-transport --reporter=dot
