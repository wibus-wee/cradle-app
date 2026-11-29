/**
 * What this Node's donor agent is actually relaying.
 *
 * The agent owns the forwarding tables, so these counters are the only honest
 * source for "how much did this Node donate": the Cradle Server never sees a
 * forwarded datagram, and relayd only sees allocations. The numbers are
 * memory-only on both sides, and the donor-facing copy must say so.
 */
export interface RelayStatusAllocation {
  allocationId: string
  fabricId: string
  linkId: string
  /** Every data byte a bound peer sent, including the ones the rate cap dropped. */
  bytes: number
  /** Datagrams written to the peer. */
  forwarded: number
  /** Datagrams the allocation's rate bucket dropped. */
  throttled: number
  byteCap: number
  maxBytesPerSecond: number
  /** Unix seconds, as the donor's own clock reported it. */
  expiresAt: number
}

/** One `relay-status` frame: the donor's `relayrole.Snapshot` in contract shape. */
export interface RelayStatusSnapshot {
  nodeId: string
  /** Seconds since this donor role started; zero after a restart. */
  uptimeSeconds: number
  /** Allocations holding at least one bound slot. */
  active: number
  /** Allocations retired by their clock or by the donor's own caps. */
  expired: number
  /** Binds the donor refused. */
  rejected: number
  bytesForwarded: number
  datagramsForwarded: number
  datagramsDropped: number
  /** Sorted by allocation id; likely empty when nothing is relayed. */
  allocations: RelayStatusAllocation[]
}

/** The latest snapshot plus when this process received it. */
export interface FabricRelayAccounting {
  nodeId: string
  uptimeSeconds: number
  active: number
  expired: number
  rejected: number
  bytesForwarded: number
  datagramsForwarded: number
  datagramsDropped: number
  allocations: RelayStatusAllocation[]
  /** Unix seconds this Server received the frame. */
  observedAt: number
  /**
   * True when the last frame is older than the donor's own reporting interval
   * allows. A donation that stopped without an explicit disable looks the same
   * as one whose agent died, and both are stale rather than zero.
   */
  stale: boolean
}

/**
 * How many allocations one snapshot keeps.
 *
 * The donor caps concurrency at 64 and reports sorted by id, so an agent that
 * runs a full house is bounded already; this keeps a snapshot from growing
 * without bound if a future agent reports more than it was asked to.
 */
export const MAX_ACCOUNTING_ALLOCATIONS = 32

/**
 * How long a snapshot stays current. The agent reports every 15 seconds, so
 * three missed reports mean the numbers no longer describe this Node.
 */
export const ACCOUNTING_STALE_AFTER_SECONDS = 45

interface StoredAccounting {
  snapshot: RelayStatusSnapshot
  observedAt: number
}

/** The one latest snapshot. A newer frame replaces it; nothing accumulates. */
let stored: StoredAccounting | null = null

/** Record one `relay-status` frame. Only the latest snapshot is kept. */
export function recordRelayStatus(snapshot: RelayStatusSnapshot): void {
  stored = {
    snapshot: {
      ...snapshot,
      allocations: snapshot.allocations.slice(0, MAX_ACCOUNTING_ALLOCATIONS),
    },
    observedAt: Math.floor(Date.now() / 1000),
  }
}

/**
 * The current accounting view, or `null` when no donor has ever reported.
 *
 * `null` and "zero bytes" are different states: the first says this Node has no
 * live donor agent reporting, the second says one is reporting and has donated
 * nothing yet.
 */
export function readRelayAccounting(nowSeconds = Math.floor(Date.now() / 1000)): FabricRelayAccounting | null {
  if (!stored) {
    return null
  }
  const { snapshot, observedAt } = stored
  return {
    ...snapshot,
    allocations: snapshot.allocations.map(allocation => ({ ...allocation })),
    observedAt,
    stale: nowSeconds - observedAt > ACCOUNTING_STALE_AFTER_SECONDS,
  }
}

/** Drop the snapshot, e.g. when this Node stops volunteering. */
export function clearRelayAccounting(): void {
  stored = null
}
