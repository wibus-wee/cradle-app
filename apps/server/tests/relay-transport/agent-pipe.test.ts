import { once } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'
import { WebSocketServer } from 'ws'

import type { RelayStatusSnapshot } from '../../src/modules/fabric/relay-accounting'
import {
  AgentEnvelopePipe,
  FABRIC_AGENT_LOCATOR_ENV,
  FABRIC_AGENT_MAX_FRAME_BYTES,
  probeFabricAgent,
} from '../../src/modules/relay-transport/agent-envelope-pipe'
import type { EnvelopePipeCallbacks, EnvelopePipeCloseEvent, FabricRelayTarget, RelayAgentConfig } from '../../src/modules/relay-transport/envelope-pipe'
import { openEnvelopePipe } from '../../src/modules/relay-transport/envelope-pipe'

/*
 * The fake agent below speaks apps/relayd/protocol/README.md § "Fabric agent
 * IPC" independently of the client: one length-prefixed JSON auth frame, then
 * length-prefixed frames whose type byte selects a complete v3 envelope (`3`)
 * or a path-control message (`1`), plus `GET /healthz` on the same port.
 */

const TOKEN = 'test-ipc-token'

/** IPC frame type byte for a path-control frame; a v3 envelope starts with `3`. */
const PATH_CONTROL_FRAME_TYPE = 1
const ENVELOPE_FRAME_TYPE = 3

class EnvelopeLog<T = Buffer> {
  private readonly items: T[] = []
  private readonly waiters: Array<(item: T) => void> = []

  push(item: T): void {
    const waiter = this.waiters.shift()
    if (waiter) {
      waiter(item)
      return
    }
    this.items.push(item)
  }

  wait(label: string): Promise<T> {
    const ready = this.items.shift()
    if (ready !== undefined) {
      return Promise.resolve(ready)
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`fake agent never received ${label}`)), 5_000)
      timer.unref?.()
      this.waiters.push((item) => {
        clearTimeout(timer)
        resolve(item)
      })
    })
  }
}

interface FakeAgentConnection {
  auth: Record<string, unknown>
  envelopes: EnvelopeLog
  /** Raw path-control frame bodies as received, for wire-shape assertions. */
  pathControlFrames: Buffer[]
  /** Decoded `{ linkId, payload }` per received path-control frame. */
  pathControl: EnvelopeLog<FakePathMessage>
  /** Every received frame whose JSON `type` is not `path-message`, in order. */
  controlMessages: Array<Record<string, unknown>>
  socket: net.Socket
  sendEnvelope: (envelope: Uint8Array) => void
  sendPathControl: (linkId: string, payload: Uint8Array) => void
  sendControl: (message: Record<string, unknown>) => void
}

interface FakePathMessage {
  linkId: string
  payload: Buffer
}

/** One path-control frame body: `type:u8 = 1`, `payloadLength:u16`, UTF-8 JSON. */
function encodePathControlBody(linkId: string, payload: Uint8Array): Buffer {
  const json = Buffer.from(JSON.stringify({
    type: 'path-message',
    linkId,
    payload: Buffer.from(payload).toString('base64url'),
  }), 'utf8')
  const body = Buffer.allocUnsafe(3 + json.byteLength)
  body[0] = PATH_CONTROL_FRAME_TYPE
  body.writeUInt16BE(json.byteLength, 1)
  json.copy(body, 3)
  return body
}

/** One path-control frame body carrying any JSON message. */
function encodeControlBody(message: Record<string, unknown>): Buffer {
  const json = Buffer.from(JSON.stringify(message), 'utf8')
  const body = Buffer.allocUnsafe(3 + json.byteLength)
  body[0] = PATH_CONTROL_FRAME_TYPE
  body.writeUInt16BE(json.byteLength, 1)
  json.copy(body, 3)
  return body
}

/** JSON payload of one path-control body, with the framing validated. */
function decodeControlBodyJson(body: Buffer): Record<string, unknown> {
  if (body[0] !== PATH_CONTROL_FRAME_TYPE) {
    throw new Error(`not a path-control frame: type ${body[0]}`)
  }
  const length = body.readUInt16BE(1)
  if (3 + length !== body.byteLength) {
    throw new Error(`path-control frame declares ${length} bytes in ${body.byteLength}`)
  }
  return JSON.parse(body.subarray(3).toString('utf8')) as Record<string, unknown>
}

/** Decode one path-control body the fake agent received; throws on broken framing. */
function decodePathControlBody(body: Buffer): FakePathMessage {
  if (body[0] !== PATH_CONTROL_FRAME_TYPE) {
    throw new Error(`not a path-control frame: type ${body[0]}`)
  }
  const length = body.readUInt16BE(1)
  if (3 + length !== body.byteLength) {
    throw new Error(`path-control frame declares ${length} bytes in ${body.byteLength}`)
  }
  const message = JSON.parse(body.subarray(3).toString('utf8')) as { type?: string, linkId?: string, payload?: string }
  if (message.type !== 'path-message' || typeof message.linkId !== 'string' || typeof message.payload !== 'string') {
    throw new Error('not a path-message with a link id')
  }
  return { linkId: message.linkId, payload: Buffer.from(message.payload, 'base64url') }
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
        pathControlFrames: [],
        pathControl: new EnvelopeLog<FakePathMessage>(),
        controlMessages: [],
        socket,
        sendEnvelope: (envelope) => {
          if (!socket.destroyed) {
            socket.write(encodeFrame(envelope))
          }
        },
        sendPathControl: (linkId, payload) => {
          if (!socket.destroyed) {
            socket.write(encodeFrame(encodePathControlBody(linkId, payload)))
          }
        },
        sendControl: (message) => {
          if (!socket.destroyed) {
            socket.write(encodeFrame(encodeControlBody(message)))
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
        if (body[0] === PATH_CONTROL_FRAME_TYPE) {
          connection.pathControlFrames.push(Buffer.from(body))
          const json = decodeControlBodyJson(body)
          if (json.type === 'path-message') {
            connection.pathControl.push(decodePathControlBody(body))
            return
          }
          connection.controlMessages.push(json)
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

/**
 * Bytes the pipe must treat as one complete v3 envelope: the frame type byte
 * is the version byte `3`. Everything after it is opaque to the agent.
 */
function envelopeBytes(length: number, seed = 1): Uint8Array {
  const bytes = bytesOf(length, seed)
  bytes[0] = ENVELOPE_FRAME_TYPE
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

function closeWatcher(): {
  callbacks: EnvelopePipeCallbacks
  envelopes: Buffer[]
  pathControl: Array<{ linkId: string, payload: Buffer }>
  relayRequests: string[]
  relayStatuses: RelayStatusSnapshot[]
  ignoredControl: string[]
  closed: () => Promise<EnvelopePipeCloseEvent>
} {
  const envelopes: Buffer[] = []
  const pathControl: Array<{ linkId: string, payload: Buffer }> = []
  const relayRequests: string[] = []
  const relayStatuses: RelayStatusSnapshot[] = []
  const ignoredControl: string[] = []
  let resolveClose: (event: EnvelopePipeCloseEvent) => void = () => {}
  const closed = new Promise<EnvelopePipeCloseEvent>((resolve) => {
    resolveClose = resolve
  })
  return {
    envelopes,
    pathControl,
    relayRequests,
    relayStatuses,
    ignoredControl,
    closed: () => closed,
    callbacks: {
      onEnvelope: envelope => envelopes.push(Buffer.from(envelope)),
      onPathControl: (linkId, payload) => pathControl.push({ linkId, payload: Buffer.from(payload) }),
      onRelayRequest: linkId => relayRequests.push(linkId),
      onRelayStatus: snapshot => relayStatuses.push(snapshot),
      onIgnoredControl: type => ignoredControl.push(type),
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

    const outbound = envelopeBytes(4096, 3)
    pipe.send(outbound)
    const delivered = await connection.envelopes.wait('the outbound envelope')
    expect(delivered.equals(Buffer.from(outbound))).toBe(true)

    const inbound = envelopeBytes(8192, 7)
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
        connection.sendEnvelope(envelopeBytes(32, 17))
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

  it('carries path-control payloads byte-identically in both directions', async () => {
    const agent = await startFakeAgent()
    const watcher = closeWatcher()
    const pipe = await openEnvelopePipe({
      target: nodeTarget('http://127.0.0.1:8787'),
      callbacks: watcher.callbacks,
      env: { [FABRIC_AGENT_LOCATOR_ENV]: await writeLocator(agent.port) },
    })
    const connection = await waitForAuth(agent)

    const outbound = bytesOf(64, 21)
    pipe.sendPathControl('link-1', outbound)
    const delivered = await connection.pathControl.wait('the outbound path-control payload')
    expect(delivered.linkId).toBe('link-1')
    expect(delivered.payload.equals(Buffer.from(outbound))).toBe(true)

    // Wire shape: type `1`, big-endian JSON length, UTF-8 JSON wrapper naming
    // the link whose session must carry the opaque base64url payload.
    const frame = connection.pathControlFrames[0]!
    expect(frame[0]).toBe(PATH_CONTROL_FRAME_TYPE)
    expect(frame.readUInt16BE(1)).toBe(frame.byteLength - 3)
    expect(JSON.parse(frame.subarray(3).toString('utf8'))).toEqual({
      type: 'path-message',
      linkId: 'link-1',
      payload: Buffer.from(outbound).toString('base64url'),
    })

    const inbound = bytesOf(96, 22)
    connection.sendPathControl('link-2', inbound)
    await waitUntil(() => watcher.pathControl.length === 1, 'the inbound path-control payload')
    // A node pipe multiplexes links, so the frame's own link id reaches the
    // caller for routing.
    expect(watcher.pathControl[0]!.linkId).toBe('link-2')
    expect(watcher.pathControl[0]!.payload.equals(Buffer.from(inbound))).toBe(true)
    // A path-control frame is never mistaken for an envelope.
    expect(watcher.envelopes).toEqual([])

    pipe.close()
    await agent.close()
  })

  it('carries a maximum-size path-control payload', async () => {
    const agent = await startFakeAgent()
    const pipe = await openEnvelopePipe({
      target: nodeTarget('http://127.0.0.1:8787'),
      callbacks: closeWatcher().callbacks,
      env: { [FABRIC_AGENT_LOCATOR_ENV]: await writeLocator(agent.port) },
    })
    const connection = await waitForAuth(agent)

    // 8 KiB of payload becomes ~11 KiB of base64url JSON, which must stay well
    // inside the frame cap: the JSON length is not the payload bound.
    const payload = bytesOf(8 * 1024, 31)
    pipe.sendPathControl('link-1', payload)
    const delivered = await connection.pathControl.wait('the maximum-size payload')
    expect(delivered.payload.equals(Buffer.from(payload))).toBe(true)

    const inbound = bytesOf(8 * 1024, 32)
    const watcher = closeWatcher()
    const inboundPipe = new AgentEnvelopePipe({
      ...watcher.callbacks,
      locator: { path: 'inline', port: agent.port, token: TOKEN },
      target: nodeTarget('http://127.0.0.1:8787'),
    })
    await inboundPipe.connect()
    await waitUntil(() => agent.connections.length === 2, 'the second IPC connection')
    agent.connections[1]!.sendPathControl('link-9', inbound)
    await waitUntil(() => watcher.pathControl.length === 1, 'the maximum-size inbound payload')
    expect(watcher.pathControl[0]!.linkId).toBe('link-9')
    expect(watcher.pathControl[0]!.payload.equals(Buffer.from(inbound))).toBe(true)

    pipe.close()
    inboundPipe.close()
    await agent.close()
  })

  it('closes a controller pipe when a path-control frame names another link', async () => {
    const agent = await startFakeAgent()
    const watcher = closeWatcher()
    const pipe = await openEnvelopePipe({
      target: {
        mode: 'controller',
        relayUrl: 'http://127.0.0.1:8787',
        fabricId: 'fabric-1',
        nodeId: 'node-1',
        linkId: 'link-owned',
        headers: {},
      },
      callbacks: watcher.callbacks,
      env: { [FABRIC_AGENT_LOCATOR_ENV]: await writeLocator(agent.port) },
    })
    expect(pipe.transport).toBe('agent')
    const connection = await waitForAuth(agent)

    connection.sendPathControl('link-owned', bytesOf(32, 41))
    await waitUntil(() => watcher.pathControl.length === 1, 'the matching path-control payload')
    expect(watcher.pathControl[0]!.linkId).toBe('link-owned')

    connection.sendPathControl('link-someone-else', bytesOf(32, 42))
    const event = await withTimeout(watcher.closed(), 'the mismatched link close')
    expect(event.reason).toContain('names link "link-someone-else" on the "link-owned" pipe')
    expect(watcher.pathControl).toHaveLength(1)

    await agent.close()
  })

  it('drops path-control payloads on a direct WebSocket pipe', async () => {
    const relay = await startMockRelay()
    const watcher = closeWatcher()
    const pipe = await openEnvelopePipe({
      target: nodeTarget(relay.url),
      callbacks: watcher.callbacks,
      env: {},
      logger: { warn: vi.fn() },
      fallbackState: { lastReportedAt: null },
    })
    expect(pipe.transport).toBe('websocket')

    pipe.sendPathControl('link-1', bytesOf(32, 23))
    const envelope = bytesOf(128, 24)
    pipe.send(envelope)
    await waitUntil(() => relay.received.length === 1, 'the relay envelope')
    // Without an agent there is no direct path, so nothing crosses the socket
    // and the callback stays silent.
    expect(relay.received[0]!.equals(Buffer.from(envelope))).toBe(true)
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(relay.received).toHaveLength(1)
    expect(watcher.pathControl).toEqual([])

    pipe.close()
    await relay.close()
  })

  it('closes the pipe on an unknown IPC frame type', async () => {
    const agent = await startFakeAgent({
      onAuth: (connection) => {
        connection.socket.write(encodeFrame(Buffer.from([7, 0, 1, 2])))
      },
    })
    const watcher = closeWatcher()
    const pipe = new AgentEnvelopePipe({
      ...watcher.callbacks,
      locator: { path: 'inline', port: agent.port, token: TOKEN },
      target: nodeTarget('http://127.0.0.1:8787'),
    })

    await pipe.connect()
    const event = await withTimeout(watcher.closed(), 'the unknown frame type close')
    expect(event.reason).toContain('frame type 7 is unknown')
    expect(watcher.envelopes).toEqual([])
    expect(watcher.pathControl).toEqual([])

    await agent.close()
  })

  it('closes the pipe on a malformed path-control payload', async () => {
    const agent = await startFakeAgent({
      onAuth: (connection) => {
        // A well-formed frame whose JSON is not an addressed path-message.
        const json = Buffer.from('{"type":"something-else"}', 'utf8')
        const body = Buffer.allocUnsafe(3 + json.byteLength)
        body[0] = PATH_CONTROL_FRAME_TYPE
        body.writeUInt16BE(json.byteLength, 1)
        json.copy(body, 3)
        connection.socket.write(encodeFrame(body))
      },
    })
    const watcher = closeWatcher()
    const pipe = new AgentEnvelopePipe({
      ...watcher.callbacks,
      locator: { path: 'inline', port: agent.port, token: TOKEN },
      target: nodeTarget('http://127.0.0.1:8787'),
    })

    await pipe.connect()
    const event = await withTimeout(watcher.closed(), 'the malformed path-control close')
    expect(event.reason).toContain('is not a path-message message with a link id')
    expect(watcher.pathControl).toEqual([])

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

/*
 * Peer-relay control messages from apps/relayd/protocol/README.md § "Peer
 * relays" → "Control messages between Cradle Server and agent". They share the
 * path-control frame lane with `path-message` and are distinguished by `type`.
 */
describe('fabric peer-relay control frames', () => {
  const CONFIG: RelayAgentConfig = {
    enabled: true,
    relayPublicKey: 'relay-authority-key',
    caps: {
      durationSeconds: 7_200,
      byteCap: 10_737_418_240,
      maxBytesPerSecond: 8_388_608,
      maxAllocations: 8,
    },
  }

  /** The exact UTF-8 JSON the agent must receive after `type:u8 = 1`, `u16` length. */
  const CONFIG_JSON = '{"type":"relay-config","enabled":true,"relayPublicKey":"relay-authority-key",'
    + '"caps":{"durationSeconds":7200,"byteCap":10737418240,"maxBytesPerSecond":8388608,"maxAllocations":8}}'
  const GRANT_JSON = '{"type":"relay-grant","linkId":"link-1","grant":"signed-grant",'
    + '"endpoints":["203.0.113.7:8787"]}'

  it('writes relay-config and relay-grant exactly as the contract specifies', async () => {
    const agent = await startFakeAgent()
    const pipe = await openEnvelopePipe({
      target: nodeTarget('http://127.0.0.1:8787'),
      callbacks: closeWatcher().callbacks,
      env: { [FABRIC_AGENT_LOCATOR_ENV]: await writeLocator(agent.port) },
    })
    const connection = await waitForAuth(agent)

    pipe.sendRelayConfig(CONFIG)
    pipe.sendRelayGrant('link-1', 'signed-grant', ['203.0.113.7:8787'])
    await waitUntil(() => connection.controlMessages.length === 2, 'both relay control messages')

    // Wire shape first: type byte `1`, big-endian 16-bit JSON length, UTF-8 JSON.
    const frames = connection.pathControlFrames
    expect(frames).toHaveLength(2)
    for (const frame of frames) {
      expect(frame[0]).toBe(PATH_CONTROL_FRAME_TYPE)
      expect(frame.readUInt16BE(1)).toBe(frame.byteLength - 3)
    }
    expect(frames[0]!.subarray(3).toString('utf8')).toBe(CONFIG_JSON)
    expect(frames[1]!.subarray(3).toString('utf8')).toBe(GRANT_JSON)
    expect(connection.controlMessages).toEqual([JSON.parse(CONFIG_JSON), JSON.parse(GRANT_JSON)])

    pipe.close()
    await agent.close()
  })

  it('drops both control messages before the pipe is connected', async () => {
    const agent = await startFakeAgent()
    const watcher = closeWatcher()
    const pipe = new AgentEnvelopePipe({
      ...watcher.callbacks,
      locator: { path: 'inline', port: agent.port, token: TOKEN },
      target: nodeTarget('http://127.0.0.1:8787'),
    })

    // Connection state, not the caller, decides: nothing may throw or queue a
    // control message that predates the authenticated frame.
    expect(() => pipe.sendRelayConfig(CONFIG)).not.toThrow()
    expect(() => pipe.sendRelayGrant('link-1', 'signed-grant', ['203.0.113.7:8787'])).not.toThrow()

    await pipe.connect()
    const connection = await waitForAuth(agent)
    const outbound = envelopeBytes(64, 61)
    pipe.send(outbound)
    await connection.envelopes.wait('the outbound envelope')
    expect(connection.controlMessages).toEqual([])

    pipe.close()
    await agent.close()
  })

  it('drops both control messages on a direct WebSocket pipe', async () => {
    const relay = await startMockRelay()
    const pipe = await openEnvelopePipe({
      target: nodeTarget(relay.url),
      callbacks: closeWatcher().callbacks,
      env: {},
      logger: { warn: vi.fn() },
      fallbackState: { lastReportedAt: null },
    })
    expect(pipe.transport).toBe('websocket')

    pipe.sendRelayConfig(CONFIG)
    pipe.sendRelayGrant('link-1', 'signed-grant', ['203.0.113.7:8787'])
    const envelope = bytesOf(128, 62)
    pipe.send(envelope)
    await waitUntil(() => relay.received.length === 1, 'the relay envelope')
    // A WebSocket relays for nobody: no IPC lane exists and nothing else may
    // cross the relayd socket.
    expect(relay.received[0]!.equals(Buffer.from(envelope))).toBe(true)
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(relay.received).toHaveLength(1)

    pipe.close()
    await relay.close()
  })

  it('ignores inbound relay-config and relay-grant without failing the link', async () => {
    const agent = await startFakeAgent()
    const watcher = closeWatcher()
    const pipe = await openEnvelopePipe({
      target: nodeTarget('http://127.0.0.1:8787'),
      callbacks: watcher.callbacks,
      env: { [FABRIC_AGENT_LOCATOR_ENV]: await writeLocator(agent.port) },
    })
    const connection = await waitForAuth(agent)

    // Only the agent consumes these, so one arriving here is out of contract
    // but harmless: the link must survive an agent that says too much.
    connection.sendControl(JSON.parse(CONFIG_JSON) as Record<string, unknown>)
    connection.sendControl(JSON.parse(GRANT_JSON) as Record<string, unknown>)

    const inbound = envelopeBytes(96, 63)
    connection.sendEnvelope(inbound)
    await waitUntil(() => watcher.envelopes.length === 1, 'the inbound envelope')
    expect(watcher.envelopes[0]!.equals(Buffer.from(inbound))).toBe(true)

    const outbound = envelopeBytes(48, 64)
    pipe.send(outbound)
    const delivered = await connection.envelopes.wait('the still-open outbound envelope')
    expect(delivered.equals(Buffer.from(outbound))).toBe(true)
    expect(watcher.pathControl).toEqual([])

    pipe.close()
    await agent.close()
  })

  it('answers a relay-request with the exact relay-grant frame', async () => {
    const agent = await startFakeAgent()
    const watcher = closeWatcher()
    const pipe = await openEnvelopePipe({
      target: nodeTarget('http://127.0.0.1:8787'),
      callbacks: watcher.callbacks,
      env: { [FABRIC_AGENT_LOCATOR_ENV]: await writeLocator(agent.port) },
    })
    const connection = await waitForAuth(agent)

    // The agent asks for one allocation for its link.
    connection.sendControl({ type: 'relay-request', linkId: 'link-1' })
    await waitUntil(() => watcher.relayRequests.length === 1, 'the relay request')
    expect(watcher.relayRequests).toEqual(['link-1'])
    // A request is never mistaken for a path payload or an envelope.
    expect(watcher.pathControl).toEqual([])
    expect(watcher.envelopes).toEqual([])

    // The Server answers on the same pipe. This is the whole wire shape the
    // agent consumes to bind the relayed path.
    pipe.sendRelayGrant('link-1', 'signed-grant', ['203.0.113.7:8787'])
    await waitUntil(() => connection.controlMessages.length === 1, 'the relay-grant answer')
    const frame = connection.pathControlFrames[0]!
    expect(frame[0]).toBe(PATH_CONTROL_FRAME_TYPE)
    expect(frame.readUInt16BE(1)).toBe(frame.byteLength - 3)
    expect(frame.subarray(3).toString('utf8')).toBe(
      '{"type":"relay-grant","linkId":"link-1","grant":"signed-grant","endpoints":["203.0.113.7:8787"]}',
    )

    pipe.close()
    await agent.close()
  })

  it('closes the pipe on a relay-request without a usable link id', async () => {
    const cases: Array<{ body: Record<string, unknown>, expected: RegExp }> = [
      { body: { type: 'relay-request' }, expected: /relay-request frame has no link id/u },
      { body: { type: 'relay-request', linkId: '' }, expected: /relay-request frame has no link id/u },
      { body: { type: 'relay-request', linkId: 42 }, expected: /relay-request frame has no link id/u },
    ]

    for (const { body, expected } of cases) {
      const agent = await startFakeAgent({
        onAuth: connection => connection.sendControl(body),
      })
      const watcher = closeWatcher()
      const pipe = new AgentEnvelopePipe({
        ...watcher.callbacks,
        locator: { path: 'inline', port: agent.port, token: TOKEN },
        target: nodeTarget('http://127.0.0.1:8787'),
      })

      await pipe.connect()
      const event = await withTimeout(watcher.closed(), 'the malformed relay-request close')
      expect(event.reason).toMatch(expected)
      expect(watcher.relayRequests).toEqual([])

      await agent.close()
    }
  })

  it('closes a controller pipe when a relay-request names another link', async () => {
    const agent = await startFakeAgent()
    const watcher = closeWatcher()
    await openEnvelopePipe({
      target: {
        mode: 'controller',
        relayUrl: 'http://127.0.0.1:8787',
        fabricId: 'fabric-1',
        nodeId: 'node-1',
        linkId: 'link-owned',
        headers: {},
      },
      callbacks: watcher.callbacks,
      env: { [FABRIC_AGENT_LOCATOR_ENV]: await writeLocator(agent.port) },
    })
    const connection = await waitForAuth(agent)

    connection.sendControl({ type: 'relay-request', linkId: 'link-someone-else' })
    const event = await withTimeout(watcher.closed(), 'the mismatched relay-request close')
    expect(event.reason).toContain('names link "link-someone-else" on the "link-owned" pipe')
    expect(watcher.relayRequests).toEqual([])

    await agent.close()
  })

  it('ignores a relay-request on a pipe whose caller does not allocate', async () => {
    const agent = await startFakeAgent()
    let closed = false
    const envelopes: Buffer[] = []
    const pipe = await openEnvelopePipe({
      target: nodeTarget('http://127.0.0.1:8787'),
      callbacks: {
        onEnvelope: envelope => envelopes.push(Buffer.from(envelope)),
        onClose: () => { closed = true },
      },
      env: { [FABRIC_AGENT_LOCATOR_ENV]: await writeLocator(agent.port) },
    })
    const connection = await waitForAuth(agent)

    // A Node pipe has no relay requester, and an unsupported request must not
    // cost the link either.
    connection.sendControl({ type: 'relay-request', linkId: 'link-1' })
    const inbound = envelopeBytes(64, 65)
    connection.sendEnvelope(inbound)
    await waitUntil(() => envelopes.length === 1, 'the envelope after the ignored request')
    expect(envelopes[0]!.equals(Buffer.from(inbound))).toBe(true)
    expect(closed).toBe(false)

    pipe.close()
    await agent.close()
  })

  it('reads an inbound relay-status as the donor accounting report', async () => {
    const agent = await startFakeAgent()
    const watcher = closeWatcher()
    const pipe = await openEnvelopePipe({
      target: nodeTarget('http://127.0.0.1:8787'),
      callbacks: watcher.callbacks,
      env: { [FABRIC_AGENT_LOCATOR_ENV]: await writeLocator(agent.port) },
    })
    const connection = await waitForAuth(agent)

    // The donor's own numbers, straight off the wire.
    const STATUS = {
      type: 'relay-status',
      nodeId: 'node-donor',
      uptimeSeconds: 42,
      active: 1,
      expired: 2,
      rejected: 3,
      bytesForwarded: 65_536,
      datagramsForwarded: 32,
      datagramsDropped: 5,
      allocations: [{
        allocationId: 'alr_1',
        fabricId: 'fabric-1',
        linkId: 'link-1',
        bytes: 65_536,
        forwarded: 32,
        throttled: 5,
        byteCap: 10_737_418_240,
        maxBytesPerSecond: 8_388_608,
        expiresAt: 1_764_007_200,
      }],
    }
    connection.sendControl(STATUS)
    await waitUntil(() => watcher.relayStatuses.length === 1, 'the relay-status frame')
    expect(watcher.relayStatuses).toEqual([{
      nodeId: 'node-donor',
      uptimeSeconds: 42,
      active: 1,
      expired: 2,
      rejected: 3,
      bytesForwarded: 65_536,
      datagramsForwarded: 32,
      datagramsDropped: 5,
      allocations: STATUS.allocations,
    }])
    // Accounting is not a path payload and names no link.
    expect(watcher.pathControl).toEqual([])

    // The link keeps working: a report never takes the place of an envelope.
    const outbound = envelopeBytes(48, 66)
    pipe.send(outbound)
    const delivered = await connection.envelopes.wait('the envelope after the report')
    expect(delivered.equals(Buffer.from(outbound))).toBe(true)

    pipe.close()
    await agent.close()
  })

  it('ignores a relay-status that is not a donor snapshot', async () => {
    const malformed: Array<Record<string, unknown>> = [
      // No node id, a negative byte count, and counters as strings: none of
      // these can describe real forwarding.
      { type: 'relay-status', uptimeSeconds: 1, active: 0, expired: 0, rejected: 0, bytesForwarded: 0, datagramsForwarded: 0, datagramsDropped: 0, allocations: [] },
      { type: 'relay-status', nodeId: 'node-donor', uptimeSeconds: 1, active: 0, expired: 0, rejected: 0, bytesForwarded: -1, datagramsForwarded: 0, datagramsDropped: 0, allocations: [] },
      { type: 'relay-status', nodeId: 'node-donor', uptimeSeconds: '1', active: 0, expired: 0, rejected: 0, bytesForwarded: 0, datagramsForwarded: 0, datagramsDropped: 0, allocations: [] },
    ]

    for (const body of malformed) {
      const agent = await startFakeAgent()
      const watcher = closeWatcher()
      const pipe = await openEnvelopePipe({
        target: nodeTarget('http://127.0.0.1:8787'),
        callbacks: watcher.callbacks,
        env: { [FABRIC_AGENT_LOCATOR_ENV]: await writeLocator(agent.port) },
      })
      const connection = await waitForAuth(agent)

      connection.sendControl(body)
      const inbound = envelopeBytes(64, 67)
      connection.sendEnvelope(inbound)
      await waitUntil(() => watcher.envelopes.length === 1, 'the envelope after the ignored report')
      expect(watcher.relayStatuses).toEqual([])
      expect(watcher.ignoredControl).toEqual(['relay-status'])
      expect(watcher.envelopes[0]!.equals(Buffer.from(inbound))).toBe(true)

      pipe.close()
      await agent.close()
    }
  })

  it('accepts a relay-status on a controller pipe, which names no link', async () => {
    const agent = await startFakeAgent()
    const watcher = closeWatcher()
    const pipe = await openEnvelopePipe({
      target: {
        mode: 'controller',
        relayUrl: 'http://127.0.0.1:8787',
        fabricId: 'fabric-1',
        nodeId: 'node-1',
        linkId: 'link-owned',
        headers: {},
      },
      callbacks: watcher.callbacks,
      env: { [FABRIC_AGENT_LOCATOR_ENV]: await writeLocator(agent.port) },
    })
    const connection = await waitForAuth(agent)

    // A controller pipe carries one link and checks every path frame against
    // it; accounting describes the donor, so it is exempt.
    connection.sendControl({
      type: 'relay-status',
      nodeId: 'node-donor',
      uptimeSeconds: 0,
      active: 0,
      expired: 0,
      rejected: 0,
      bytesForwarded: 0,
      datagramsForwarded: 0,
      datagramsDropped: 0,
      allocations: [],
    })
    await waitUntil(() => watcher.relayStatuses.length === 1, 'the controller pipe report')

    const outbound = envelopeBytes(32, 68)
    pipe.send(outbound)
    const delivered = await connection.envelopes.wait('the envelope after the controller report')
    expect(delivered.equals(Buffer.from(outbound))).toBe(true)

    pipe.close()
    await agent.close()
  })
})
