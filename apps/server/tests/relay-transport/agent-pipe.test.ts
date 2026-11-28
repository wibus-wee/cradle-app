import { once } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'
import { WebSocketServer } from 'ws'

import {
  AgentEnvelopePipe,
  FABRIC_AGENT_LOCATOR_ENV,
  FABRIC_AGENT_MAX_FRAME_BYTES,
  probeFabricAgent,
} from '../../src/modules/relay-transport/agent-envelope-pipe'
import type { EnvelopePipeCallbacks, EnvelopePipeCloseEvent, FabricRelayTarget } from '../../src/modules/relay-transport/envelope-pipe'
import { openEnvelopePipe } from '../../src/modules/relay-transport/envelope-pipe'

/*
 * The fake agent below speaks apps/relayd/protocol/README.md § "Fabric agent
 * IPC" independently of the client: one length-prefixed JSON auth frame, then
 * length-prefixed v3 envelopes in both directions, plus `GET /healthz` on the
 * same port.
 */

const TOKEN = 'test-ipc-token'

class EnvelopeLog {
  private readonly items: Buffer[] = []
  private readonly waiters: Array<(envelope: Buffer) => void> = []

  push(envelope: Buffer): void {
    const waiter = this.waiters.shift()
    if (waiter) {
      waiter(envelope)
      return
    }
    this.items.push(envelope)
  }

  wait(label: string): Promise<Buffer> {
    const ready = this.items.shift()
    if (ready) {
      return Promise.resolve(ready)
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`fake agent never received ${label}`)), 5_000)
      timer.unref?.()
      this.waiters.push((envelope) => {
        clearTimeout(timer)
        resolve(envelope)
      })
    })
  }
}

interface FakeAgentConnection {
  auth: Record<string, unknown>
  envelopes: EnvelopeLog
  socket: net.Socket
  sendEnvelope: (envelope: Uint8Array) => void
}

interface FakeAgent {
  port: number
  connections: FakeAgentConnection[]
  healthChecks: number
  close: () => Promise<void>
}

interface FakeAgentOptions {
  token?: string
  /** `false` answers the health probe with 503. */
  healthy?: boolean
  onAuth?: (connection: FakeAgentConnection, auth: Record<string, unknown>) => void
}

function encodeFrame(body: Uint8Array): Buffer {
  const frame = Buffer.allocUnsafe(4 + body.byteLength)
  frame.writeUInt32BE(body.byteLength, 0)
  Buffer.from(body.buffer, body.byteOffset, body.byteLength).copy(frame, 4)
  return frame
}

function attachFrameReader(socket: net.Socket, initial: Buffer, onFrame: (body: Buffer) => void): void {
  let pending = initial
  const drain = () => {
    while (pending.byteLength >= 4) {
      const length = pending.readUInt32BE(0)
      if (pending.byteLength < 4 + length) {
        return
      }
      onFrame(Buffer.from(pending.subarray(4, 4 + length)))
      pending = pending.subarray(4 + length)
    }
  }
  drain()
  socket.on('data', (chunk: Buffer) => {
    pending = pending.byteLength === 0 ? chunk : Buffer.concat([pending, chunk])
    drain()
  })
}

async function startFakeAgent(options: FakeAgentOptions = {}): Promise<FakeAgent> {
  const token = options.token ?? TOKEN
  const connections: FakeAgentConnection[] = []
  const state = { healthChecks: 0 }

  const server = net.createServer((socket) => {
    let head = Buffer.alloc(0)
    const onPreamble = (chunk: Buffer) => {
      head = Buffer.concat([head, chunk])
      if (head.byteLength < 4) {
        return
      }
      socket.off('data', onPreamble)

      // A connection whose first four bytes are `GET ` is a health probe.
      if (head.subarray(0, 4).toString('latin1') === 'GET ') {
        state.healthChecks += 1
        socket.end(options.healthy === false
          ? 'HTTP/1.1 503 Service Unavailable\r\ncontent-length: 0\r\nconnection: close\r\n\r\n'
          : 'HTTP/1.1 200 OK\r\ncontent-length: 2\r\nconnection: close\r\n\r\nok')
        return
      }

      const connection: FakeAgentConnection = {
        auth: {},
        envelopes: new EnvelopeLog(),
        socket,
        sendEnvelope: (envelope) => {
          if (!socket.destroyed) {
            socket.write(encodeFrame(envelope))
          }
        },
      }
      connections.push(connection)

      let authenticated = false
      attachFrameReader(socket, head, (body) => {
        if (!authenticated) {
          authenticated = true
          const auth = JSON.parse(body.toString('utf8')) as Record<string, unknown>
          if (auth.token !== token) {
            // Wrong token: close without a reply, exactly like the agent.
            socket.destroy()
            return
          }
          connection.auth = auth
          options.onAuth?.(connection, auth)
          return
        }
        connection.envelopes.push(Buffer.from(body))
      })
    }
    socket.on('data', onPreamble)
  })

  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address() as AddressInfo
  return {
    port: address.port,
    connections,
    get healthChecks() {
      return state.healthChecks
    },
    close: () => new Promise<void>((resolve) => {
      for (const connection of connections) {
        connection.socket.destroy()
      }
      server.close(() => resolve())
    }),
  }
}

interface MockRelay {
  url: string
  paths: string[]
  received: Buffer[]
  close: () => Promise<void>
}

async function startMockRelay(): Promise<MockRelay> {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  await once(server, 'listening')
  const address = server.address() as AddressInfo
  const paths: string[] = []
  const received: Buffer[] = []
  const sockets: Array<{ terminate: () => void }> = []
  server.on('connection', (socket, request) => {
    paths.push(request.url ?? '')
    sockets.push(socket)
    socket.on('message', (data) => {
      received.push(Buffer.from(data as Buffer))
    })
  })
  return {
    url: `http://127.0.0.1:${address.port}`,
    paths,
    received,
    close: () => new Promise<void>((resolve) => {
      sockets.forEach(socket => socket.terminate())
      server.close(() => resolve())
    }),
  }
}

const tempDirs: string[] = []

/** Write a real locator directory: `agent.json` plus the mode-0600 token file. */
async function writeLocator(port: number, options: { token?: string, pid?: number } = {}): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'cradle-fabric-agent-'))
  tempDirs.push(dir)
  await writeFile(join(dir, 'ipc-token'), `${options.token ?? TOKEN}\n`, { mode: 0o600 })
  const locatorPath = join(dir, 'agent.json')
  await writeFile(
    locatorPath,
    JSON.stringify({ version: 1, port, tokenFile: 'ipc-token', pid: options.pid ?? process.pid }),
    { mode: 0o600 },
  )
  return locatorPath
}

/** Deterministic pseudo-random bytes, distinct per seed. */
function bytesOf(length: number, seed = 1): Uint8Array {
  const bytes = new Uint8Array(length)
  let state = seed
  for (let index = 0; index < length; index += 1) {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648
    bytes[index] = state % 256
  }
  return bytes
}

async function waitUntil(predicate: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 5_000
  while (Date.now() < deadline) {
    if (predicate()) {
      return
    }
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  throw new Error(`timed out waiting for ${label}`)
}

function withTimeout<T>(promise: Promise<T>, label: string): Promise<T> {
  return Promise.race([
    promise,
    new Promise<never>((_resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timed out waiting for ${label}`)), 5_000)
      timer.unref?.()
    }),
  ])
}

function closeWatcher(): { callbacks: EnvelopePipeCallbacks, envelopes: Buffer[], closed: () => Promise<EnvelopePipeCloseEvent> } {
  const envelopes: Buffer[] = []
  let resolveClose: (event: EnvelopePipeCloseEvent) => void = () => {}
  const closed = new Promise<EnvelopePipeCloseEvent>((resolve) => {
    resolveClose = resolve
  })
  return {
    envelopes,
    closed: () => closed,
    callbacks: {
      onEnvelope: envelope => envelopes.push(Buffer.from(envelope)),
      onClose: event => resolveClose(event),
    },
  }
}

async function waitForAuth(agent: FakeAgent): Promise<FakeAgentConnection> {
  await waitUntil(() => agent.connections.length === 1, 'the IPC connection')
  const connection = agent.connections[0]
  await waitUntil(() => Object.keys(connection.auth).length > 0, 'the auth frame')
  return connection
}

function nodeTarget(relayUrl: string): FabricRelayTarget {
  return {
    mode: 'node',
    relayUrl,
    fabricId: 'fabric-1',
    nodeId: 'node-1',
    headers: { 'x-cradle-fabric-certificate': 'cert', 'x-cradle-fabric-proof': 'proof' },
  }
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

describe('fabric agent envelope pipe', () => {
  it('opens a node pipe with the canonical auth frame and carries envelopes byte-identically', async () => {
    const agent = await startFakeAgent()
    const watcher = closeWatcher()
    const pipe = await openEnvelopePipe({
      target: nodeTarget('http://127.0.0.1:8787'),
      callbacks: watcher.callbacks,
      env: { [FABRIC_AGENT_LOCATOR_ENV]: await writeLocator(agent.port) },
    })
    expect(pipe.transport).toBe('agent')

    const connection = await waitForAuth(agent)
    expect(connection.auth).toEqual({
      version: 1,
      token: TOKEN,
      role: 'node',
      relayUrl: 'http://127.0.0.1:8787',
      fabricId: 'fabric-1',
      nodeId: 'node-1',
      headers: { 'x-cradle-fabric-certificate': 'cert', 'x-cradle-fabric-proof': 'proof' },
    })

    const outbound = bytesOf(4096, 3)
    pipe.send(outbound)
    const delivered = await connection.envelopes.wait('the outbound envelope')
    expect(delivered.equals(Buffer.from(outbound))).toBe(true)

    const inbound = bytesOf(8192, 7)
    connection.sendEnvelope(inbound)
    await waitUntil(() => watcher.envelopes.length === 1, 'the inbound envelope')
    expect(watcher.envelopes[0].equals(Buffer.from(inbound))).toBe(true)

    pipe.close()
    await agent.close()
  })

  it('sends a controller auth frame with the base relay URL and the link id', async () => {
    const agent = await startFakeAgent()
    const pipe = await openEnvelopePipe({
      target: {
        mode: 'controller',
        relayUrl: 'https://relay.example:8443',
        fabricId: 'fabric-1',
        nodeId: 'node-1',
        linkId: 'link/1 x',
        headers: { 'x-cradle-fabric-proof': 'proof' },
      },
      callbacks: closeWatcher().callbacks,
      env: { [FABRIC_AGENT_LOCATOR_ENV]: await writeLocator(agent.port) },
    })

    expect((await waitForAuth(agent)).auth).toEqual({
      version: 1,
      token: TOKEN,
      role: 'controller',
      relayUrl: 'https://relay.example:8443',
      fabricId: 'fabric-1',
      nodeId: 'node-1',
      linkId: 'link/1 x',
      headers: { 'x-cradle-fabric-proof': 'proof' },
    })

    pipe.close()
    await agent.close()
  })

  it('falls back to relayd WebSockets when the agent refuses the token, with the escaped link path', async () => {
    const agent = await startFakeAgent({ token: 'a-different-token' })
    const relay = await startMockRelay()
    const warn = vi.fn()
    const watcher = closeWatcher()

    const pipe = await openEnvelopePipe({
      target: {
        mode: 'controller',
        relayUrl: relay.url,
        fabricId: 'fabric-1',
        nodeId: 'node-1',
        linkId: 'link/1 x',
        headers: {},
      },
      callbacks: watcher.callbacks,
      env: { [FABRIC_AGENT_LOCATOR_ENV]: await writeLocator(agent.port) },
      logger: { warn },
      fallbackState: { lastReportedAt: null },
    })

    await waitUntil(() => pipe.transport === 'websocket', 'the WebSocket fallback')
    expect(relay.paths).toEqual(['/v1/ws/controllers/link%2F1%20x'])
    expect(warn).toHaveBeenCalledTimes(1)
    expect(String(warn.mock.calls[0][1]?.reason)).toContain('before the first envelope')

    const outbound = bytesOf(128, 5)
    pipe.send(outbound)
    await waitUntil(() => relay.received.length === 1, 'the relay envelope')
    expect(relay.received[0].equals(Buffer.from(outbound))).toBe(true)

    pipe.close()
    await relay.close()
    await agent.close()
  })

  it('retries the same attempt over WebSockets when the agent closes before any envelope', async () => {
    const agent = await startFakeAgent({
      onAuth: connection => connection.socket.destroy(),
    })
    const relay = await startMockRelay()
    const warn = vi.fn()

    const pipe = await openEnvelopePipe({
      target: nodeTarget(relay.url),
      callbacks: closeWatcher().callbacks,
      env: { [FABRIC_AGENT_LOCATOR_ENV]: await writeLocator(agent.port) },
      logger: { warn },
      fallbackState: { lastReportedAt: null },
    })

    await waitUntil(() => pipe.transport === 'websocket', 'the direct WebSocket pipe')
    expect(relay.paths).toEqual(['/v1/ws/nodes'])
    expect(warn).toHaveBeenCalledTimes(1)

    pipe.send(bytesOf(64, 13))
    await waitUntil(() => relay.received.length === 1, 'the relay envelope')
    expect(relay.received[0].equals(Buffer.from(bytesOf(64, 13)))).toBe(true)

    pipe.close()
    await relay.close()
    await agent.close()
  })

  it('surfaces a close after envelopes have flowed as a normal link death', async () => {
    const agent = await startFakeAgent({
      onAuth: (connection) => {
        connection.sendEnvelope(bytesOf(32, 17))
        setTimeout(() => connection.socket.destroy(), 20).unref?.()
      },
    })
    const relay = await startMockRelay()
    const warn = vi.fn()
    const watcher = closeWatcher()

    const pipe = await openEnvelopePipe({
      target: nodeTarget(relay.url),
      callbacks: watcher.callbacks,
      env: { [FABRIC_AGENT_LOCATOR_ENV]: await writeLocator(agent.port) },
      logger: { warn },
      fallbackState: { lastReportedAt: null },
    })

    const event = await withTimeout(watcher.closed(), 'the pipe close')
    expect(event.code).toBeNull()
    expect(pipe.transport).toBe('agent')
    expect(relay.paths).toEqual([])
    expect(warn).not.toHaveBeenCalled()

    await relay.close()
    await agent.close()
  })

  it('uses WebSockets only when the health probe fails', async () => {
    const agent = await startFakeAgent({ healthy: false })
    const relay = await startMockRelay()
    const warn = vi.fn()

    const pipe = await openEnvelopePipe({
      target: nodeTarget(relay.url),
      callbacks: closeWatcher().callbacks,
      env: { [FABRIC_AGENT_LOCATOR_ENV]: await writeLocator(agent.port) },
      logger: { warn },
      fallbackState: { lastReportedAt: null },
    })

    expect(pipe.transport).toBe('websocket')
    expect(agent.connections).toHaveLength(0)
    expect(agent.healthChecks).toBe(1)
    expect(String(warn.mock.calls[0][1]?.reason)).toContain('503')

    pipe.close()
    await relay.close()
    await agent.close()
  })

  it('uses WebSockets only when no locator is configured, without warning', async () => {
    const relay = await startMockRelay()
    const warn = vi.fn()

    const pipe = await openEnvelopePipe({
      target: nodeTarget(relay.url),
      callbacks: closeWatcher().callbacks,
      env: {},
      logger: { warn },
      fallbackState: { lastReportedAt: null },
    })

    expect(pipe.transport).toBe('websocket')
    expect(warn).not.toHaveBeenCalled()

    pipe.close()
    await relay.close()
  })

  it('treats a dead locator pid and an unreadable locator as unavailable', async () => {
    const relay = await startMockRelay()
    const warn = vi.fn()
    const deadPid = await writeLocator(1, { pid: 4_194_304 })

    const deadPipe = await openEnvelopePipe({
      target: nodeTarget(relay.url),
      callbacks: closeWatcher().callbacks,
      env: { [FABRIC_AGENT_LOCATOR_ENV]: deadPid },
      logger: { warn },
      fallbackState: { lastReportedAt: null },
    })
    expect(deadPipe.transport).toBe('websocket')
    expect(String(warn.mock.calls[0][1]?.reason)).toContain('is not running')
    deadPipe.close()

    const missingPipe = await openEnvelopePipe({
      target: nodeTarget(relay.url),
      callbacks: closeWatcher().callbacks,
      env: { [FABRIC_AGENT_LOCATOR_ENV]: join(tmpdir(), 'cradle-no-such-agent.json') },
      logger: { warn },
      fallbackState: { lastReportedAt: null },
    })
    expect(missingPipe.transport).toBe('websocket')
    expect(warn).toHaveBeenCalledTimes(2)
    missingPipe.close()

    await relay.close()
  })

  it('rate-limits the fallback warning to one per minute', async () => {
    const agent = await startFakeAgent({ healthy: false })
    const relay = await startMockRelay()
    const warn = vi.fn()
    const fallbackState: { lastReportedAt: number | null } = { lastReportedAt: null }
    const locatorPath = await writeLocator(agent.port)

    for (let attempt = 0; attempt < 3; attempt += 1) {
      const pipe = await openEnvelopePipe({
        target: nodeTarget(relay.url),
        callbacks: closeWatcher().callbacks,
        env: { [FABRIC_AGENT_LOCATOR_ENV]: locatorPath },
        logger: { warn },
        fallbackState,
      })
      expect(pipe.transport).toBe('websocket')
      pipe.close()
    }

    expect(warn).toHaveBeenCalledTimes(1)
    await relay.close()
    await agent.close()
  })

  it('closes the pipe when the agent frames more than the 1 MiB limit', async () => {
    const agent = await startFakeAgent({
      onAuth: (connection) => {
        const header = Buffer.alloc(4)
        header.writeUInt32BE(FABRIC_AGENT_MAX_FRAME_BYTES + 1, 0)
        connection.socket.write(header)
      },
    })
    const watcher = closeWatcher()
    const pipe = new AgentEnvelopePipe({
      ...watcher.callbacks,
      locator: { path: 'inline', port: agent.port, token: TOKEN },
      target: nodeTarget('http://127.0.0.1:8787'),
    })

    await pipe.connect()
    const event = await withTimeout(watcher.closed(), 'the oversized frame close')
    expect(event.code).toBeNull()
    expect(event.reason).toContain(String(FABRIC_AGENT_MAX_FRAME_BYTES))

    await agent.close()
  })

  it('closes the pipe on a zero-length frame', async () => {
    const agent = await startFakeAgent({
      onAuth: (connection) => {
        connection.socket.write(Buffer.alloc(4))
      },
    })
    const watcher = closeWatcher()
    const pipe = new AgentEnvelopePipe({
      ...watcher.callbacks,
      locator: { path: 'inline', port: agent.port, token: TOKEN },
      target: nodeTarget('http://127.0.0.1:8787'),
    })

    await pipe.connect()
    const event = await withTimeout(watcher.closed(), 'the zero-length frame close')
    expect(event.reason).toContain('is outside 1..')

    await agent.close()
  })

  it('derives the locator from the data directory when no locator is configured', async () => {
    // No agent at all: absence is "not configured", not a failure to report.
    const emptyDataDir = await mkdtemp(join(tmpdir(), 'cradle-agent-absent-'))
    tempDirs.push(emptyDataDir)
    const absent = await probeFabricAgent({ CRADLE_DATA_DIR: emptyDataDir })
    expect(absent).toEqual({ available: false, configured: false })

    // An agent that publishes under <dataDir>/fabric-agent is discovered
    // without any injected environment, which is how desktop and a headless
    // server agree on the path.
    const agent = await startFakeAgent()
    const dataDir = await mkdtemp(join(tmpdir(), 'cradle-agent-present-'))
    tempDirs.push(dataDir)
    const stateDir = join(dataDir, 'fabric-agent')
    await mkdir(stateDir, { recursive: true })
    await writeFile(join(stateDir, 'ipc-token'), `${TOKEN}\n`, { mode: 0o600 })
    await writeFile(
      join(stateDir, 'agent.json'),
      JSON.stringify({ version: 1, port: agent.port, tokenFile: 'ipc-token', pid: process.pid }),
      { mode: 0o600 },
    )

    const present = await probeFabricAgent({ CRADLE_DATA_DIR: dataDir })
    expect(present.available).toBe(true)
    if (present.available) {
      expect(present.locator.port).toBe(agent.port)
      expect(present.locator.token).toBe(TOKEN)
    }
    await agent.close()
  })

  it('refuses to write an envelope above the frame limit', async () => {
    const agent = await startFakeAgent()
    const watcher = closeWatcher()
    const pipe = new AgentEnvelopePipe({
      ...watcher.callbacks,
      locator: { path: 'inline', port: agent.port, token: TOKEN },
      target: nodeTarget('http://127.0.0.1:8787'),
    })

    await pipe.connect()
    pipe.send(new Uint8Array(FABRIC_AGENT_MAX_FRAME_BYTES + 1))

    const event = await withTimeout(watcher.closed(), 'the oversized envelope close')
    expect(event.reason).toContain('exceeds the fabric agent frame limit')

    await agent.close()
  })
})
