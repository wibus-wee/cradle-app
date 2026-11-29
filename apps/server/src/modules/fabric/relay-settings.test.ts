import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { createServerContractApp } from '../../app'
import { shutdownInfra } from '../../infra'
import { AgentEnvelopePipe } from '../relay-transport/agent-envelope-pipe'
import { clearRelayAccounting, recordRelayStatus } from './relay-accounting'
import {
  getRelaySettings,
  getRelayVolunteerConfig,
  registerRelaySettingsListener,
  updateRelaySettings,
} from './service'

/*
 * The volunteer posture used to be env-only. These tests cover the setting that
 * replaced it: what `GET` and `PATCH /fabric/relay` answer, where the document
 * lives, and that a change reaches the two things that consume it — the live
 * agent pipe and relayd's capacity registration — through the registered donor
 * runtime.
 */

const RELAY_ENV_KEYS = [
  'CRADLE_FABRIC_RELAY_VOLUNTEER',
  'CRADLE_FABRIC_RELAY_ENDPOINTS',
  'CRADLE_FABRIC_RELAY_BYTE_CAP',
  'CRADLE_FABRIC_RELAY_DURATION_SECONDS',
  'CRADLE_FABRIC_RELAY_MAX_BYTES_PER_SECOND',
  'CRADLE_FABRIC_RELAY_MAX_ALLOCATIONS',
] as const

const ENV_CAPS = {
  byteCap: 10_737_418_240,
  durationSeconds: 7_200,
  maxBytesPerSecond: 8_388_608,
  maxAllocations: 8,
}

describe('fabric relay settings', () => {
  let dataDir = ''
  const previousEnv = new Map<string, string | undefined>()

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'cradle-fabric-relay-settings-'))
    for (const key of RELAY_ENV_KEYS) {
      previousEnv.set(key, process.env[key])
      delete process.env[key]
    }
    process.env.CRADLE_DATA_DIR = dataDir
    clearRelayAccounting()
  })

  afterEach(() => {
    shutdownInfra()
    clearRelayAccounting()
    for (const [key, value] of previousEnv) {
      if (value === undefined) {
        delete process.env[key]
      }
      else {
        process.env[key] = value
      }
    }
    previousEnv.clear()
    rmSync(dataDir, { recursive: true, force: true })
    dataDir = ''
  })

  async function relayRoute(method: 'GET' | 'PATCH', body?: unknown): Promise<{ status: number, body: unknown }> {
    // The runtime HTTP plugins carry the error contract these assertions check:
    // without them Elysia answers a thrown AppError as plain text.
    const server = await createServerContractApp({ includeRuntimeHttpPlugins: true })
    const response = await server.handle(new Request('http://localhost/fabric/relay', {
      method,
      ...(body === undefined
        ? {}
        : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
    }))
    return { status: response.status, body: await response.json() }
  }

  it('defaults to the environment posture and reports no accounting yet', async () => {
    process.env.CRADLE_FABRIC_RELAY_VOLUNTEER = 'true'
    process.env.CRADLE_FABRIC_RELAY_ENDPOINTS = '198.51.100.7:8787'
    process.env.CRADLE_FABRIC_RELAY_MAX_ALLOCATIONS = '3'

    const response = await relayRoute('GET')
    expect(response.status).toBe(200)
    expect(response.body).toEqual({
      volunteer: true,
      endpoints: ['198.51.100.7:8787'],
      caps: { ...ENV_CAPS, maxAllocations: 3 },
      accounting: null,
    })
  })

  it('saves a patch, merges caps, and keeps the environment from overriding it', async () => {
    const patched = await relayRoute('PATCH', {
      volunteer: true,
      endpoints: ['203.0.113.7:8787', '[2001:db8::1]:8788'],
      caps: { maxAllocations: 2 },
    })

    expect(patched.status).toBe(200)
    expect(patched.body).toEqual({
      volunteer: true,
      endpoints: ['203.0.113.7:8787', '[2001:db8::1]:8788'],
      // The three caps the patch did not mention keep their previous values.
      caps: { ...ENV_CAPS, maxAllocations: 2 },
      accounting: null,
    })

    // The document is this module's own file, next to the Fabric data.
    expect(JSON.parse(readFileSync(join(dataDir, 'fabric', 'relay.json'), 'utf8'))).toEqual({
      volunteer: true,
      endpoints: ['203.0.113.7:8787', '[2001:db8::1]:8788'],
      caps: { ...ENV_CAPS, maxAllocations: 2 },
    })

    // A restart with a different environment still serves the saved setting:
    // the environment only seeds a Node that has never been configured.
    process.env.CRADLE_FABRIC_RELAY_VOLUNTEER = 'false'
    process.env.CRADLE_FABRIC_RELAY_ENDPOINTS = '198.51.100.9:8787'
    shutdownInfra()

    const reloaded = await relayRoute('GET')
    expect(reloaded.body).toMatchObject({
      volunteer: true,
      endpoints: ['203.0.113.7:8787', '[2001:db8::1]:8788'],
      caps: { ...ENV_CAPS, maxAllocations: 2 },
    })
    expect(getRelayVolunteerConfig()).toEqual({
      enabled: true,
      endpoints: ['203.0.113.7:8787', '[2001:db8::1]:8788'],
      caps: { ...ENV_CAPS, maxAllocations: 2 },
    })
  })

  it('refuses a volunteer with nothing to advertise', async () => {
    const response = await relayRoute('PATCH', { volunteer: true })
    expect(response.status).toBe(400)
    expect(response.body).toMatchObject({
      code: 'fabric_relay_endpoints_required',
      message: expect.stringContaining('at least one reachable host:port'),
    })
  })

  it('rejects endpoints and caps relayd could not honour', async () => {
    const endpoint = await relayRoute('PATCH', { volunteer: true, endpoints: ['203.0.113.7:99999'] })
    expect(endpoint.status).toBe(400)
    expect(endpoint.body).toMatchObject({
      code: 'fabric_relay_settings_invalid',
      message: expect.stringContaining('host:port'),
    })

    const noPort = await relayRoute('PATCH', { volunteer: true, endpoints: ['relay.example'] })
    expect(noPort.status).toBe(400)

    const concurrency = await relayRoute('PATCH', { caps: { maxAllocations: 0 } })
    expect(concurrency.status).toBe(400)

    const tooMany = await relayRoute('PATCH', { caps: { maxAllocations: 65 } })
    expect(tooMany.status).toBe(400)

    // Nothing was saved by any of the refusals.
    expect(getRelaySettings()).toEqual({ volunteer: false, endpoints: [], caps: ENV_CAPS, accounting: null })
  })

  it('applies a change to the donor runtime and withdraws on disable', async () => {
    const applications: string[] = []
    const unregister = registerRelaySettingsListener(() => {
      const posture = getRelayVolunteerConfig()
      applications.push(posture.enabled ? `volunteer:${posture.endpoints.join(',')}` : 'withdraw')
    })

    try {
      await relayRoute('PATCH', { volunteer: true, endpoints: ['203.0.113.7:8787'] })
      expect(applications).toEqual(['volunteer:203.0.113.7:8787'])

      // Clearing the endpoints withdraws through the same route, which is what
      // makes the node connector send `relay-config { enabled: false }` and
      // `relay-capacity { enabled: false }`.
      await relayRoute('PATCH', { volunteer: false })
      expect(applications).toEqual(['volunteer:203.0.113.7:8787', 'withdraw'])
      expect(getRelayVolunteerConfig().enabled).toBe(false)
    }
    finally {
      unregister()
    }
  })

  it('withdrawing a donation drops the accounting it produced', async () => {
    recordRelayStatus({
      nodeId: 'node-donor',
      uptimeSeconds: 42,
      active: 0,
      expired: 1,
      rejected: 0,
      bytesForwarded: 2048,
      datagramsForwarded: 8,
      datagramsDropped: 0,
      allocations: [],
    })
    expect((await relayRoute('GET')).body).toMatchObject({ accounting: { nodeId: 'node-donor', bytesForwarded: 2048 } })

    await relayRoute('PATCH', { volunteer: false })
    expect((await relayRoute('GET')).body).toMatchObject({ accounting: null })
  })

  it('persists nothing when the caller changes nothing', async () => {
    // A no-op patch still writes the resolved document; the file is the
    // authority from then on, so an operator sees exactly what is applied.
    await updateRelaySettings({})
    expect(getRelaySettings()).toEqual({ volunteer: false, endpoints: [], caps: ENV_CAPS, accounting: null })
    expect(JSON.parse(readFileSync(join(dataDir, 'fabric', 'relay.json'), 'utf8'))).toMatchObject({ volunteer: false })
  })
})

/*
 * The donor's accounting reaches the Cradle Server as one `relay-status` IPC
 * frame. The fake agent below speaks the real framing — length-prefixed frames,
 * `type:u8 = 1` for path control — so this proves the frame is parsed and lands
 * in `GET /fabric/relay`, not that a hand-built object does.
 */
describe('fabric relay-status accounting', () => {
  const REPORTED = {
    type: 'relay-status',
    nodeId: 'node-donor',
    uptimeSeconds: 42,
    active: 1,
    expired: 2,
    rejected: 3,
    bytesForwarded: 65_536,
    datagramsForwarded: 32,
    datagramsDropped: 5,
    allocations: [
      {
        allocationId: 'alr_1',
        fabricId: 'fabric-relay',
        linkId: 'link-1',
        bytes: 65_536,
        forwarded: 32,
        throttled: 5,
        byteCap: 10_737_418_240,
        maxBytesPerSecond: 8_388_608,
        expiresAt: 1_764_007_200,
      },
    ],
  }

  let dataDir = ''
  let closeAgent: (() => Promise<void>) | undefined

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'cradle-fabric-relay-status-'))
    process.env.CRADLE_DATA_DIR = dataDir
    clearRelayAccounting()
  })

  afterEach(async () => {
    await closeAgent?.()
    closeAgent = undefined
    shutdownInfra()
    clearRelayAccounting()
    rmSync(dataDir, { recursive: true, force: true })
    dataDir = ''
  })

  it('parses a donor relay-status frame into the GET /fabric/relay response', async () => {
    const agent = await startReportingAgent(REPORTED)
    closeAgent = agent.close
    let reported = false
    const pipe = new AgentEnvelopePipe({
      locator: { path: 'inline', port: agent.port, token: 'relay-status-token' },
      target: { mode: 'node', relayUrl: 'http://127.0.0.1:8787', fabricId: 'fabric-relay', nodeId: 'node-local', headers: {} },
      onEnvelope: () => {},
      onClose: () => {},
      onRelayStatus: (snapshot) => {
        recordRelayStatus(snapshot)
        reported = true
      },
    })
    await pipe.connect()
    await waitUntil(() => reported, 'the relay-status frame')

    const server = await createServerContractApp()
    const response = await server.handle(new Request('http://localhost/fabric/relay'))
    const body = await response.json() as Record<string, unknown>
    expect(body.accounting).toEqual({
      nodeId: 'node-donor',
      uptimeSeconds: 42,
      active: 1,
      expired: 2,
      rejected: 3,
      bytesForwarded: 65_536,
      datagramsForwarded: 32,
      datagramsDropped: 5,
      allocations: REPORTED.allocations,
      observedAt: expect.any(Number),
      stale: false,
    })
    pipe.close()
  })
})

/** One control frame body: `type:u8 = 1`, `payloadLength:u16`, UTF-8 JSON. */
function controlBody(message: Record<string, unknown>): Buffer {
  const json = Buffer.from(JSON.stringify(message), 'utf8')
  const body = Buffer.allocUnsafe(3 + json.byteLength)
  body[0] = 1
  body.writeUInt16BE(json.byteLength, 1)
  json.copy(body, 3)
  return body
}

/** One IPC frame: big-endian 32-bit length, then the body. */
function ipcFrame(body: Buffer): Buffer {
  const frame = Buffer.allocUnsafe(4 + body.byteLength)
  frame.writeUInt32BE(body.byteLength, 0)
  body.copy(frame, 4)
  return frame
}

/**
 * A loopback agent that reports one relay-status frame as soon as it is
 * authenticated, then keeps the pipe open.
 */
async function startReportingAgent(
  snapshot: Record<string, unknown>,
): Promise<{ port: number, close: () => Promise<void> }> {
  const sockets = new Set<net.Socket>()
  const server = net.createServer((socket) => {
    sockets.add(socket)
    socket.on('error', () => {})
    let pending = Buffer.alloc(0)
    let authenticated = false
    socket.on('data', (chunk: Buffer) => {
      pending = Buffer.concat([pending, chunk])
      while (pending.byteLength >= 4) {
        const length = pending.readUInt32BE(0)
        if (pending.byteLength < 4 + length) {
          return
        }
        pending = pending.subarray(4 + length)
        if (!authenticated) {
          authenticated = true
          socket.write(ipcFrame(controlBody(snapshot)))
        }
      }
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  return {
    port: (server.address() as AddressInfo).port,
    close: () => new Promise<void>((resolve) => {
      for (const socket of sockets) {
        socket.destroy()
      }
      server.close(() => resolve())
    }),
  }
}

async function waitUntil(condition: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 5_000
  while (!condition()) {
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for ${what}`)
    }
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}
