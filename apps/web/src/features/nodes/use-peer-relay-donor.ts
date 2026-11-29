// Peer-relay donor settings and donation accounting for this Node.
//
// `GET /fabric/relay` owns the saved posture and the last counters the local
// relay agent reported; `PATCH /fabric/relay` merges whatever the caller sends.
// The donor owns the spend, so both surfaces are server-local, not preferences.
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useMemo } from 'react'

import type { PeerRelaySettingsPatch, PeerRelaySettingsResponse } from './api/peer-relay'
import { peerRelayGateway } from './api/peer-relay'

/** The four donor caps, in the raw units the server stores. */
export interface PeerRelayDonorCaps {
  byteCap: number
  durationSeconds: number
  maxBytesPerSecond: number
  maxAllocations: number
}

/** One allocation as the donor agent reported it. `expiresAt` is unix seconds. */
export interface PeerRelayDonorAllocation {
  allocationId: string
  linkId: string
  bytes: number
  forwarded: number
  throttled: number
  byteCap: number
  maxBytesPerSecond: number
  expiresAt: number
}

/** The latest `relay-status` snapshot this Cradle Server received. */
export interface PeerRelayDonorAccounting {
  nodeId: string
  uptimeSeconds: number
  active: number
  expired: number
  rejected: number
  bytesForwarded: number
  datagramsForwarded: number
  datagramsDropped: number
  allocations: PeerRelayDonorAllocation[]
  observedAt: number
  stale: boolean
}

/** The saved donor posture: the volunteer flag, the addresses, and the caps. */
export interface PeerRelayDonorDocument {
  volunteer: boolean
  endpoints: string[]
  caps: PeerRelayDonorCaps
}

/** The interval the donor agent reports on; accounting older than this is past due. */
const ACCOUNTING_REFRESH_INTERVAL_MS = 15_000

/**
 * The OpenAPI schema types caps as `integer`, which the generated client widens
 * to `string | number`. The server always stores numbers, so narrow once here
 * instead of letting every caller re-check.
 */
function toCaps(caps: PeerRelaySettingsResponse['caps']): PeerRelayDonorCaps {
  return {
    byteCap: Number(caps.byteCap),
    durationSeconds: Number(caps.durationSeconds),
    maxBytesPerSecond: Number(caps.maxBytesPerSecond),
    maxAllocations: Number(caps.maxAllocations),
  }
}

function toAccounting(accounting: PeerRelaySettingsResponse['accounting']): PeerRelayDonorAccounting | null {
  if (!accounting) {
    return null
  }
  return {
    ...accounting,
    allocations: accounting.allocations.map(allocation => ({ ...allocation })),
  }
}

function toDocument(
  volunteer: boolean,
  endpoints: string[],
  caps: PeerRelaySettingsResponse['caps'],
): PeerRelayDonorDocument {
  return {
    volunteer,
    endpoints: [...endpoints],
    caps: toCaps(caps),
  }
}

/**
 * The donor posture plus whatever the agent last reported.
 *
 * Polling only runs while this Node volunteers: accounting exists because a
 * donor is spending, and a withdrawn donor has nothing to poll for.
 */
export function usePeerRelayDonor() {
  const query = useQuery({
    ...peerRelayGateway.queryOptions(),
    staleTime: ACCOUNTING_REFRESH_INTERVAL_MS,
    refetchInterval: (current) => {
      const data = current.state.data
      return data?.volunteer === true ? ACCOUNTING_REFRESH_INTERVAL_MS : false
    },
  })

  const data = query.data
  const volunteer = data?.volunteer
  const endpoints = data?.endpoints
  const caps = data?.caps

  // React Query keeps deeply equal responses referentially stable, so keying
  // these projections on their own fields keeps an unchanged posture identical
  // across polls. A form must not drop an edit because accounting ticked.
  const document = useMemo(
    () => (volunteer === undefined || !endpoints || !caps
      ? null
      : toDocument(volunteer, endpoints, caps)),
    [volunteer, endpoints, caps],
  )
  const accounting = useMemo(
    () => (data ? toAccounting(data.accounting) : null),
    [data],
  )

  return {
    ...query,
    document,
    accounting,
  }
}

/**
 * Persist a donor posture and apply it to the live Fabric transport.
 *
 * The server answers with the saved document and the current accounting, which
 * is exactly what the surface renders, so the response replaces the cache entry
 * instead of triggering a refetch.
 */
export function useUpdatePeerRelayDonor() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (body: PeerRelaySettingsPatch) => peerRelayGateway.update(body),
    onSuccess: data => queryClient.setQueryData(peerRelayGateway.queryKey, data),
  })
}

/**
 * The request body that turns `current` into `next`, or `null` when the two
 * documents are the same document.
 *
 * `PATCH /fabric/relay` merges key by key, so only changed fields travel, and
 * an unchanged form sends nothing at all: saving without editing is not a write.
 */
export function diffPeerRelayDonor(
  current: PeerRelayDonorDocument,
  next: PeerRelayDonorDocument,
): PeerRelaySettingsPatch | null {
  const body: PeerRelaySettingsPatch = {}

  if (current.volunteer !== next.volunteer) {
    body.volunteer = next.volunteer
  }

  const endpointsChanged = current.endpoints.length !== next.endpoints.length
    || current.endpoints.some((endpoint, index) => endpoint !== next.endpoints[index])
  if (endpointsChanged) {
    body.endpoints = next.endpoints
  }

  const caps: NonNullable<PeerRelaySettingsPatch['caps']> = {}
  let capsChanged = false
  for (const key of ['byteCap', 'durationSeconds', 'maxBytesPerSecond', 'maxAllocations'] as const) {
    if (current.caps[key] !== next.caps[key]) {
      caps[key] = next.caps[key]
      capsChanged = true
    }
  }
  if (capsChanged) {
    body.caps = caps
  }

  return Object.keys(body).length > 0 ? body : null
}
