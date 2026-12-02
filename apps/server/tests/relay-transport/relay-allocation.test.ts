import { describe, expect, it, vi } from 'vitest'

import type { PeerRelayAllocationResult } from '../../src/modules/fabric/service'
import { PeerRelayAllocator } from '../../src/modules/relay-transport/relay-allocation'

/*
 * The allocator is the Cradle Server's at-most-once guard for one pipe. It is
 * exercised with an injected allocator so these tests say nothing about relayd
 * or the Fabric directory; both are covered by the fabric control-plane tests.
 */

const GRANTED: PeerRelayAllocationResult = {
  status: 'allocated',
  relayNodeId: 'donor-a',
  grant: 'signed-grant',
  endpoints: ['203.0.113.7:8787'],
}

describe('peer relay allocator', () => {
  it('answers one request per link with the grant it received', async () => {
    const allocate = vi.fn(async () => GRANTED)
    const allocator = new PeerRelayAllocator(allocate)

    expect(await allocator.request({ linkId: 'link-1', targetNodeId: 'node-target' })).toEqual({
      status: 'granted',
      grant: 'signed-grant',
      endpoints: ['203.0.113.7:8787'],
    })
    expect(allocate).toHaveBeenCalledWith({ linkId: 'link-1', targetNodeId: 'node-target' })
  })

  it('allocates at most once per link for the life of the allocator', async () => {
    const allocate = vi.fn(async () => GRANTED)
    const allocator = new PeerRelayAllocator(allocate)

    await allocator.request({ linkId: 'link-1', targetNodeId: 'node-target' })
    expect(await allocator.request({ linkId: 'link-1', targetNodeId: 'node-target' }))
      .toEqual({ status: 'skipped', reason: 'duplicate' })
    expect(allocate).toHaveBeenCalledTimes(1)

    // A different link is a different donation and allocates normally.
    await allocator.request({ linkId: 'link-2', targetNodeId: 'node-target' })
    expect(allocate).toHaveBeenCalledTimes(2)
  })

  it('turns every refusal into a skip instead of a grant', async () => {
    const cases: Array<{ result: PeerRelayAllocationResult, expected: unknown }> = [
      {
        result: { status: 'no-candidate' },
        expected: { status: 'skipped', reason: 'no-candidate' },
      },
      {
        result: { status: 'rate-limited' },
        expected: { status: 'skipped', reason: 'rate-limited' },
      },
      {
        result: { status: 'rejected', relayNodeId: 'donor-a', code: 'fabric_directory_request_failed', detail: 'relay_capacity_exhausted' },
        expected: {
          status: 'skipped',
          reason: 'rejected',
          relayNodeId: 'donor-a',
          detail: 'fabric_directory_request_failed: relay_capacity_exhausted',
        },
      },
      {
        result: { status: 'rejected', relayNodeId: null, code: 'fabric_membership_required', detail: 'not joined' },
        expected: { status: 'skipped', reason: 'rejected', detail: 'fabric_membership_required: not joined' },
      },
      {
        result: { status: 'invalid-response', relayNodeId: 'donor-a', detail: 'unusable allocation' },
        expected: { status: 'skipped', reason: 'invalid-response', relayNodeId: 'donor-a', detail: 'unusable allocation' },
      },
    ]

    for (const { result, expected } of cases) {
      const allocator = new PeerRelayAllocator(async () => result)
      expect(await allocator.request({ linkId: 'link-1', targetNodeId: 'node-target' })).toEqual(expected)
    }
  })

  it('does not let a thrown allocation escape', async () => {
    const allocator = new PeerRelayAllocator(async () => {
      throw new Error('relayd is unreachable')
    })
    expect(await allocator.request({ linkId: 'link-1', targetNodeId: 'node-target' })).toEqual({
      status: 'skipped',
      reason: 'rejected',
      detail: 'relayd is unreachable',
    })
  })
})
