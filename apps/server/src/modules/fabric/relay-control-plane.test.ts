import { mkdtempSync, rmSync } from 'node:fs'
import type { Server } from 'node:http'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { fabricMembership } from '@cradle/db'
import { afterEach, describe, expect, it } from 'vitest'

import { createServerContractApp } from '../../app'
import { loadServerConfig } from '../../config/server-config'
import { db, shutdownInfra } from '../../infra'
import { upsertSecret } from '../secrets/service'
import { parseNodeRelay, parseNodeSummary } from './directory-client'
import {
  generateFabricEncryptionKeyPair,
  generateFabricSigningKeyPair,
  publicFabricSigningKey,
  signFabricCertificate,
} from './protocol'
import {
  allocatePeerRelay,
  clearRelayKeyCache,
  fetchRelayKey,
  listNodes,
  registerRelayCapacity,
  requestPeerRelayAllocation,
  resetPeerRelayAllocationState,
  selectPeerRelay,
} from './service'

/*
 * The fake relayd below implements only the peer-relay control plane from
 * apps/relayd/protocol/README.md § "Peer relays": the allocation key, donor
 * capacity, one allocation, and the node directory record shape. It records
 * every request so the client's method, path, headers, and body can be
 * asserted against the contract instead of against itself.
 */

interface RecordedRequest {
  method: string
  path: string
  search: string
  headers: Headers
  body: string
}

interface FakeRelaydState {
  requests: RecordedRequest[]
  relayKey: unknown
  allocation: unknown
  nodes: unknown[]
  /** Allocation answer per relay node id; absent means `allocation`. */
  allocationByNode: Record<string, { status: number, body: unknown }>
}

const ownerKeys = generateFabricSigningKeyPair()

function startFakeRelayd(state: FakeRelaydState): Promise<{ baseUrl: string, close: () => Promise<void> }> {
  const server: Server = createServer(async (request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1')
    const chunks: Buffer[] = []
    for await (const chunk of request) {
      chunks.push(Buffer.from(chunk))
    }
    state.requests.push({
      method: request.method ?? 'GET',
      path: url.pathname,
      search: url.search,
      headers: new Headers(request.headers as Record<string, string>),
      body: Buffer.concat(chunks).toString('utf8'),
    })
    const writeJson = (status: number, body: unknown) => {
      response.writeHead(status, { 'content-type': 'application/json' })
      response.end(JSON.stringify(body))
    }

    if (url.pathname === '/v1/relay-key' && request.method === 'GET') {
      writeJson(200, state.relayKey)
      return
    }
    if (url.pathname === '/v1/fabrics/fabric-relay/nodes' && request.method === 'GET') {
      writeJson(200, { revision: 7, nodes: state.nodes })
      return
    }
    if (/^\/v1\/nodes\/[^/]+\/relay-capacity$/u.test(url.pathname) && request.method === 'POST') {
      response.writeHead(204)
      response.end()
      return
    }
    const allocationMatch = /^\/v1\/nodes\/(?<nodeId>[^/]+)\/relay-allocations$/u.exec(url.pathname)
    if (allocationMatch && request.method === 'POST') {
      const nodeId = allocationMatch.groups!.nodeId!
      if (nodeId === 'node-forbidden') {
        writeJson(403, { error: 'fabric access denied' })
        return
      }
      const answer = state.allocationByNode[nodeId]
      if (answer) {
        writeJson(answer.status, answer.body)
        return
      }
      writeJson(200, state.allocation)
      return
    }
    writeJson(404, { error: 'not found' })
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo
      resolve({
        baseUrl: `http://127.0.0.1:${port}`,
        close: () => new Promise(done => server.close(() => done())),
      })
    })
  })
}

function seedFabricMembership(relayUrl: string): void {
  const identity = generateFabricSigningKeyPair()
  const encryption = generateFabricEncryptionKeyPair()
  const nodeCertificate = signFabricCertificate(ownerKeys.privateKeyBase64, {
    fabricId: 'fabric-relay',
    subjectKind: 'node',
    subjectId: 'node-local',
    identityPubkey: identity.publicKeyBase64,
    encryptionPubkey: encryption.publicKeyBase64,
    scopes: ['admin'],
  })
  const controllerCertificate = signFabricCertificate(ownerKeys.privateKeyBase64, {
    fabricId: 'fabric-relay',
    subjectKind: 'controller',
    subjectId: 'node-local',
    identityPubkey: identity.publicKeyBase64,
    encryptionPubkey: encryption.publicKeyBase64,
    scopes: ['admin', 'approve', 'control', 'view'],
  })
  upsertSecret({ id: 'fabric-owner-relay', kind: 'system-fabric-owner-key', label: 'owner', secret: ownerKeys.privateKeyBase64 })
  upsertSecret({ id: 'fabric-identity-relay', kind: 'system-fabric-identity-key', label: 'identity', secret: identity.privateKeyBase64 })
  upsertSecret({ id: 'fabric-encryption-relay', kind: 'system-fabric-encryption-key', label: 'encryption', secret: encryption.privateKeyBase64 })
  db().insert(fabricMembership).values({
    fabricId: 'fabric-relay',
    relayUrl,
    localNodeId: 'node-local',
    role: 'owner',
    ownerKeySecretId: 'fabric-owner-relay',
    identityKeySecretId: 'fabric-identity-relay',
    encryptionKeySecretId: 'fabric-encryption-relay',
    certificateJson: JSON.stringify({ node: nodeCertificate, controller: controllerCertificate }),
    createdAt: 1,
    updatedAt: 1,
  }).run()
}

/** Decode one unpadded Base64URL JSON header the client signed. */
function decodeHeader<T>(headers: Headers, name: string): T {
  const value = headers.get(name)
  if (!value) {
    throw new Error(`missing ${name} header`)
  }
  return JSON.parse(Buffer.from(value, 'base64url').toString('utf8')) as T
}

describe('fabric peer-relay control plane', () => {
  let dataDir = ''
  let relayd: { baseUrl: string, close: () => Promise<void> } | undefined
  const state: FakeRelaydState = {
    requests: [],
    relayKey: { algorithm: 'ed25519', publicKey: 'relay-authority-key', issuedAt: 1_764_000_000 },
    allocation: { grant: 'signed-grant', endpoints: ['203.0.113.7:8787'] },
    nodes: [],
    allocationByNode: {},
  }
  const previousDataDir = process.env.CRADLE_DATA_DIR
  const previousCredentialSecret = process.env.CRADLE_CREDENTIAL_SECRET

  /** One directory record; `relay` is always present in relayd's records. */
  function nodeRecord(nodeId: string, relay: { enabled: boolean, endpoints: string[] }): Record<string, unknown> {
    return {
      nodeId,
      fabricId: 'fabric-relay',
      displayName: nodeId,
      platform: 'linux',
      version: '1.0.0',
      capabilities: [],
      status: 'online',
      lastSeenAt: '2026-08-16T12:00:00.000Z',
      revision: 7,
      relay,
    }
  }

  /** A directory with two donors, a plain Node, and this Node and the target. */
  function volunteerDirectory(): void {
    state.nodes = [
      nodeRecord('node-local', { enabled: true, endpoints: ['10.0.0.1:8787'] }),
      nodeRecord('node-target', { enabled: true, endpoints: ['10.0.0.2:8787'] }),
      nodeRecord('donor-b', { enabled: true, endpoints: ['203.0.113.9:8787'] }),
      nodeRecord('donor-a', { enabled: true, endpoints: ['203.0.113.7:8787'] }),
      nodeRecord('donor-off', { enabled: false, endpoints: [] }),
      nodeRecord('donor-no-endpoints', { enabled: true, endpoints: [] }),
    ]
  }

  async function setup(): Promise<void> {
    dataDir = mkdtempSync(join(tmpdir(), 'cradle-fabric-relay-'))
    process.env.CRADLE_DATA_DIR = dataDir
    process.env.CRADLE_CREDENTIAL_SECRET = 'fabric-relay-test-secret'
    state.requests = []
    state.relayKey = { algorithm: 'ed25519', publicKey: 'relay-authority-key', issuedAt: 1_764_000_000 }
    state.allocation = { grant: 'signed-grant', endpoints: ['203.0.113.7:8787'] }
    state.nodes = []
    state.allocationByNode = {}
    resetPeerRelayAllocationState()
    relayd = await startFakeRelayd(state)
    seedFabricMembership(relayd.baseUrl)
  }

  afterEach(async () => {
    clearRelayKeyCache()
    resetPeerRelayAllocationState()
    shutdownInfra()
    await relayd?.close()
    relayd = undefined
    if (dataDir) {
      rmSync(dataDir, { recursive: true, force: true })
      dataDir = ''
    }
    if (previousDataDir === undefined) {
      delete process.env.CRADLE_DATA_DIR
    }
    else {
      process.env.CRADLE_DATA_DIR = previousDataDir
    }
    if (previousCredentialSecret === undefined) {
      delete process.env.CRADLE_CREDENTIAL_SECRET
    }
    else {
      process.env.CRADLE_CREDENTIAL_SECRET = previousCredentialSecret
    }
  })

  it('publishes donor capacity under the owner proof and no certificate', async () => {
    await setup()
    await registerRelayCapacity({
      enabled: true,
      endpoints: ['203.0.113.7:8787'],
      byteCap: 10_737_418_240,
      durationSeconds: 7_200,
      maxBytesPerSecond: 8_388_608,
      maxAllocations: 8,
    })

    const request = state.requests.find(entry => entry.path === '/v1/nodes/node-local/relay-capacity')
    expect(request).toBeDefined()
    expect(request!.method).toBe('POST')
    expect(request!.headers.get('content-type')).toBe('application/json')
    // Capacity is owner-scoped: relayd authorizes the donor's spend with the
    // Fabric owner key, so no certificate identifies the calling Node.
    expect(request!.headers.get('x-cradle-fabric-certificate')).toBeNull()
    const proof = decodeHeader<{ pubkey: string, method: string, path: string }>(request!.headers, 'x-cradle-fabric-proof')
    expect(proof.pubkey).toBe(publicFabricSigningKey(ownerKeys.privateKeyBase64))
    expect(proof.method).toBe('POST')
    expect(proof.path).toBe('/v1/nodes/node-local/relay-capacity')
    expect(JSON.parse(request!.body)).toEqual({
      enabled: true,
      endpoints: ['203.0.113.7:8787'],
      byteCap: 10_737_418_240,
      durationSeconds: 7_200,
      maxBytesPerSecond: 8_388_608,
      maxAllocations: 8,
    })
  })

  it('allocates with the controller certificate and parses the grant', async () => {
    await setup()
    const allocation = await allocatePeerRelay({
      relayNodeId: 'node-relay',
      linkId: 'link-1',
      targetNodeId: 'node-target',
    })
    expect(allocation).toEqual({ grant: 'signed-grant', endpoints: ['203.0.113.7:8787'] })

    const request = state.requests.find(entry => entry.path === '/v1/nodes/node-relay/relay-allocations')
    expect(request!.method).toBe('POST')
    // A Controller asks for an allocation, so the certificate is the proof of
    // which Controller is spending the donor's capacity.
    const certificate = decodeHeader<{ subjectKind: string, subjectId: string, fabricId: string }>(
      request!.headers,
      'x-cradle-fabric-certificate',
    )
    expect(certificate).toMatchObject({ subjectKind: 'controller', subjectId: 'node-local', fabricId: 'fabric-relay' })
    const proof = decodeHeader<{ method: string, path: string }>(request!.headers, 'x-cradle-fabric-proof')
    expect(proof.method).toBe('POST')
    expect(proof.path).toBe('/v1/nodes/node-relay/relay-allocations')
    expect(JSON.parse(request!.body)).toEqual({
      fabricId: 'fabric-relay',
      linkId: 'link-1',
      targetNodeId: 'node-target',
    })
  })

  it('serves the allocation key from a bounded cache with an explicit refresh', async () => {
    await setup()
    const server = await createServerContractApp()

    const first = await fetchRelayKey()
    expect(first).toEqual({ algorithm: 'ed25519', publicKey: 'relay-authority-key', issuedAt: 1_764_000_000 })
    // A warm cache answers without touching the Relay.
    await fetchRelayKey()
    expect(state.requests.filter(entry => entry.path === '/v1/relay-key')).toHaveLength(1)

    const refreshed = await server.handle(new Request('http://localhost/fabric/relay-key?refresh=true'))
    expect(refreshed.status).toBe(200)
    expect(await refreshed.json()).toEqual({ algorithm: 'ed25519', publicKey: 'relay-authority-key', issuedAt: 1_764_000_000 })
    expect(state.requests.filter(entry => entry.path === '/v1/relay-key')).toHaveLength(2)

    const keyRequest = state.requests.find(entry => entry.path === '/v1/relay-key')!
    expect(keyRequest.method).toBe('GET')
    expect(decodeHeader<{ path: string }>(keyRequest.headers, 'x-cradle-fabric-proof').path).toBe('/v1/relay-key')

    const cached = await server.handle(new Request('http://localhost/fabric/relay-key'))
    expect(cached.status).toBe(200)
    expect(state.requests.filter(entry => entry.path === '/v1/relay-key')).toHaveLength(2)
  })

  it('maps a rejected allocation onto the directory error contract', async () => {
    await setup()
    await expect(allocatePeerRelay({
      relayNodeId: 'node-forbidden',
      linkId: 'link-1',
      targetNodeId: 'node-target',
    })).rejects.toMatchObject({
      code: 'fabric_directory_request_failed',
      status: 502,
      message: 'fabric access denied',
    })
  })

  it('rejects unusable relay key and allocation responses', async () => {
    await setup()
    state.relayKey = { algorithm: 'rsa', publicKey: 'not-ed25519' }
    await expect(fetchRelayKey({ refresh: true })).rejects.toMatchObject({
      code: 'fabric_relay_response_invalid',
      status: 502,
    })

    state.allocation = { grant: 'signed-grant' }
    await expect(allocatePeerRelay({
      relayNodeId: 'node-relay',
      linkId: 'link-1',
      targetNodeId: 'node-target',
    })).rejects.toMatchObject({ code: 'fabric_relay_response_invalid', status: 502 })
  })

  it('reads relay posture from node directory records and drops malformed values', async () => {
    await setup()
    state.nodes = [
      {
        nodeId: 'node-donor',
        fabricId: 'fabric-relay',
        displayName: 'Donor',
        platform: 'darwin',
        version: '1.0.0',
        capabilities: ['workspace'],
        status: 'online',
        lastSeenAt: '2026-08-16T12:00:00.000Z',
        revision: 7,
        relay: { enabled: true, endpoints: ['203.0.113.7:8787'] },
      },
      {
        nodeId: 'node-plain',
        fabricId: 'fabric-relay',
        displayName: 'Plain',
        platform: 'linux',
        version: '1.0.0',
        capabilities: [],
        status: 'offline',
        lastSeenAt: '2026-08-16T12:00:00.000Z',
        revision: 7,
      },
      {
        nodeId: 'node-malformed',
        fabricId: 'fabric-relay',
        displayName: 'Malformed',
        platform: 'linux',
        version: '1.0.0',
        capabilities: [],
        status: 'online',
        lastSeenAt: '2026-08-16T12:00:00.000Z',
        revision: 7,
        relay: { enabled: 'yes', endpoints: ['203.0.113.7:8787'] },
      },
    ]

    const nodes = await listNodes()
    expect(nodes.map(node => node.nodeId)).toEqual(['node-donor', 'node-plain', 'node-malformed'])
    expect(nodes[0]!.relay).toEqual({ enabled: true, endpoints: ['203.0.113.7:8787'] })
    // Absent means "does not volunteer", which is not an error.
    expect(nodes[1]!.relay).toBeUndefined()
    // A directory entry that cannot describe its relay posture stays usable.
    expect(nodes[2]!.relay).toBeUndefined()
    expect(state.requests.find(entry => entry.path === '/v1/fabrics/fabric-relay/nodes')!.method).toBe('GET')
  })

  it('keeps the relay capability out of unrelated node fields', () => {
    expect(parseNodeRelay(undefined)).toBeUndefined()
    expect(parseNodeRelay(null)).toBeUndefined()
    expect(parseNodeRelay({ enabled: false, endpoints: [] })).toEqual({ enabled: false, endpoints: [] })
    expect(parseNodeRelay({ enabled: true, endpoints: ['relay.example:8788'] })).toEqual({ enabled: true, endpoints: ['relay.example:8788'] })
    expect(parseNodeRelay({ enabled: true })).toBeUndefined()
    expect(parseNodeRelay({ enabled: true, endpoints: [''] })).toBeUndefined()
    expect(parseNodeRelay({ enabled: true, endpoints: [7] })).toBeUndefined()
    expect(parseNodeRelay(['203.0.113.7:8787'])).toBeUndefined()

    const summary = parseNodeSummary({ nodeId: 'node-a', relay: { enabled: true, endpoints: ['a:1'] } })
    expect(summary).toEqual({ nodeId: 'node-a', relay: { enabled: true, endpoints: ['a:1'] } })
    expect(parseNodeSummary({ nodeId: 'node-b', relay: 'enabled' })).toEqual({ nodeId: 'node-b' })
    expect(() => parseNodeSummary([])).toThrow(/not an object/u)
  })

  it('reads the volunteer posture from server configuration', () => {
    const disabled = loadServerConfig({ CRADLE_DATA_DIR: '/tmp/cradle-data' })
    expect(disabled.fabricRelay).toEqual({
      volunteer: false,
      endpoints: [],
      caps: {
        byteCap: 10_737_418_240,
        durationSeconds: 7_200,
        maxBytesPerSecond: 8_388_608,
        maxAllocations: 8,
      },
    })

    const volunteer = loadServerConfig({
      CRADLE_DATA_DIR: '/tmp/cradle-data',
      CRADLE_FABRIC_RELAY_VOLUNTEER: 'true',
      CRADLE_FABRIC_RELAY_ENDPOINTS: '203.0.113.7:8787, relay.example:8788 ,',
      CRADLE_FABRIC_RELAY_BYTE_CAP: '1024',
      CRADLE_FABRIC_RELAY_DURATION_SECONDS: '60',
      CRADLE_FABRIC_RELAY_MAX_BYTES_PER_SECOND: '2048',
      CRADLE_FABRIC_RELAY_MAX_ALLOCATIONS: '2',
    })
    expect(volunteer.fabricRelay).toEqual({
      volunteer: true,
      endpoints: ['203.0.113.7:8787', 'relay.example:8788'],
      caps: {
        byteCap: 1024,
        durationSeconds: 60,
        maxBytesPerSecond: 2048,
        maxAllocations: 2,
      },
    })
  })

  it('selects a donor deterministically and never this Node or the target', async () => {
    await setup()
    volunteerDirectory()

    // Both donors are unallocated, so the tie breaks on Node id.
    expect(await selectPeerRelay({ linkId: 'link-1', targetNodeId: 'node-target' })).toBe('donor-a')
    expect(await selectPeerRelay({ linkId: 'link-2', targetNodeId: 'node-target' })).toBe('donor-a')

    // One allocation on donor-a moves the next new link to donor-b.
    const first = await requestPeerRelayAllocation({ linkId: 'link-3', targetNodeId: 'node-target' })
    expect(first).toMatchObject({ status: 'allocated', relayNodeId: 'donor-a' })
    expect(await selectPeerRelay({ linkId: 'link-4', targetNodeId: 'node-target' })).toBe('donor-b')

    // A link that already used a donor keeps it while it still volunteers.
    expect(await selectPeerRelay({ linkId: 'link-3', targetNodeId: 'node-target' })).toBe('donor-a')

    // Self and target are excluded even though both volunteer.
    const used = state.requests
      .filter(entry => entry.path.endsWith('/relay-allocations'))
      .map(entry => entry.path)
    expect(used).toEqual(['/v1/nodes/donor-a/relay-allocations'])
  })

  it('returns no candidate when nothing volunteers besides this Node and the target', async () => {
    await setup()
    state.nodes = [
      nodeRecord('node-local', { enabled: true, endpoints: ['10.0.0.1:8787'] }),
      nodeRecord('node-target', { enabled: true, endpoints: ['10.0.0.2:8787'] }),
      nodeRecord('donor-off', { enabled: false, endpoints: ['203.0.113.7:8787'] }),
      nodeRecord('donor-no-endpoints', { enabled: true, endpoints: [] }),
    ]
    expect(await selectPeerRelay({ linkId: 'link-1', targetNodeId: 'node-target' })).toBeNull()
    expect(await requestPeerRelayAllocation({ linkId: 'link-1', targetNodeId: 'node-target' }))
      .toEqual({ status: 'no-candidate' })
    expect(state.requests.some(entry => entry.path.endsWith('/relay-allocations'))).toBe(false)
  })

  it('allocates through the selected donor and reports the grant', async () => {
    await setup()
    volunteerDirectory()
    state.allocationByNode = {
      'donor-a': { status: 200, body: { grant: 'grant-from-a', endpoints: ['203.0.113.7:8787'] } },
    }

    const result = await requestPeerRelayAllocation({ linkId: 'link-1', targetNodeId: 'node-target' })
    expect(result).toEqual({
      status: 'allocated',
      relayNodeId: 'donor-a',
      grant: 'grant-from-a',
      endpoints: ['203.0.113.7:8787'],
    })
    const request = state.requests.find(entry => entry.path === '/v1/nodes/donor-a/relay-allocations')!
    expect(JSON.parse(request.body)).toEqual({
      fabricId: 'fabric-relay',
      linkId: 'link-1',
      targetNodeId: 'node-target',
    })
  })

  it('reports a relayd rejection and an unusable response without throwing', async () => {
    await setup()
    volunteerDirectory()
    state.allocationByNode = { 'donor-a': { status: 403, body: { error: 'relay_capacity_exhausted' } } }

    expect(await requestPeerRelayAllocation({ linkId: 'link-1', targetNodeId: 'node-target' })).toEqual({
      status: 'rejected',
      relayNodeId: 'donor-a',
      code: 'fabric_directory_request_failed',
      detail: 'relay_capacity_exhausted',
    })

    state.allocationByNode = { 'donor-a': { status: 200, body: { grant: 'grant-without-endpoints' } } }
    expect(await requestPeerRelayAllocation({ linkId: 'link-2', targetNodeId: 'node-target' })).toMatchObject({
      status: 'invalid-response',
      relayNodeId: 'donor-a',
    })
  })

  it('caps the process at eight allocations per minute', async () => {
    await setup()
    volunteerDirectory()
    // Both donors answer, so the budget is what limits the run, not selection.
    state.allocationByNode = {
      'donor-a': { status: 200, body: { grant: 'grant-a', endpoints: ['203.0.113.7:8787'] } },
      'donor-b': { status: 200, body: { grant: 'grant-b', endpoints: ['203.0.113.9:8787'] } },
    }

    for (let index = 0; index < 8; index += 1) {
      const result = await requestPeerRelayAllocation({ linkId: `link-budget-${index}`, targetNodeId: 'node-target' })
      expect(result.status).toBe('allocated')
    }
    const capped = await requestPeerRelayAllocation({ linkId: 'link-budget-overflow', targetNodeId: 'node-target' })
    expect(capped).toEqual({ status: 'rate-limited' })
    expect(state.requests.filter(entry => entry.path.endsWith('/relay-allocations'))).toHaveLength(8)
  })

  it('reports a refused allocation instead of throwing when the Fabric is gone', async () => {
    dataDir = mkdtempSync(join(tmpdir(), 'cradle-fabric-relay-'))
    process.env.CRADLE_DATA_DIR = dataDir
    resetPeerRelayAllocationState()
    process.env.CRADLE_CREDENTIAL_SECRET = 'fabric-relay-test-secret'
    expect(await requestPeerRelayAllocation({ linkId: 'link-1', targetNodeId: 'node-target' })).toEqual({
      status: 'rejected',
      relayNodeId: null,
      code: 'fabric_membership_required',
      detail: 'This Cradle Server has not joined a Fabric yet.',
    })
  })

  it('requires a Fabric membership before talking to the Relay', async () => {
    dataDir = mkdtempSync(join(tmpdir(), 'cradle-fabric-relay-'))
    process.env.CRADLE_DATA_DIR = dataDir
    process.env.CRADLE_CREDENTIAL_SECRET = 'fabric-relay-test-secret'
    await expect(fetchRelayKey()).rejects.toMatchObject({ code: 'fabric_membership_required', status: 409 })
    await expect(registerRelayCapacity({
      enabled: false,
      endpoints: [],
      byteCap: 0,
      durationSeconds: 0,
      maxBytesPerSecond: 0,
      maxAllocations: 0,
    })).rejects.toMatchObject({ code: 'fabric_membership_required' })
  })
})
