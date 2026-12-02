# Cradle Fabric Protocol

This directory is the language-neutral contract for relayd clients. The JSON
Schema defines signed control-plane documents. This document defines enrollment
behavior and the binary data plane used by native Controllers and Cradle Nodes.

| Layer | Version | Owner | Visibility |
| --- | --- | --- | --- |
| Membership documents | 1 | [`fabric-v1.json`](./fabric-v1.json) | Relayd validates signed JSON and stores public metadata. |
| Fabric envelope | 3 | [`internal/relay`](../internal/relay) | Relayd reads route, kind, priority, sequence, and lengths. |
| Fabric Session | 2 | [`apps/server/src/modules/relay-transport`](../../server/src/modules/relay-transport) | Only the Node and Controller read inner frames and application bytes. |

All integers in binary frames are unsigned and big-endian. Strings are UTF-8.
Public keys and signatures in JSON are standard padded Base64. Hashes used as
delivery-secret verifiers are unpadded Base64URL.

Signed JSON uses UTF-8, no insignificant whitespace, and the field order below.
Optional fields are omitted rather than encoded as `null`. Strings use
ECMAScript `JSON.stringify` escaping: quote, backslash, and U+0000 through
U+001F are escaped; all other Unicode scalar values, including U+2028 and
U+2029, are emitted as UTF-8. Certificate scopes and join-request capabilities
are sorted by Unicode code point before signing.

| Document | Signed field order |
| --- | --- |
| Certificate | `version`, `fabricId`, `subjectKind`, `subjectId`, `identityPubkey`, `encryptionPubkey`, optional `nodeId`, `scopes`, `issuedAt`, optional `expiresAt`, `nonce`, `issuerPubkey` |
| Join request | `requestId`, `fabricId`, `subjectKind`, `subjectId`, `identityPubkey`, `encryptionPubkey`, `displayName`, `platform`, `version`, `capabilities`, `deliverySecretHash`, `issuedAt`, `expiresAt` |
| Request proof | `pubkey`, `method`, `path`, `issuedAt`, `nonce` |

The signature is Ed25519 over those exact JSON bytes and is appended afterward
as the `signature` field. Implementations must not rely on a general-purpose
JSON encoder preserving declaration or dictionary order.

## Device enrollment

A joining device generates an Ed25519 identity key, an X25519 encryption key,
and a random delivery secret locally. It sends a signed `joinRequest` to `POST
/v1/join-requests`; relayd stores only `SHA-256(deliverySecret)`.

The request `subjectKind` determines approval:

| Subject | Owner approval | Durable result |
| --- | --- | --- |
| `node` | `nodeCertificate` plus a companion `controllerCertificate` | Node principal, Controller principal, Node directory record, and personal-device grants. |
| `controller` | One `controllerCertificate` plus at least one explicit Node grant | Controller principal and only the submitted grants; no Node record is created. |

For a Controller-only device, the certificate omits `nodeId`: it identifies a
Controller in the Fabric rather than binding that identity to one Node. The
owner submits one or more per-Node grants using only `view`, `control`, or
`approve`; at least one grant must include `control`, and Controller-only
enrollment rejects `admin`. Certificate scopes must equal the union of the
submitted grant scopes. Relayd verifies that every target Node exists in the
same Fabric, rejects duplicate grants, and commits the certificate and all
grants atomically.

The joining device polls `GET /v1/join-requests/{requestId}?secret=...`.
Pending and rejected responses disclose no certificate. An approved Node gets
both certificates; an approved Controller gets only `controllerCertificate`.
Repeating an identical approval or polling after a lost response is
idempotent. Reusing the request id with different signed content or approving
it with different certificate keys fails closed.

An owner may revoke a non-admin Controller with `DELETE
/v1/fabrics/{fabricId}/controllers/{controllerId}`. Relayd durably rejects that
principal, revokes all of its Node grants in the same transaction, and closes
every live link for it. Repeating the same revocation is idempotent. Admin
companion Controllers are removed only with their Node lifecycle.

## Request authentication

Authenticated directory requests send two headers:

- `X-Cradle-Fabric-Certificate`: unpadded Base64URL of the certificate JSON.
- `X-Cradle-Fabric-Proof`: unpadded Base64URL of a `requestProof` JSON value.

The proof signs canonical JSON containing `pubkey`, uppercase HTTP `method`,
path without query, Unix-seconds `issuedAt`, and a unique `nonce`. Relayd binds
the proof to the certificate identity key, rejects stale timestamps, and
rejects nonce replay. Owner operations omit the certificate header and sign the
proof with the Fabric owner key.

## Opening a Controller link

The Controller lists its granted Nodes, then sends authenticated `POST
/v1/nodes/{nodeId}/links`. The response contains a transient `linkId` and the
owner-signed Node certificate. The Controller connects to `GET
/v1/ws/controllers/{linkId}` with a fresh certificate and proof header pair.
The Node holds the separate long-lived `GET /v1/ws/nodes` connection.

### Link lifetime

A link has two deadlines, and only one of them is armed at a time.

| State | Deadline | Starts on | Fires when |
| --- | --- | --- | --- |
| Unclaimed | Claim deadline, 30 seconds | `POST /v1/nodes/{nodeId}/links` | The Controller never connects, or disconnects and does not reclaim the link. |
| Claimed | Idle window, 5 minutes | The Controller attaching to `GET /v1/ws/controllers/{linkId}` | No envelope travels in either direction for the whole window. |

Claiming a link replaces its claim deadline with the idle window, so an active
session is never expired by a fixed wall-clock limit. Every valid envelope
forwarded in either direction restarts the idle window. When a Controller
disconnects, the link stays minted and returns to the claim deadline, so a
reconnecting Controller can reclaim it without a new `POST` until that deadline
passes.

When a deadline fires, relayd drops the link the same way a revocation drops
it: the Controller socket, if one is attached, closes with `1008` and reason
`fabric_link_expired`, and the Node receives a `relay_peer_closed` envelope
carrying the same reason. An unclaimed expiry is reported too, so the Node can
discard the `link_open` control envelope the directory already sent for it. A
later Controller connection for that `linkId` is rejected with `1008` because
the link no longer exists.

Relayd reports the end of a link as a `LinkClosed` metric reason: `revoked`,
`claim_expired`, `idle_expired`, `node_removed`, or `node_disconnected`. Both
deadlines are set on `FabricHubConfig`; zero selects the defaults above and a
negative value is rejected.

Each WebSocket binary message contains one Fabric v3 envelope. Its 24-byte
header is followed by `fabricId`, `nodeId`, `linkId`, optional `streamId`, and
payload bytes:

| Offset | Bytes | Field |
| --- | ---: | --- |
| 0 | 1 | Version, always `3`. |
| 1 | 1 | Kind: `1` link open, `2` link ready, `3` data, `4` peer closed, `5` relay error, `6` path switch. |
| 2 | 1 | Priority: `1` control or `2` data. |
| 3 | 1 | Reserved, zero. |
| 4 | 2 | Fabric id byte length. |
| 6 | 2 | Node id byte length. |
| 8 | 2 | Link id byte length. |
| 10 | 2 | Stream id byte length. |
| 12 | 4 | Envelope sequence. |
| 16 | 4 | Acknowledgement field. |
| 20 | 4 | Payload byte length. |

Relayd validates these fields and routes the payload without decrypting it.

## Fabric Session v2 handshake

The Controller initiates the session with a plaintext 40-byte `hello` inner
frame. The Node returns one plaintext `hello` selection. Both hellos are inside
Fabric `relay_data_frame` envelopes.

| Offset | Bytes | Field |
| --- | ---: | --- |
| 0 | 1 | Inner kind, `1` for hello. |
| 1 | 1 | Session version, always `2`. |
| 2 | 1 | Flags: bit 0 is `selection`; all other bits are zero. |
| 3 | 1 | Cipher bit mask: bit 0 AES-256-GCM, bit 1 XChaCha20-Poly1305. |
| 4 | 1 | Compression bit mask: bit 0 Zstandard, bit 1 none. |
| 5 | 3 | Reserved, zero. |
| 8 | 32 | Raw X25519 public key. |

The Controller offer has `selection = 0` and may set multiple capability bits.
The Node selection has `selection = 1` and must set exactly one cipher bit and
one compression bit. A peer must reject an unsupported version, malformed mask,
unexpected offer/selection role, certificate-key mismatch, or empty
intersection. AES-256-GCM plus no compression is the portable baseline for
CryptoKit clients. Zstandard and XChaCha are optional and may be selected only
when both peers advertise them.

## Keys and encrypted frames

Both peers compute X25519 ECDH with the certificate-bound public keys. They
derive two 32-byte traffic keys with HKDF-SHA512:

```text
salt = UTF8(fabricId) || 0x00 || UTF8(linkId)
info = UTF8("cradle/fabric/session/v1/node-send")
info = UTF8("cradle/fabric/session/v1/controller-send")
```

The Node encrypts with `node-send`; the Controller decrypts with that key. The
reverse direction uses `controller-send`. No additional authenticated data is
used.

AES-256-GCM payloads are `12-byte nonce || ciphertext || 16-byte tag`; nonce
bit 7 is cleared. XChaCha20-Poly1305 payloads are `24-byte nonce || ciphertext
|| 16-byte tag`; nonce bit 7 is set. The receiver must reject a payload whose
marker does not match the negotiated cipher. Every frame uses a fresh random
nonce.

Encrypted inner frames use these layouts:

| Kind | Code | Header and body |
| --- | ---: | --- |
| Stream open | 2 | `streamIdLength:u16`, `reasonLength:u16 = 0`, `streamId` |
| Raw stream data | 3 | `streamIdLength:u16`, `streamByteOffset:u32`, `streamId`, `data` |
| Stream acknowledgement | 4 | `streamIdLength:u16`, `ackedBytes:u32`, `streamId` |
| Stream close | 5 | `streamIdLength:u16`, `reasonLength:u16`, `streamId`, optional `reason` |
| Zstandard stream data | 7 | `streamIdLength:u16`, `streamByteOffset:u32`, `uncompressedBytes:u32`, `streamId`, compressed data |
| Path control | 6 | `payloadLength:u16`, opaque agent-to-agent payload |

Each row starts with its one-byte kind code. `streamByteOffset` and
`ackedBytes` are cumulative uncompressed-byte positions, not frame counters.
The outer Fabric envelope `streamId` must match the encrypted inner `streamId`;
it exists only so relayd can schedule streams fairly without seeing content.

After the hello exchange, all inner frames are encrypted. Stream data is split
into at most 64 KiB of uncompressed bytes. A session negotiated as `none` must
never send the Zstandard stream-data code. A session negotiated as `zstd` may
still send raw chunks when they are small or compression would not save at
least 64 bytes. Receivers enforce declared output lengths before decompression.

## Application transport

After the session is ready, the Controller opens each stream as one byte-stream
connection to the Node's loopback Cradle Server. The first Controller bytes must
be a valid HTTP/1.0 or HTTP/1.1 request, with the complete header ending within
64 KiB. The Node removes any caller-supplied relay-auth header, injects its own
local tunnel credential, and uses connection-close semantics for ordinary HTTP
requests. Response bytes, including streaming response bodies, return on the
same Fabric stream.

The Controller therefore never stores or sends a Cradle Server HTTP
authentication token and does not need its URL or LAN address. It owns stream
IDs, opens one stream per HTTP connection, and sends `stream_close` when the
connection ends.

The Node closes its local TCP connection when it receives `stream_close`; a
local TCP close produces the reciprocal frame.

Flow control is cumulative per stream. Each direction starts with 512 KiB of
credit, acknowledges bytes only after its local consumer applies them, and may
grow to 8 MiB. Total unacknowledged data across the link is capped at 16 MiB.
Mutations and streams are never replayed automatically after link failure.

## Fabric agent IPC

A Cradle Server may delegate its envelope carriage to a local fabric-agent
process instead of dialing relayd WebSockets itself. The agent is a
byte-transparent pipe: it never inspects payloads beyond the cleartext v3
header and holds no Fabric key material. This section is the contract between
the server and the agent; it is independent of how the agent reaches the
network (in the initial version it bridges to relayd WebSockets, later
versions add direct and peer-relayed paths behind the same IPC).

The same rule as everywhere else applies: the agent is an optimization, never
a dependency. If it is missing, unreachable, or refuses the token, the Cradle
Server keeps using relayd WebSockets directly.

### Transport and discovery

The agent listens on `127.0.0.1` at an ephemeral TCP port shared by IPC and
health checks. On startup it writes a locator file to its state directory:

```json
{ "version": 1, "port": 54321, "tokenFile": "ipc-token", "pid": 12345 }
```

The locator is written atomically with mode 0600, and the token it names is a
separate mode-0600 file holding a random 32-byte base64url secret. The agent
never accepts tokens, ports, or relay URLs from its command line. A clean exit
removes the locator, so a stale locator always means "process died badly".

The supervisor passes two environment variables:

| Variable | Consumer | Meaning |
| --- | --- | --- |
| `CRADLE_FABRIC_AGENT_STATE_DIR` | agent | Directory for `agent.json` and `ipc-token`. |
| `CRADLE_FABRIC_AGENT_LOCATOR` | Cradle Server | Absolute path of the `agent.json` to read. |

The Cradle Server re-reads the locator for every connection attempt, so an
agent restart on a new port needs no server restart. Windows note: named pipes
are not used because Node.js and Go unix-socket implementations do not
interoperate there.

### Connection shape

Topology mirrors the relayd WebSocket layout so that lifecycle semantics port
unchanged:

- Node role: one long-lived IPC connection multiplexing every link, demuxed
  by envelope `linkId` — exactly like the `/v1/ws/nodes` socket.
- Controller role: one IPC connection per link — exactly like
  `/v1/ws/controllers/{linkId}`.

### Authentication frame

The first frame on each connection is a length-prefixed UTF-8 JSON object, not
a v3 envelope:

```json
{
  "version": 1,
  "token": "<ipc-token>",
  "role": "node" | "controller",
  "relayUrl": "http://relay.example:8787",
  "fabricId": "...",
  "nodeId": "...",
  "linkId": "... (controller role only)",
  "headers": { "X-Cradle-Fabric-Certificate": "...", "X-Cradle-Fabric-Proof": "..." }
}
```

`relayUrl` is a base URL; the agent appends `/v1/ws/nodes` or
`/v1/ws/controllers/{linkId}` (path-escaped) after mapping `http`/`https` onto
`ws`/`wss`. `headers` carries the same certificate/proof pair the server would
send on the relayd WebSocket upgrade. These are short-lived request proofs,
not bearer secrets; the agent uses them once to establish the upstream
connection and does not persist them. The token is compared in constant time;
a wrong token closes the connection without a reply. A `node`-role connection
requires `fabricId` and `nodeId`; a `controller`-role connection additionally
requires `linkId`. An unsupported `version` or a missing field closes the
connection without a reply, because the server treats any pre-frame close as
"agent unavailable" and falls back.

### Framing

After the authentication frame, every frame in either direction is:

| Bytes | Field |
| ---: | --- |
| 4 | Payload byte length, unsigned big-endian. Maximum `1 << 20` (1 MiB), matching the relay frame cap; larger frames close the connection. |
| n | One complete Fabric v3 envelope, unmodified. |

Envelopes are self-describing (`fabricId`, `nodeId`, `linkId`, `streamId`,
`priority`, `kind` in cleartext), so the agent schedules and routes exactly
like relayd's hub without decrypting: bounded queues with
backpressure-instead-of-disconnect, control-priority reserved capacity,
per-stream round-robin dequeuing, and stream-close that must not overtake
queued data of its own stream. Queue bounds are 64 envelopes / 4 MiB per
connection, and saturation blocks the reader instead of dropping frames.

An envelope that fails v3 parsing, or whose route contradicts the
authenticated role (`fabricId`/`nodeId` mismatch on a node pipe, `linkId`
mismatch on a controller pipe), closes the connection: relayd applies the same
rule, and silent drops would hide routing defects.

### Failure semantics

The IPC connection is the link: when the agent's upstream connection to relayd
dies, the agent closes the corresponding IPC connection, and vice versa. There
is no reconnect, resume, replay, or close-reason frame inside the pipe —
identical failure semantics to the relayd WebSocket it replaces, including the
"no automatic replay after link failure" contract above. Setup failures before
the first envelope are surfaced by connection refusal or immediate close and
are retryable by the client.

### Health and supervision

The agent answers a bare `GET /healthz` probe on the same loopback port: a
connection whose first four bytes are `GET ` receives
`HTTP/1.1 200 OK`, `content-length: 2`, `connection: close`, then `ok`, instead
of being read as IPC. Supervisors restart the agent with backoff; a restarting
agent drops every link pipe, and clients fall back per their own policy.

## Direct paths

A link's envelopes may travel over a direct QUIC connection instead of the
relayd WebSocket when both endpoints can reach each other over UDP. relayd
stays authoritative for link issuance and revocation, and the Fabric Session v2
handshake is bit-identical on every path: the `linkId` remains the HKDF salt,
and no path decision changes ciphertext.

Path selection happens once, before any stream data flows. Agents negotiate
with each other; the Cradle Servers only carry their messages, because the
agents hold no keys.

### Envelope kind 6, path switch

Kind `6` is a control-priority envelope whose payload is UTF-8 JSON:

```json
{ "version": 1, "switchingFromSeq": 1024 }
```

An agent sends it over the path it is leaving, at the sequence number it is
leaving from, and then sends every later envelope over the new path. A
receiving agent must not forward this envelope to its Cradle Server. It must
buffer envelopes that arrive on the new path until the barrier arrives on the
old path, then release them in order. Because the old path preserves order,
this makes the switch lossless and keeps the session's strict byte ordering
intact without any replay or deduplication machinery.

relayd forwards kind `6` like any other envelope: it validates the header and
routes it by `linkId`, and never inspects the payload.

Buffering on the new path is bounded at 64 envelopes or 4 MiB. A receiver that
reaches the bound is not merely slow: the barrier is written immediately behind
the switch point, so a link still waiting for it at that point has an old path
that died before the barrier crossed. It fails the link closed instead of
buffering further, because the session tolerates no loss and there is nothing to
resume from.

### Keeping the old path alive

After a switch the relayd WebSocket carries no data, and relayd expires a
claimed link that sees no envelope in either direction for `LinkIdleTimeout`
(five minutes by default). The agent therefore refreshes the path it left: while
a link's envelopes travel over the direct path, and the relayd socket has been
idle for one minute, it sends one control-priority kind `6` envelope whose
payload is `{"version":1,"keepalive":true}`.

A keepalive is a liveness signal for relayd, not a path probe. A receiving agent
consumes it: it is not a switch barrier, it never reaches the Cradle Server, and
it does not disturb the switch state in either direction. The interval is far
shorter than the shortest idle window an operator can configure in practice, so
a healthy direct-path link is never revoked mid-conversation.

### Agent path control over IPC

Inside the established agent IPC connection (see "Fabric agent IPC"), a frame
whose first body byte is `1` instead of the v3 version byte `3` is a path
control frame:

| Offset | Bytes | Field |
| --- | ---: | --- |
| 0 | 1 | Frame type, `1` for path control. |
| 1 | 2 | JSON byte length. |
| 3 | n | UTF-8 JSON `{ "type": "path-message", "linkId": "...", "payload": "<base64url>" }`. |

Both sides send these frames only after authentication succeeded. `linkId`
names the Fabric link the payload belongs to; it is required on a node pipe,
which multiplexes every link, and must match the authenticated link on a
controller pipe. The Cradle Server relays each payload verbatim through that
link's encrypted session as inner kind `6`; the peer's Cradle Server relays it
to its own agent the same way, addressed to the same `linkId`.

Framing defects are protocol errors and close the connection, like any other
malformed frame. A path *message* the agent cannot interpret is different: the
agent must ignore it and keep the link on the relayd path.

### Path messages

Payloads carried by inner kind `6` are UTF-8 JSON, at most 8 KiB:

```json
{
  "version": 1,
  "type": "offer" | "accept" | "decline",
  "natClass": "easy" | "hard" | "unknown",
  "quicKey": "<base64url Ed25519 public key>",
  "candidates": [{ "kind": "lan" | "stun" | "ipv6", "addr": "1.2.3.4:5678" }],
  "switchFromSeq": 1024
}
```

The Controller's agent sends `offer` with its candidates and QUIC key once the
session is ready. The Node's agent answers `accept` while it starts punching,
or `decline` when it has no usable candidate or is not permitted to use UDP.
`switchFromSeq` appears on `offer`/`accept` and is only advisory: the sender of
a direction decides its own switch point, because each direction numbers its
own envelopes.

`offer` and `accept` may also carry `"relay": { "grant": "...",
"endpoints": ["..."] }`, which is how the controller's agent hands the node's
agent the allocation it obtained; both sides then bind the same grant and run
the lane against the donor's endpoint instead of a punched address.

`quicKey` is the agent's Ed25519 key for the QUIC handshake, generated per
agent process. It is delivered only inside an already end-to-end-encrypted
session frame, so pinning the QUIC certificate to it is as strong as the
session that carried it. This replaces the X25519-to-Ed25519 birational
conversion considered in the design notes: no new PKI, no conversion edge
cases, and the same authenticated-exchange guarantee.

Candidates never reach relayd. Only the two agents and their Cradle Servers
see them.

### QUIC profile

- One QUIC connection per link: a single bidirectional stream carrying
  length-prefixed v3 envelopes, preserving the ordering the session requires.
- TLS 1.3 with a self-signed certificate whose public key must equal the
  peer's `quicKey`; ALPN `cradle-fabric/1`. A certificate that does not match
  aborts the path, never the link.
- No 0-RTT. quic-go connection migration stays enabled for network changes
  inside a live link.
- Path death after a successful switch is a link death: the link fails closed
  under the existing no-replay contract. Re-establishment races all paths
  again.

### STUN

relayd answers RFC 5389 binding requests on a UDP listener, by default on the
same port number as its HTTP listener so clients can derive it from
`relayUrl`. The agent uses it to learn its public mapping and to classify
whether that mapping varies by destination (easy versus hard NAT). No
candidate or mapping is published to the relayd directory in this milestone.

## Peer relays

When two endpoints cannot punch a direct path, a third Node of the same Fabric
may forward their UDP datagrams. The volunteer never sees plaintext: it
forwards QUIC datagrams between two source-pinned addresses and nothing else.

Volunteering is donor-owned. The donor decides whether it relays at all and
what it is willing to spend; relayd only distributes the capability, and the
donor's agent enforces its own limits regardless of what the grant asked for.

### Authority

relayd signs allocations with an Ed25519 key generated at startup (or loaded
from a configured seed) whose public key is published at `GET /v1/relay-key`:

```json
{ "algorithm": "ed25519", "publicKey": "<base64url>", "issuedAt": 1764000000 }
```

The key is not an identity root: it authorizes "this allocation is one relayd
minted", nothing more. A donor agent refuses grants it cannot verify and keeps
relaying nothing. Without a configured seed the key lasts for one process
lifetime only, so a deployment whose donors pin the key across restarts must
supply one.

### Registering and discovering a donor

An owner-scoped `POST /v1/nodes/{nodeId}/relay-capacity` with the usual
certificate and proof headers records:

```json
{ "enabled": true, "endpoints": ["203.0.113.7:8787"], "byteCap": 10737418240,
  "durationSeconds": 7200, "maxBytesPerSecond": 8388608, "maxAllocations": 8 }
```

`GET` on the same path returns the stored configuration, and repeating the same
`POST` replaces it idempotently. `DELETE` disables volunteering while keeping
the caps the donor already chose, so re-enabling is one `POST` away; it is
idempotent too. Registration requires positive `byteCap`, `durationSeconds`,
and `maxBytesPerSecond`, `maxAllocations` from 1 to 64, and, while `enabled`,
at least one endpoint whose port is 1 through 65535.

Every node directory record carries `relay: { enabled, endpoints }`. The field
is always present, `enabled` is false for a Node that never volunteered, and
`endpoints` is empty unless the Node is currently offering them. Caps stay
private to the donor and relayd.

### Allocating

A Controller with `control` grant asks relayd for one allocation:

```
POST /v1/nodes/{relayNodeId}/relay-allocations
{ "fabricId": "...", "linkId": "...", "targetNodeId": "..." }
```

relayd verifies the requester's grant on the relay node, that requester and
target are members of the same Fabric, and that the donor is volunteering; it
then returns the donor's endpoints plus one signed grant:

```json
{ "grant": "<base64url of canonical JSON || signature>",
  "endpoints": ["203.0.113.7:8787"] }
```

Grant fields, in canonical JSON order:
`v, allocationId, fabricId, linkId, relayNodeId, requesterNodeId,
targetNodeId, expiresAt, byteCap, durationSeconds, maxBytesPerSecond`.

`allocationId` is random per allocation and never derived from `linkId`, so a
network observer cannot correlate links over time. relayd records the
allocation against the donor's caps and rejects requests beyond
`maxAllocations`.

The `grant` value is one unpadded Base64URL blob: the canonical JSON object
followed immediately by the 64-byte Ed25519 signature over those exact bytes. A
verifier parses the JSON prefix with a decoder that reports the offset just past
its last token and treats every remaining byte as the signature; the object has
no trailing whitespace.

An allocation expires `durationSeconds` after it is minted. relayd keeps them
in memory only: a restart forgets every live allocation, which fails those
paths closed instead of stranding donor capacity, and an expired allocation
frees its slot against `maxAllocations` immediately.

Rejections are `{"error": "<code>"}` with these stable codes:

| Code | Meaning |
| --- | --- |
| `relay_unavailable` | This relayd serves no relay allocation surface. |
| `relay_capacity_invalid` | The capacity document is not a valid offer. |
| `relay_node_not_found` | The addressed relay Node does not exist. |
| `relay_allocation_invalid` | `fabricId`, `linkId`, or `targetNodeId` is missing. |
| `relay_fabric_mismatch` | `fabricId` is not the Fabric that owns the relay Node. |
| `relay_control_grant_required` | The caller holds no active `control` grant on the relay Node. |
| `relay_target_not_found` | The target Node is not in the same Fabric. |
| `relay_node_not_volunteering` | The donor is not currently volunteering. |
| `relay_capacity_exhausted` | The donor already holds `maxAllocations` live allocations. |

Certificate and proof failures keep the responses defined under "Request
authentication", so a revoked Controller is rejected as ordinary access
denial.

### Binding over UDP

A grantholder opens a UDP socket toward a donor endpoint and sends a bind
request. Control datagrams start with `0xFF`; every other datagram is data and
is forwarded verbatim, which is what keeps QUIC and STUN distinguishable on
one socket.

```
0xFF || {"type":"bind","slot":"requester"|"target","grant":"<base64url>","nonce":"<base64url>"}
```

The donor verifies the grant signature, expiry, that `relayNodeId` is itself,
and that the slot is free; it then pins the slot to the datagram's source
address and answers:

```
0xFF || {"type":"bind-ok","allocationId":"...","slot":"...","expiresAt":1764007200}
0xFF || {"type":"bind-fail","reason":"expired"|"unknown_grant"|"caps_exceeded"|"slot_taken"}
```

Once both slots are bound the donor forwards every non-control datagram
between them, source-pinned and symmetric. Unknown sources get no answer and no
forwarding. A repeated bind from the same source is idempotent; a different
source for a bound slot fails with `slot_taken`.

### Limits

Per allocation the donor enforces its own `durationSeconds`, `byteCap`, and
`maxBytesPerSecond`, taking the smaller of its configuration and the grant.
Exceeding any of them expires that allocation silently: both endpoints stop
receiving forwarded datagrams and fail closed exactly like a dead path.
Nothing is billed and nothing is exact across an agent restart; counters are
memory-only, which the donor-facing copy must say.

### Control messages between Cradle Server and agent

Donor configuration, allocation grants, the agent's requests, and its
accounting report reach the agent over the same IPC path-control frame
(`type:u8 = 1`, `u16` JSON length) that carries path messages, distinguished by
their `type` field. They all stay local to one machine; none of them ever enters
the Fabric session.

| Type | Direction | Purpose |
| --- | --- | --- |
| `relay-config` | Server → agent | Volunteer posture, the key grants are verified with, and the donor's caps. |
| `relay-grant` | Server → agent | One allocation for one link, with the donor endpoints to bind. |
| `relay-request` | Agent → server | "This link has no direct path; I want an allocation." |
| `relay-status` | Agent → server | What the donor role is forwarding, every 15 seconds and once on enable. |

```json
{ "type": "relay-config", "enabled": true,
  "relayPublicKey": "<base64url>",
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

`relay-config` tells a donor agent whether it volunteers, with which key it
verifies grants, and what it may spend. `relay-grant` hands one side of a
link its allocation. Both are advisory: an agent that never receives them
simply never relays and never uses a relayed path.

`relay-status` is the donor's own accounting, and the only statement about
donated bytes anywhere in the system: relayd counts allocations, the Cradle
Server counts requests, and neither sees a forwarded datagram. It is emitted
once as soon as `relay-config` enables the role — so a fresh volunteer is
visible without waiting for a tick — then every 15 seconds until the role
stops. `uptimeSeconds` counts from the enabling frame, `active` counts
allocations holding at least one bound slot, `expired` and `rejected` count
retired allocations and refused binds, `bytesForwarded` counts data bytes a
bound peer sent (including bytes a rate cap then dropped), and
`datagramsDropped` counts the ones the rate bucket dropped. The per-allocation
list follows the donor's own allocation snapshots, sorted by id and bounded.
All counters are memory-only and reset with the donor role. The Cradle Server
keeps the latest frame only, marks it stale after three missed intervals, and
reports it as `accounting` from `GET /fabric/relay`.

### Asking for an allocation

The agent does not hold Fabric keys, so it cannot ask relayd for anything. When
a direct path fails inside the race window, the controller's agent sends one
local IPC control frame to its Cradle Server:

```json
{ "type": "relay-request", "linkId": "..." }
```

The Cradle Server picks a volunteering relay from the node directory (never
itself, never the link's target), calls the allocation endpoint, and answers
with the `relay-grant` frame above. It may refuse; the agent then simply stays
on the relayd path. Requests are per link and are not retried automatically:
one attempt inside the race window, which is what keeps a donor's
`maxAllocations` from being consumed by a link that already has a direct path.

### Using a relayed path

Both endpoints bind, then run the same pinned-key QUIC lane as a direct path,
addressing the donor's endpoint as the peer. The allocation details travel
between them inside the encrypted session's path messages, so the grant is
never visible outside the two Cradle Servers' session. A relayed path ranks
below any direct path and above the relayd WebSocket: it is chosen when
punching failed and an allocation bound inside the same race window.

The bind must leave from the socket the lane's datagrams will leave from. The
donor pins a slot to the source address it observed and forwards nothing else,
so a bind and a handshake from two different ports describe two different
peers and the lane never comes up. An agent that gives each relayed lane its own
socket satisfies this by construction: it binds, then hands that same socket to
its QUIC transport for the handshake.
