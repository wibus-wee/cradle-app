# Fabric

Fabric owns Cradle's multi-Node control plane. Relayd stores directory and
authorization metadata, while Workspace, chat, terminal, provider, and file
bytes travel only through authenticated encrypted Node links.

| Area | Owner | Responsibility |
| --- | --- | --- |
| Membership and enrollment | [`service.ts`](./service.ts) | Persists one local Fabric membership, recovers pending Node enrollment, manages Node and Controller owner approval inboxes, and lists granted Nodes. |
| Signed protocol | [`protocol.ts`](./protocol.ts), [`directory-client.ts`](./directory-client.ts) | Signs membership documents and calls the versioned relayd directory API. |
| Peer-relay authority | [`service.ts`](./service.ts) | Reads relayd's allocation key, publishes donor capacity, and requests one allocation for a link. |
| Relay settings and accounting | [`service.ts`](./service.ts), [`relay-settings.ts`](./relay-settings.ts), [`relay-accounting.ts`](./relay-accounting.ts) | Owns the saved volunteer posture behind `GET`/`PATCH /fabric/relay` and keeps the latest donor snapshot the agent reported. |
| Controller links | [`node-link-manager.ts`](../relay-transport/node-link-manager.ts) | Opens one demand-driven encrypted tunnel to a selected Node and reuses it for upstream traffic. |
| Node connection | [`node-connector.ts`](../relay-transport/node-connector.ts) | Maintains the local Node's authenticated WebSocket and reconnects after relay or server interruption. |
| Local HTTP surface | [`index.ts`](./index.ts) | Exposes enrollment, managed Relay resource, and Node routes, then proxies HTTP/SSE traffic through a resolved Node link. |
| Relay authority | [`apps/relayd`](../../../../relayd) | Persists Fabrics, Nodes, grants, and join requests; publishes presence and routes opaque envelopes. |

## Enrollment and authorization

The first device creates the Fabric owner key and enrolls itself as both a Node
and a Controller. A joining device submits its own identity and encryption
keys. The owner approves that exact request and returns two owner-signed
certificates: a Node certificate for the persistent Node socket and a
Controller certificate for directory and link operations.

A Controller-only client submits the same self-signed join document with
`subjectKind: controller`. The owner approves explicit `view`, `control`, or
`approve` grants for one or more Nodes, including `control` on at least one
Node. The resulting Fabric-level Controller certificate omits `nodeId`; active
grants remain the only per-Node authorization boundary, and approval creates no
Node record. The complete cross-language contract is
[`apps/relayd/protocol`](../../../../relayd/protocol/README.md).

Controller certificates identify a device and its coarse Fabric capabilities.
Admin Controllers share one authoritative device directory; each Node summary
reports the calling Controller's actual grant scopes. Non-admin Controllers
discover only granted Nodes, and link opening checks an active `control` grant.
The target Node validates the owner signature, Fabric, and scope again before
accepting encrypted payloads.

Cancellation removes only the local pending membership and its Cradle-owned
identity keys. Relayd retains the short-lived join request until expiry. A
non-owner may leave locally; an owner cannot use that route because doing so
would orphan Fabric administration.

An owner can permanently remove any remote device with `DELETE
/nodes/:nodeId`. Relayd removes its Node and Controller identity, removes every
grant where it participates, and closes its live links. The route intentionally
has no generated CLI command because device removal is a destructive UI flow
with explicit confirmation.

An owner can remove one Node permission with `DELETE
/nodes/:nodeId/grants/:grantId`, or permanently revoke a non-admin Controller
and all of its Fabric permissions with `DELETE
/fabric/controllers/:controllerId`. Both operations close affected live links.
The Web access dialog keeps these meanings separate with a second confirmation
before whole-Controller revocation. Admin companion Controllers remain owned by
their Node and cannot be revoked through the Controller route.

## Peer relays

A Node may volunteer to forward another link's UDP datagrams when those peers
cannot punch a direct path. It never sees plaintext: the donor forwards QUIC
datagrams between two source-pinned addresses. relayd only distributes the
capability; the donor decides whether it relays and what it spends.

`service.ts` is the control-plane client for that contract, using the same
signed relayd requests as the directory calls:

| Function | Request | Authorization |
| --- | --- | --- |
| `fetchRelayKey({ refresh })` | `GET /v1/relay-key` | Controller certificate and proof; cached for five minutes per Relay URL and cleared whenever the membership changes. |
| `registerRelayCapacity({ enabled, endpoints, byteCap, durationSeconds, maxBytesPerSecond, maxAllocations })` | `POST /v1/nodes/{localNodeId}/relay-capacity` | Owner proof, no certificate header: the donor's spend is owner authority, so a Node without the owner key cannot volunteer. |
| `selectPeerRelay({ linkId, targetNodeId })` | `GET /v1/fabrics/{fabricId}/nodes` | Controller certificate and proof; returns the chosen donor id, or `null` when no Node volunteers. |
| `requestPeerRelayAllocation({ linkId, targetNodeId })` | select, then `POST /v1/nodes/{relayNodeId}/relay-allocations` | Controller certificate and proof; returns the signed grant plus the donor's endpoints, or a typed refusal. |
| `allocatePeerRelay({ relayNodeId, linkId, targetNodeId })` | `POST /v1/nodes/{relayNodeId}/relay-allocations` | Controller certificate and proof; the unguarded call for a caller that already chose its donor. |

`GET /fabric/relay-key` returns the cached key so an operator or the desktop
app can inspect it, and `?refresh=true` forces a re-read after a Relay restart
rotates it.

Node directory records carry an optional `relay: { enabled, endpoints }`
through the owning `NodeSummary` type. Caps never reach the directory. A
record whose `relay` value is malformed loses only that field, because a Node
is still a usable Node when its relay posture cannot be described.

### Volunteering

Volunteering is a server-local setting, not a client preference: the donor owns
the decision and the spend. It is one Fabric-owned document at
`<dataDir>/fabric/relay.json`, edited through `GET`/`PATCH /fabric/relay`.

The `CRADLE_FABRIC_RELAY_*` environment variables are the **initial default**,
read only while no document exists. That keeps a first run configurable without
a settings UI and a stale environment from overriding an operator's saved
choice after a restart.

| Variable | Default | Meaning |
| --- | --- | --- |
| `CRADLE_FABRIC_RELAY_VOLUNTEER` | `false` | Whether this Node offers relay capacity at all. |
| `CRADLE_FABRIC_RELAY_ENDPOINTS` | empty | Comma-separated `host:port` peers dial. Empty means not volunteering, because a server cannot discover its own reachable addresses. |
| `CRADLE_FABRIC_RELAY_BYTE_CAP` | 10 GiB | Bytes one donation may forward. |
| `CRADLE_FABRIC_RELAY_DURATION_SECONDS` | 7200 | Lifetime one allocation may reach. |
| `CRADLE_FABRIC_RELAY_MAX_BYTES_PER_SECOND` | 8 MiB | Rate ceiling per allocation. |
| `CRADLE_FABRIC_RELAY_MAX_ALLOCATIONS` | 8 | Concurrent allocations the donor accepts, 1 through 64. |

`GET /fabric/relay` returns that document plus `accounting`, and
`PATCH /fabric/relay` accepts any subset of it:

```json
{ "volunteer": true, "endpoints": ["203.0.113.7:8787"],
  "caps": { "maxAllocations": 4 } }
```

`caps` merges key by key, so changing one limit does not restate the other
three. Validation runs on the resulting document, which is why a volunteer with
no endpoints is refused rather than saved as a silent no-op, and why endpoints
must be a dialable `host:port` (port 1 through 65535) — an endpoint no
grantholder can resolve advertises a donor nobody can reach.

Applying a change is best-effort and never fails the `PATCH`: the settings route
persists first, then asks the registered donor runtime to re-publish. That
re-registers capacity with relayd and pushes `relay-config` to a live
agent-carried pipe, or withdraws both (`relay-capacity { enabled: false }` and
`relay-config { enabled: false }`) when the Node stops volunteering. A Relay or
agent that is unreachable at that moment costs peer relaying only; the next
connect publishes whatever is saved by then.

### Accounting

The Cradle Server never sees a forwarded datagram, so the donor's counters come
from the donor: while `relay-config` has it enabled, the agent sends one
`relay-status` frame immediately and every 15 seconds, and the Server keeps only
the latest snapshot (at most 32 allocations). `GET /fabric/relay` reports it as
`accounting`:

| Field | Meaning |
| --- | --- |
| `nodeId`, `uptimeSeconds` | Which donor role produced the numbers, and for how long. |
| `active`, `expired`, `rejected` | Allocations holding a bound slot, allocations retired by their clock or a cap, binds refused. |
| `bytesForwarded`, `datagramsForwarded`, `datagramsDropped` | Data bytes a bound peer sent, datagrams written to a peer, datagrams a rate cap dropped. |
| `allocations` | Per-allocation budget and counters, sorted by allocation id. |
| `observedAt`, `stale` | When this Server received the frame, and whether it is older than three reporting intervals. |

`accounting` is `null` until a donor reports, which is a different statement from
zero bytes: `null` means no live donor agent is reporting, `stale` means one was
and stopped. The counters are memory-only on both sides, so nothing survives a
Server or agent restart and nothing here is billing data.

When the Node connector brings up an agent-carried pipe, it publishes that
capacity with `registerRelayCapacity` and pushes `relay-config` with relayd's
public key and the same caps. A Node whose pipe is a direct relayd WebSocket
does none of this: it cannot relay without a local agent, so it neither
advertises capacity nor accepts grants. A Node that stops volunteering
withdraws with `enabled: false` instead of leaving stale capacity at the Relay.
Errors on this path are logged and never fail the Fabric link.

### Allocating for a link

When a direct path fails inside the race window, the controller's agent sends
one `relay-request` over its IPC pipe. The controller transport answers by
asking `requestPeerRelayAllocation`, which picks a donor, calls the allocation
endpoint, and hands the answer back as one `relay-grant` frame. The agent never
holds Fabric keys, so it can only ask; the Cradle Server owns the choice and the
spend.

`selectPeerRelay` picks the donor from the node directory:

1. Candidates are Nodes whose record says `relay.enabled` with at least one
   endpoint.
2. This Node and the link's target are never candidates.
3. A link that already used a donor keeps it while that donor still
   volunteers: one link is one donation, and re-picking would spend two.
4. Otherwise the choice is fewest allocations this process has made on that
   donor in the last minute, then Node id in code-point order. The order is
   deterministic so two Cradle Servers with the same directory agree, and a
   test can assert the pick without depending on directory iteration.

`requestPeerRelayAllocation` never throws. It reports one of `allocated`,
`no-candidate`, `rate-limited`, `rejected` (relayd refused or the request
failed, with relayd's own error text), or `invalid-response`. Every non-grant
outcome means the link stays on relayd.

Two limits keep a misbehaving agent from draining a donor:

| Limit | Value | Scope |
| --- | --- | --- |
| Allocations per link | 1 | Pipe lifetime: a repeated `relay-request` for the same link is skipped. |
| Allocations per window | 8 | Per process, counted on success only, over a rolling 60 seconds. |

Both are memory-only, like the donor's own counters. The per-link limit is the
contract's "one attempt inside the race window"; the window budget is the
backstop for an agent that ignores it.

## Routing and recovery

The browser always calls its local Cradle Server. `ALL
/nodes/:nodeId/upstream/*` resolves a Fabric link and forwards HTTP or SSE;
[`upstream-websocket.ts`](./upstream-websocket.ts) performs the equivalent
WebSocket bridge. Relayd never receives plaintext application payloads.

Membership changes start the Node connector without a server restart. At boot,
an existing membership reconnects automatically. A relay restart temporarily
marks Nodes offline; the connector re-establishes presence and existing mounted
Workspace routes become usable again without re-enrollment.

Desktop passes the managed relayd process ID to the Server at launch.
`GET /fabric/managed-relay/resources` samples that local process tree for the
development resource panel, including the child executable started by `go run`.
External Relays are reported as external and are never included in this host's
memory or CPU totals.

Fabric membership, Node presence, grant authorization, and a live encrypted
link are separate states. A Node can therefore be visible and online before an
upstream Workspace request succeeds. User-facing callers must preserve upstream
errors and only report an empty Workspace inventory after a successful response.

The executable two-Node acceptance test is
[`CRADLE-FABRIC-001`](../../../../../e2e/src/fabric/fabric-two-node.spec.ts).
It runs relayd, two Cradle Servers with independent databases, and two browser
contexts; then verifies UI enrollment, bidirectional Workspace mounting and
chat, cross-controller Session discovery, relay restart, and target-server
restart. It also re-enrolls one device to create a stale directory record,
asserts both admins see the same three Node IDs, removes the stale device
through the owner UI, and asserts both directories converge to the same two
Node IDs. Run it with `pnpm e2e:fabric`.

The native Controller acceptance test is
[`CRADLE-FABRIC-002`](../../../../../e2e/src/fabric/fabric-two-node.spec.ts).
It installs the signed Release Mobile app on an ephemeral iOS Simulator, enrolls
it through the owner UI, grants two Nodes, switches a real Workspace and Codex
Chat stream between them, and verifies per-Node and whole-Controller revocation.
Run it on macOS with `pnpm e2e:fabric:mobile:ios`; artifacts are retained under
`e2e/artifacts/mobile-fabric/`.
