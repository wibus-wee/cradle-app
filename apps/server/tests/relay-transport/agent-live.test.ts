import type { ChildProcess } from 'node:child_process'
import { spawn } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import type { Server } from 'node:http'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { encodeFabricEnvelope } from '@cradle/fabric-protocol'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { WebSocketServer } from 'ws'

import { AgentEnvelopePipe, probeFabricAgent } from '../../src/modules/relay-transport/agent-envelope-pipe'

/**
 * Cross-language check of the fabric-agent IPC contract against the real Go
 * agent binary (`apps/relayd/cmd/fabric-agent`). The unit tests use a fake
 * agent; this one proves the two implementations agree on framing,
 * authentication, route validation, and health probing.
 *
 * Run with the binary built:
 *   (cd apps/relayd && go build -o /tmp/fabric-agent ./cmd/fabric-agent)
 *   CRADLE_FABRIC_AGENT_BIN=/tmp/fabric-agent pnpm --filter @cradle/server exec \
 *     vitest run tests/relay-transport/agent-live
 */
const agentBinary = process.env.CRADLE_FABRIC_AGENT_BIN

interface RelayCall { path: string, headers: Record<string, string | string[] | undefined> }

class FakeRelayd {
  readonly calls: RelayCall[] = []
  private server: Server | null = null
  private sockets = new WebSocketServer({ noServer: true })

  async start(): Promise<number> {
    const server = createServer((_request, response) => {
      response.statusCode = 404
      response.end()
    })
    server.on('upgrade', (request, socket, head) => {
      this.calls.push({ path: request.url ?? '', headers: request.headers })
      this.sockets.handleUpgrade(request, socket, head, (ws) => {
        ws.on('message', (data) => {
          if (!Buffer.isBuffer(data)) {
            return
          }
          // Echo the same envelope bytes so the pipe sees an unchanged frame.
          ws.send(data)
        })
      })
    })
    this.server = server
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    return (server.address() as AddressInfo).port
  }

  async stop(): Promise<void> {
    for (const client of this.sockets.clients) {
      client.terminate()
    }
    this.sockets.close()
    const server = this.server
    if (server) {
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  }
}

function envelopeFor(route: { fabricId: string, nodeId: string, linkId: string }, seq: number, body: string): Uint8Array {
  return encodeFabricEnvelope(route, {
    seq,
    kind: 'relay_data_frame',
    priority: 'data',
    streamId: 'c1',
    payload: new TextEncoder().encode(body),
  })
}

async function waitForLocator(stateDir: string, timeoutMs = 10_000): Promise<string> {
  const locatorPath = join(stateDir, 'agent.json')
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      await readFile(locatorPath, 'utf8')
      return locatorPath
    }
    catch {
      await new Promise(resolve => setTimeout(resolve, 25))
    }
  }
  throw new Error(`Fabric agent did not publish ${locatorPath} within ${timeoutMs}ms`)
}

describe.runIf(agentBinary)('fabric-agent IPC (real Go agent)', () => {
  let stateDir: string
  let agent: ChildProcess
  let relay: FakeRelayd
  let relayPort: number
  let locatorPath: string

  beforeAll(async () => {
    stateDir = await mkdtemp(join(tmpdir(), 'cradle-fabric-agent-'))
    agent = spawn(agentBinary!, ['--state-dir', stateDir], { stdio: ['ignore', 'ignore', 'pipe'] })
    locatorPath = await waitForLocator(stateDir)
    relay = new FakeRelayd()
    relayPort = await relay.start()
  })

  afterAll(async () => {
    agent.kill('SIGTERM')
    await new Promise<void>((resolve) => {
      if (agent.exitCode !== null) {
        resolve()
        return
      }
      agent.once('exit', () => resolve())
    })
    await relay.stop()
    await rm(stateDir, { recursive: true, force: true })
  })

  it('is discovered through the locator and answers the health probe', async () => {
    const availability = await probeFabricAgent({ CRADLE_FABRIC_AGENT_LOCATOR: locatorPath })
    expect(availability.available).toBe(true)
  })

  it('carries node-role envelopes in both directions without altering them', async () => {
    const availability = await probeFabricAgent({ CRADLE_FABRIC_AGENT_LOCATOR: locatorPath })
    if (!availability.available) {
      throw new Error(`agent unavailable: ${JSON.stringify(availability)}`)
    }
    const received: Uint8Array[] = []
    const closed: string[] = []
    const pipe = new AgentEnvelopePipe({
      locator: availability.locator,
      target: {
        mode: 'node',
        relayUrl: `http://127.0.0.1:${relayPort}`,
        fabricId: 'fab-live',
        nodeId: 'node-live',
        headers: { 'X-Cradle-Fabric-Certificate': 'cert', 'X-Cradle-Fabric-Proof': 'proof' },
      },
      onEnvelope: envelope => received.push(envelope),
      onClose: event => closed.push(event.reason),
    })
    await pipe.connect()

    const outbound = envelopeFor({ fabricId: 'fab-live', nodeId: 'node-live', linkId: 'link-live' }, 7, 'hello-agent')
    pipe.send(outbound)

    const deadline = Date.now() + 5_000
    while (received.length === 0 && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    expect(closed).toEqual([])
    expect(received.length).toBeGreaterThan(0)
    expect(Buffer.from(received[0]!).equals(Buffer.from(outbound))).toBe(true)

    const call = relay.calls.find(candidate => candidate.path === '/v1/ws/nodes')
    expect(call).toBeDefined()
    expect(call!.headers['x-cradle-fabric-certificate']).toBe('cert')
    expect(call!.headers['x-cradle-fabric-proof']).toBe('proof')
    pipe.close()
  })

  it('carries controller-role envelopes on the escaped link path', async () => {
    const availability = await probeFabricAgent({ CRADLE_FABRIC_AGENT_LOCATOR: locatorPath })
    if (!availability.available) {
      throw new Error(`agent unavailable: ${JSON.stringify(availability)}`)
    }
    const received: Uint8Array[] = []
    const pipe = new AgentEnvelopePipe({
      locator: availability.locator,
      target: {
        mode: 'controller',
        relayUrl: `http://127.0.0.1:${relayPort}`,
        fabricId: 'fab-live',
        nodeId: 'node-live',
        linkId: 'link/live',
        headers: { 'X-Cradle-Fabric-Proof': 'proof-two' },
      },
      onEnvelope: envelope => received.push(envelope),
      onClose: () => {},
    })
    await pipe.connect()

    const outbound = envelopeFor({ fabricId: 'fab-live', nodeId: 'node-live', linkId: 'link/live' }, 1, 'controller-bytes')
    pipe.send(outbound)

    const deadline = Date.now() + 5_000
    while (received.length === 0 && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    expect(received.length).toBe(1)
    expect(Buffer.from(received[0]!).equals(Buffer.from(outbound))).toBe(true)
    expect(relay.calls.some(candidate => candidate.path === '/v1/ws/controllers/link%2Flive')).toBe(true)
    pipe.close()
  })

  it('rejects a link id that does not match the authenticated controller link', async () => {
    const availability = await probeFabricAgent({ CRADLE_FABRIC_AGENT_LOCATOR: locatorPath })
    if (!availability.available) {
      throw new Error(`agent unavailable: ${JSON.stringify(availability)}`)
    }
    const received: Uint8Array[] = []
    const closeReasons: string[] = []
    const pipe = new AgentEnvelopePipe({
      locator: availability.locator,
      target: {
        mode: 'controller',
        relayUrl: `http://127.0.0.1:${relayPort}`,
        fabricId: 'fab-live',
        nodeId: 'node-live',
        linkId: 'link-correct',
        headers: { 'X-Cradle-Fabric-Proof': 'proof-three' },
      },
      onEnvelope: envelope => received.push(envelope),
      // No fallback: the mismatch must surface as a link death.
      onClose: event => closeReasons.push(event.reason),
    })
    await pipe.connect()
    pipe.send(envelopeFor({ fabricId: 'fab-live', nodeId: 'node-live', linkId: 'link-other' }, 1, 'wrong-route'))

    const deadline = Date.now() + 5_000
    while (closeReasons.length === 0 && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    expect(received).toEqual([])
    expect(closeReasons.length).toBe(1)
  })

  it('keeps the pipe alive when a path message cannot be interpreted', async () => {
    // Path negotiation is optional: the agent ignores a path message it cannot
    // parse and keeps carrying envelopes. Only framing defects are fatal.
    const availability = await probeFabricAgent({ CRADLE_FABRIC_AGENT_LOCATOR: locatorPath })
    if (!availability.available) {
      throw new Error(`agent unavailable: ${JSON.stringify(availability)}`)
    }
    const received: Uint8Array[] = []
    const closeReasons: string[] = []
    const pipe = new AgentEnvelopePipe({
      locator: availability.locator,
      target: {
        mode: 'controller',
        relayUrl: `http://127.0.0.1:${relayPort}`,
        fabricId: 'fab-live',
        nodeId: 'node-live',
        linkId: 'link-path-control',
        headers: { 'X-Cradle-Fabric-Proof': 'proof-path' },
      },
      onEnvelope: envelope => received.push(envelope),
      onClose: event => closeReasons.push(event.reason),
    })
    await pipe.connect()

    pipe.sendPathControl('link-path-control', new TextEncoder().encode('not-a-path-message'))
    const outbound = envelopeFor({ fabricId: 'fab-live', nodeId: 'node-live', linkId: 'link-path-control' }, 3, 'after-bad-path-message')
    pipe.send(outbound)

    const deadline = Date.now() + 5_000
    while (received.length === 0 && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    expect(closeReasons).toEqual([])
    expect(received.length).toBeGreaterThan(0)
    expect(Buffer.from(received[0]!).equals(Buffer.from(outbound))).toBe(true)
    pipe.close()
  })

  it('refuses a wrong token without answering', async () => {
    const availability = await probeFabricAgent({ CRADLE_FABRIC_AGENT_LOCATOR: locatorPath })
    if (!availability.available) {
      throw new Error(`agent unavailable: ${JSON.stringify(availability)}`)
    }
    const callsBefore = relay.calls.length
    const closeReasons: string[] = []
    const pipe = new AgentEnvelopePipe({
      locator: { ...availability.locator, token: 'not-the-token' },
      target: { mode: 'node', relayUrl: `http://127.0.0.1:${relayPort}`, fabricId: 'fab-live', nodeId: 'node-live', headers: {} },
      onEnvelope: () => {},
      onClose: event => closeReasons.push(event.reason),
    })
    await pipe.connect()
    pipe.send(envelopeFor({ fabricId: 'fab-live', nodeId: 'node-live', linkId: 'link-live' }, 1, 'should-not-arrive'))

    const deadline = Date.now() + 5_000
    while (closeReasons.length === 0 && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    expect(closeReasons.length).toBe(1)
    // An unauthenticated pipe must never reach relayd.
    expect(relay.calls.length).toBe(callsBefore)
  })

  it('leaves no locator behind after a clean shutdown', async () => {
    agent.kill('SIGTERM')
    await new Promise<void>((resolve) => {
      if (agent.exitCode !== null) {
        resolve()
        return
      }
      agent.once('exit', () => resolve())
    })
    const availability = await probeFabricAgent({ CRADLE_FABRIC_AGENT_LOCATOR: locatorPath })
    expect(availability.available).toBe(false)
  })
})
