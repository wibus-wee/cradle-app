import type { FabricCreateRequest, FabricJoinRequest, FabricNodeGrant, FabricNodeRelay, MembershipCertificate, NodeSummary } from '@cradle/fabric-protocol'

import { AppError } from '../../errors/app-error'
import { createChildLogger } from '../../logging/logger'
import type { PeerRelayAllocation, RelayAuthorityKey, RelayCapacity } from './protocol'

const logger = createChildLogger({ module: 'fabric-directory-client' })

export class FabricDirectoryClient {
  constructor(readonly relayUrl: string) {}

  async request<T>(path: string, init: RequestInit = {}): Promise<T> {
    const url = new URL(path, `${this.relayUrl.replace(/\/+$/, '')}/`)
    let response: Response
    try {
      response = await fetch(url, {
        ...init,
        signal: init.signal ?? AbortSignal.timeout(15_000),
      })
    }
    catch (error) {
      logger.warn('Fabric directory request failed', {
        method: init.method ?? 'GET',
        path: url.pathname,
        error: error instanceof Error ? error.message : String(error),
      })
      throw error
    }
    if (!response.ok) {
      const payload = await response.json().catch(() => null) as { error?: string } | null
      logger.warn('Fabric directory request was rejected', {
        method: init.method ?? 'GET',
        path: url.pathname,
        status: response.status,
        error: payload?.error ?? `HTTP ${response.status}`,
      })
      throw new AppError({
        code: response.status === 503 ? 'fabric_node_offline' : 'fabric_directory_request_failed',
        status: response.status === 503 ? 503 : 502,
        message: payload?.error ?? `Fabric directory returned HTTP ${response.status}.`,
      })
    }
    if (response.status === 204) { return undefined as T }
    return await response.json() as T
  }

  createFabric(request: FabricCreateRequest) {
    return this.request<{ fabric: { fabricId: string, ownerPubkey: string } }>('/v1/fabrics', jsonRequest('POST', request))
  }

  createJoinRequest(request: FabricJoinRequest) {
    return this.request<{ requestId: string, expiresAt: string }>('/v1/join-requests', jsonRequest('POST', request))
  }

  readJoinRequest(requestId: string, deliverySecret: string) {
    return this.request<{
      status: 'pending' | 'approved' | 'rejected'
      request: FabricJoinRequest
      nodeCertificate?: MembershipCertificate
      controllerCertificate?: MembershipCertificate
    }>(`/v1/join-requests/${encodeURIComponent(requestId)}?secret=${encodeURIComponent(deliverySecret)}`)
  }

  listJoinRequests(fabricId: string, headers: Headers) {
    return this.request<{ requests: FabricJoinRequest[] }>(`/v1/fabrics/${encodeURIComponent(fabricId)}/join-requests`, { headers }).then(result => result.requests)
  }

  approveNodeJoinRequest(requestId: string, nodeCertificate: MembershipCertificate, controllerCertificate: MembershipCertificate, headers: Headers) {
    return this.request<NodeSummary>(`/v1/join-requests/${encodeURIComponent(requestId)}/approve`, jsonRequest('POST', { nodeCertificate, controllerCertificate }, headers))
  }

  approveControllerJoinRequest(requestId: string, controllerCertificate: MembershipCertificate, grants: FabricNodeGrant[], headers: Headers) {
    return this.request<{ fabricId: string, controllerId: string }>(`/v1/join-requests/${encodeURIComponent(requestId)}/approve`, jsonRequest('POST', { controllerCertificate, grants }, headers))
  }

  rejectJoinRequest(fabricId: string, requestId: string, headers: Headers) {
    return this.request<void>(`/v1/fabrics/${encodeURIComponent(fabricId)}/join-requests/${encodeURIComponent(requestId)}`, { method: 'DELETE', headers })
  }

  registerController(fabricId: string, certificate: MembershipCertificate, grants: Array<{ grantId: string, fabricId: string, controllerId: string, nodeId: string, scope: string }>, headers: Headers) {
    return this.request<void>(`/v1/fabrics/${encodeURIComponent(fabricId)}/controllers`, jsonRequest('POST', { certificate, grants }, headers))
  }

  revokeController(fabricId: string, controllerId: string, headers: Headers) {
    return this.request<void>(`/v1/fabrics/${encodeURIComponent(fabricId)}/controllers/${encodeURIComponent(controllerId)}`, { method: 'DELETE', headers })
  }

  listNodes(fabricId: string, headers: Headers) {
    return this.request<{ nodes: unknown[] }>(`/v1/fabrics/${encodeURIComponent(fabricId)}/nodes`, { headers })
      .then(result => result.nodes.map(parseNodeSummary))
  }

  openLink(nodeId: string, headers: Headers) {
    return this.request<{ linkId: string, expiresAt: string, nodeCertificate: MembershipCertificate }>(`/v1/nodes/${encodeURIComponent(nodeId)}/links`, { method: 'POST', headers })
  }

  listNodeGrants(nodeId: string, headers: Headers) {
    return this.request<{ grants: FabricNodeGrant[] }>(`/v1/nodes/${encodeURIComponent(nodeId)}/grants`, { headers }).then(result => result.grants)
  }

  revokeNodeGrant(nodeId: string, grantId: string, headers: Headers) {
    return this.request<void>(`/v1/nodes/${encodeURIComponent(nodeId)}/grants/${encodeURIComponent(grantId)}`, { method: 'DELETE', headers })
  }

  removeNode(nodeId: string, headers: Headers) {
    return this.request<void>(`/v1/nodes/${encodeURIComponent(nodeId)}`, { method: 'DELETE', headers })
  }

  /** One allocation's Ed25519 authority key. Public data; the casing is the contract's. */
  async readRelayKey(headers: Headers) {
    const body = await this.request<unknown>('/v1/relay-key', { headers })
    return parseRelayAuthorityKey(body)
  }

  /**
   * Publish this Node's donor caps. Owner-scoped per the contract: a donor's
   * spend is owner authority, so the request carries the owner proof and no
   * certificate header.
   */
  async registerRelayCapacity(nodeId: string, capacity: RelayCapacity, headers: Headers) {
    await this.request<void>(`/v1/nodes/${encodeURIComponent(nodeId)}/relay-capacity`, jsonRequest('POST', capacity, headers))
  }

  /** Ask relayd to mint one peer-relay allocation for a Fabric link. */
  async allocatePeerRelay(
    relayNodeId: string,
    request: { fabricId: string, linkId: string, targetNodeId: string },
    headers: Headers,
  ) {
    const body = await this.request<unknown>(
      `/v1/nodes/${encodeURIComponent(relayNodeId)}/relay-allocations`,
      jsonRequest('POST', request, headers),
    )
    return parsePeerRelayAllocation(body)
  }
}

/**
 * One directory Node record.
 *
 * The whole record is relayd's, but `relay` is this module's concern: it is a
 * coarse fabric-scoped capability that appears only while the Node volunteers.
 * A malformed or unexpected value is dropped rather than thrown, because a
 * directory entry that cannot describe its relay posture is still a usable
 * Node and must not disappear from discovery over it.
 */
export function parseNodeSummary(value: unknown): NodeSummary {
  if (!isRecord(value)) {
    throw new AppError({
      code: 'fabric_directory_record_invalid',
      status: 502,
      message: 'Fabric relay returned a Node record that is not an object.',
    })
  }
  const { relay, ...record } = value
  const node = record as unknown as NodeSummary
  const parsed = parseNodeRelay(relay)
  return { ...node, ...(parsed ? { relay: parsed } : {}) }
}

/** `relay: { enabled, endpoints }`, or `undefined` when absent or malformed. */
export function parseNodeRelay(value: unknown): FabricNodeRelay | undefined {
  if (!isRecord(value)) {
    return undefined
  }
  const { enabled, endpoints } = value
  if (typeof enabled !== 'boolean' || !Array.isArray(endpoints)) {
    return undefined
  }
  if (!endpoints.every(endpoint => typeof endpoint === 'string' && endpoint.trim() !== '')) {
    return undefined
  }
  return { enabled, endpoints: [...endpoints] }
}

function parseRelayAuthorityKey(value: unknown): RelayAuthorityKey {
  if (!isRecord(value) || value.algorithm !== 'ed25519' || !isNonBlankString(value.publicKey)) {
    throw relayResponseInvalid('relayd returned an unusable relay authority key.')
  }
  return {
    algorithm: 'ed25519',
    publicKey: value.publicKey,
    ...(typeof value.issuedAt === 'number' ? { issuedAt: value.issuedAt } : {}),
  }
}

function parsePeerRelayAllocation(value: unknown): PeerRelayAllocation {
  if (!isRecord(value) || !isNonBlankString(value.grant) || !Array.isArray(value.endpoints)) {
    throw relayResponseInvalid('relayd returned an unusable relay allocation.')
  }
  if (!value.endpoints.every(endpoint => typeof endpoint === 'string' && endpoint.trim() !== '')) {
    throw relayResponseInvalid('relayd returned an allocation without usable endpoints.')
  }
  return { grant: value.grant, endpoints: [...value.endpoints] as string[] }
}

function relayResponseInvalid(message: string): AppError {
  return new AppError({ code: 'fabric_relay_response_invalid', status: 502, message })
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isNonBlankString(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== ''
}

function jsonRequest(method: string, body: unknown, headers = new Headers()): RequestInit {
  const resolved = new Headers(headers)
  resolved.set('content-type', 'application/json')
  return { method, headers: resolved, body: JSON.stringify(body) }
}
