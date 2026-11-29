import type { PeerRelayAllocationResult } from '../fabric/service'
import { requestPeerRelayAllocation } from '../fabric/service'

/**
 * One allocation per link, per pipe lifetime.
 *
 * The agent asks once per link inside the race window (protocol README §
 * "Asking for an allocation"), and requests are never retried automatically.
 * This type enforces that from the Cradle Server's side, so a buggy or
 * replayed `relay-request` cannot spend a donor's `maxAllocations` twice for
 * the same link.
 *
 * It is deliberately per pipe rather than per process: a new pipe is a new
 * link lifetime, and the donor that was picked for the previous one has no
 * claim on this one. Create one instance per pipe.
 */
export class PeerRelayAllocator {
  private readonly requestedLinkIds = new Set<string>()

  constructor(
    private readonly allocate: (input: {
      linkId: string
      targetNodeId: string
    }) => Promise<PeerRelayAllocationResult> = requestPeerRelayAllocation,
  ) {}

  /**
   * Answer one `relay-request`. A `granted` outcome is the only one that
   * produces a `relay-grant` frame; every other outcome is a skip with its
   * reason, because a link without an allocation simply stays on relayd.
   */
  async request(input: { linkId: string, targetNodeId: string }): Promise<PeerRelayRequestOutcome> {
    if (this.requestedLinkIds.has(input.linkId)) {
      return { status: 'skipped', reason: 'duplicate' }
    }
    this.requestedLinkIds.add(input.linkId)

    let result: PeerRelayAllocationResult
    try {
      result = await this.allocate(input)
    }
    catch (error) {
      // The service already reports failures as values; a thrown error here
      // would mean a broken seam, and it still must not reach the agent.
      return { status: 'skipped', reason: 'rejected', detail: error instanceof Error ? error.message : String(error) }
    }
    switch (result.status) {
      case 'allocated':
        return { status: 'granted', grant: result.grant, endpoints: result.endpoints }
      case 'no-candidate':
        return { status: 'skipped', reason: 'no-candidate' }
      case 'rate-limited':
        return { status: 'skipped', reason: 'rate-limited' }
      case 'invalid-response':
        return { status: 'skipped', reason: 'invalid-response', relayNodeId: result.relayNodeId, detail: result.detail }
      case 'rejected':
        return {
          status: 'skipped',
          reason: 'rejected',
          ...(result.relayNodeId ? { relayNodeId: result.relayNodeId } : {}),
          detail: `${result.code}: ${result.detail}`,
        }
    }
  }
}

export type PeerRelayRequestSkipReason
  = | 'duplicate'
    | 'no-candidate'
    | 'rate-limited'
    | 'rejected'
    | 'invalid-response'

export type PeerRelayRequestOutcome
  = | { status: 'granted', grant: string, endpoints: string[] }
    | { status: 'skipped', reason: PeerRelayRequestSkipReason, relayNodeId?: string, detail?: string }
