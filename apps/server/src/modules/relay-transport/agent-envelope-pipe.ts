import { readFile } from 'node:fs/promises'
import net from 'node:net'
import { dirname, resolve } from 'node:path'

import { base64UrlToBytes, bytesToBase64Url, RELAY_MAX_PATH_CONTROL_BYTES } from '@cradle/fabric-protocol'

import type { RelayStatusAllocation, RelayStatusSnapshot } from '../fabric/relay-accounting'
import type { EnvelopePipe, EnvelopePipeCallbacks, EnvelopePipeCloseEvent, EnvelopePipeTransport, FabricRelayTarget, RelayAgentConfig } from './envelope-pipe'
import { FABRIC_ENVELOPE_VERSION } from './fabric-envelope'

/**
 * Fabric-agent IPC client.
 *
 * The fabric-agent is a per-machine companion that owns the network-facing
 * data plane for one Cradle Server. It never holds Fabric identity material:
 * this pipe hands it whole Fabric v3 envelopes plus the already-signed relayd
 * auth headers, and copies envelopes back in order. The contract is
 * `apps/relayd/protocol/README.md` § "Fabric agent IPC".
 *
 * The pipe is single-use and owns no retry policy. When the upstream relayd
 * connection dies the agent closes this connection, and the caller tears the
 * Fabric link down under the existing no-replay rules. The only exception is a
 * close before the first envelope has been exchanged in either direction: that
 * is a setup failure, so the same attempt continues over the direct WebSocket.
 */

/** Auth-frame version; bump on any breaking framing or semantic change. */
const FABRIC_AGENT_AUTH_VERSION = 1
const FABRIC_AGENT_LOCATOR_VERSION = 1

const FRAME_LENGTH_BYTES = 4

/**
 * IPC frame type byte. A complete Fabric v3 envelope starts with its version
 * byte (`3`); a path-control frame starts with `1`. Anything else is a framing
 * error, never something to guess at.
 */
const FRAME_TYPE_PATH_CONTROL = 1
const PATH_CONTROL_HEADER_BYTES = 3
/** The only path-message envelope the IPC layer understands; the payload inside is opaque. */
const PATH_CONTROL_MESSAGE_TYPE = 'path-message'
/**
 * Control messages the agent consumes and the Cradle Server only writes.
 *
 * They are part of the same contract and travel the same frame lane, so a local
 * agent that echoes or replays one must not cost a Fabric link: they are
 * ignored once per type rather than treated as a framing defect.
 */
const AGENT_ONLY_CONTROL_TYPES = new Set(['relay-config', 'relay-grant'])
/**
 * The one relay control message the agent may send: it asks this Server for an
 * allocation because a direct path failed inside the race window.
 */
const RELAY_REQUEST_TYPE = 'relay-request'
/**
 * The agent's own accounting report: what its donor role is relaying right now.
 *
 * It is the only source for donated bytes — neither this process nor relayd
 * forwards a datagram — so it is parsed here rather than trusted, and it
 * carries no link id because one donor serves every link on this pipe.
 */
const RELAY_STATUS_TYPE = 'relay-status'
const PATH_CONTROL_DECODER = new TextDecoder('utf8', { fatal: true })

/** Inclusive bound for one envelope frame, matching the relay frame cap. */
export const FABRIC_AGENT_MAX_FRAME_BYTES = 1 << 20

/**
 * Write-side bound. The Fabric session and relayd already apply flow control,
 * so a queue this deep means the agent stopped reading while the session kept
 * producing frames; dropping envelopes silently would corrupt the stream, so
 * the pipe fails and the caller's existing teardown path takes over.
 */
const MAX_WRITE_QUEUE_FRAMES = 64
const MAX_WRITE_QUEUE_BYTES = 4 * 1024 * 1024

const DEFAULT_CONNECT_TIMEOUT_MS = 5_000
const HEALTH_PROBE_TIMEOUT_MS = 1_000

export const FABRIC_AGENT_LOCATOR_ENV = 'CRADLE_FABRIC_AGENT_LOCATOR'

/**
 * Where the agent writes its locator relative to the Cradle Server data
 * directory. Supervisors start the agent with the same directory, so the
 * server can find a locally owned agent without any extra environment: the
 * desktop and a headless server both derive it from their own data dir.
 */
const FABRIC_AGENT_STATE_SUBDIR = 'fabric-agent'
const FABRIC_AGENT_LOCATOR_FILE = 'agent.json'
const DATA_DIR_ENV = 'CRADLE_DATA_DIR'

export interface FabricAgentLocator {
  /** Absolute path of the locator file this entry came from. */
  path: string
  /** Loopback port shared by IPC and the `/healthz` probe. */
  port: number
  /** Shared base64url secret read from the locator's `tokenFile`. */
  token: string
}

/**
 * Result of one discovery attempt.
 *
 * `configured: false` means no agent is expected at all, so WebSockets are the
 * transport and there is nothing to report. `configured: true` with
 * `available: false` means an agent is configured but unusable, and `reason`
 * explains why.
 */
export type FabricAgentAvailability
  = | { available: true, locator: FabricAgentLocator }
    | { available: false, configured: false }
    | { available: false, configured: true, reason: string }

/**
 * Discover the agent for one connection attempt.
 *
 * The locator is re-read every time, so a restarted agent on a new port needs
 * no Cradle Server restart. A missing locator, a dead pid, an unreadable token,
 * or a failed health probe all mean "agent unavailable".
 */
export async function probeFabricAgent(
  env: Record<string, string | undefined> = process.env,
): Promise<FabricAgentAvailability> {
  const configuredPath = env[FABRIC_AGENT_LOCATOR_ENV]?.trim()
  const dataDir = env[DATA_DIR_ENV]?.trim()
  const locatorPath = configuredPath || (dataDir ? resolve(dataDir, FABRIC_AGENT_STATE_SUBDIR, FABRIC_AGENT_LOCATOR_FILE) : '')
  if (!locatorPath) {
    return { available: false, configured: false }
  }

  try {
    const locator = JSON.parse(await readFile(locatorPath, 'utf8')) as Record<string, unknown>
    if (locator.version !== FABRIC_AGENT_LOCATOR_VERSION) {
      throw new Error(`fabric agent locator version ${String(locator.version)} is unsupported`)
    }
    const port = locator.port
    if (typeof port !== 'number' || !Number.isInteger(port) || port <= 0 || port > 65_535) {
      throw new Error(`fabric agent locator port ${String(port)} is invalid`)
    }
    if (typeof locator.tokenFile !== 'string' || locator.tokenFile.trim() === '') {
      throw new Error('fabric agent locator has no tokenFile')
    }
    if (typeof locator.pid === 'number' && !isProcessAlive(locator.pid)) {
      throw new Error(`fabric agent pid ${locator.pid} is not running`)
    }
    const token = (await readFile(resolve(dirname(locatorPath), locator.tokenFile), 'utf8')).trim()
    if (token === '') {
      throw new Error('fabric agent token file is empty')
    }
    await probeAgentHealth(port)
    return { available: true, locator: { path: locatorPath, port, token } }
  }
 catch (error) {
    // A missing locator at the derived path means this server simply has no
    // agent; only an explicitly configured locator makes absence a failure.
    if (!configuredPath && isMissingFileError(error)) {
      return { available: false, configured: false }
    }
    return {
      available: false,
      configured: true,
      reason: error instanceof Error ? error.message : String(error),
    }
  }
}

function isMissingFileError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && (error as { code?: unknown }).code === 'ENOENT'
}

/**
 * One decoded path-control frame: the link it belongs to and the opaque
 * payload the Fabric session will carry.
 */
interface AgentPathControlMessage {
  linkId: string
  payload: Uint8Array
}

/**
 * One decoded control frame: an opaque path payload, an allocation request, or
 * an agent-only message this side has no handler for.
 */
type AgentPathControlFrame
  = | { ignored: string }
    | { message: AgentPathControlMessage }
    | { relayRequest: string }
    | { relayStatus: RelayStatusSnapshot }

export interface AgentEnvelopePipeOptions extends EnvelopePipeCallbacks {
  locator: FabricAgentLocator
  target: FabricRelayTarget
  /**
   * Opens the direct WebSocket pipe for this same attempt. Used only when the
   * connection dies before any envelope has been exchanged.
   */
  fallback?: () => Promise<EnvelopePipe>
  /** Bound on the loopback dial. Defaults to 5s. */
  connectTimeoutMs?: number
}

type PipeState = 'idle' | 'connecting' | 'open' | 'closed'

export class AgentEnvelopePipe implements EnvelopePipe {
  private readonly connectTimeoutMs: number
  private readonly reader: FabricAgentFrameReader

  private state: PipeState = 'idle'
  private socket: net.Socket | null = null
  /** Direct WebSocket pipe adopted after a pre-envelope setup failure. */
  private delegate: EnvelopePipe | null = null
  private torn = false
  private swapping = false
  private closedByCaller = false
  private closeEmitted = false
  private envelopeExchanged = false
  private connectTimer: NodeJS.Timeout | null = null
  private connectResolve: (() => void) | null = null
  private connectReject: ((error: Error) => void) | null = null

  private readonly writeQueue: Uint8Array[] = []
  private queuedBytes = 0
  private writeBlocked = false
  /** Envelopes issued while the direct-WebSocket fallback is still opening. */
  private readonly swapBuffer: Uint8Array[] = []
  private swapBufferedBytes = 0
  /** Agent-only control types already reported, so the debug log stays once per pipe. */
  private readonly reportedInboundControlTypes = new Set<string>()

  constructor(private readonly options: AgentEnvelopePipeOptions) {
    this.connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS
    this.reader = new FabricAgentFrameReader(
      (envelope) => {
        this.envelopeExchanged = true
        this.options.onEnvelope(envelope)
      },
      frame => this.handleInboundPathControl(frame),
      error => this.handleConnectionFailure(error),
    )
  }

  /** The hop actually carrying this pipe right now. */
  get transport(): EnvelopePipeTransport {
    return this.delegate?.transport ?? 'agent'
  }

  connect(): Promise<void> {
    if (this.state !== 'idle') {
      return Promise.reject(new Error('Fabric agent pipe is single-use'))
    }
    this.state = 'connecting'
    return new Promise<void>((resolve, reject) => {
      this.connectResolve = resolve
      this.connectReject = reject
      this.connectTimer = setTimeout(
        () => this.handleConnectionFailure(new Error(`Fabric agent dial did not complete within ${this.connectTimeoutMs}ms`)),
        this.connectTimeoutMs,
      )
      this.connectTimer.unref?.()

      const socket = net.connect({ host: '127.0.0.1', port: this.options.locator.port })
      this.socket = socket
      socket.setNoDelay(true)
      socket.once('connect', () => this.handleConnected())
      socket.on('data', chunk => this.reader.push(chunk))
      socket.once('close', () => this.handleConnectionFailure(new Error('fabric agent closed the IPC connection')))
      socket.on('error', error => this.handleConnectionFailure(error))
    })
  }

  send(envelope: Uint8Array): void {
    if (this.closedByCaller || this.closeEmitted) {
      return
    }
    // Something tried to cross the pipe, so a later close is a link death and
    // must not be retried as a setup failure.
    this.envelopeExchanged = true
    if (this.delegate) {
      this.delegate.send(envelope)
      return
    }
    if (this.swapping || this.state !== 'open') {
      this.bufferForFallback(envelope)
      return
    }
    if (this.writeBlocked || this.writeQueue.length > 0) {
      this.enqueue(envelope)
      return
    }
    if (!this.writeEnvelope(envelope)) {
      this.blockWrites()
    }
  }

  /**
   * Queue one opaque path-negotiation payload for `linkId`. It shares the
   * envelope lane so the agent sees frames in the order this server produced
   * them, and it never blocks on path state: a payload the agent cannot use
   * must leave the link on the relayd path, not fail it.
   *
   * A pipe that has fallen back to a direct WebSocket drops the payload, as
   * that pipe does itself: there is no direct path without an agent.
   */
  sendPathControl(linkId: string, payload: Uint8Array): void {
    this.sendControlMessage({ type: PATH_CONTROL_MESSAGE_TYPE, linkId, payload: bytesToBase64Url(payload) })
  }

  /** Donor posture for this agent: whether it relays, its key, and its caps. */
  sendRelayConfig(config: RelayAgentConfig): void {
    this.sendControlMessage({
      type: 'relay-config',
      enabled: config.enabled,
      relayPublicKey: config.relayPublicKey,
      caps: {
        durationSeconds: config.caps.durationSeconds,
        byteCap: config.caps.byteCap,
        maxBytesPerSecond: config.caps.maxBytesPerSecond,
        maxAllocations: config.caps.maxAllocations,
      },
    })
  }

  /** One relayd-minted allocation for `linkId`, including where to bind it. */
  sendRelayGrant(linkId: string, grant: string, endpoints: string[]): void {
    this.sendControlMessage({ type: 'relay-grant', linkId, grant, endpoints: [...endpoints] })
  }

  /**
   * Write one control-frame message on the same ordered lane as envelopes.
   *
   * Nothing is thrown at a caller: both relay control messages are advisory, so
   * a closed, not-yet-connected, or fallen-back pipe drops them. Dropping after
   * a fallback is not a compromise: the delegate is a direct WebSocket, which
   * relays for nobody and can use no relayed path.
   */
  private sendControlMessage(message: Record<string, unknown>): void {
    if (this.closedByCaller || this.closeEmitted || this.delegate) {
      return
    }
    if (this.swapping || this.state !== 'open') {
      return
    }
    const body = encodeControlFrame(message)
    if (this.writeBlocked || this.writeQueue.length > 0) {
      this.enqueue(body)
      return
    }
    if (!this.writeFrame(body)) {
      this.blockWrites()
    }
  }

  /**
   * One path-control frame from the agent. The frame must name a link this pipe
   * authenticated for: a controller pipe carries exactly one link, so a
   * different id is a framing defect and closes the pipe. Node pipes multiplex
   * every link and pass the id through to the caller's routing.
   *
   * A `relay-request` names a link for the same reason and gets the same check,
   * then goes to the caller. An agent-only control message is the remaining
   * case: the contract defines `relay-config` and `relay-grant` as
   * server-to-agent, so one arriving here is ignored for the life of this pipe
   * instead of failing a healthy link.
   */
  private handleInboundPathControl(frame: AgentPathControlFrame): void {
    if ('ignored' in frame) {
      if (!this.reportedInboundControlTypes.has(frame.ignored)) {
        this.reportedInboundControlTypes.add(frame.ignored)
        this.options.onIgnoredControl?.(frame.ignored)
      }
      return
    }
    if ('relayStatus' in frame) {
      // Accounting describes the donor, not a link, so it bypasses the
      // controller pipe's single-link check: a donor's counters are the same
      // for every link it serves.
      this.options.onRelayStatus?.(frame.relayStatus)
      return
    }
    const linkId = 'relayRequest' in frame ? frame.relayRequest : frame.message.linkId
    const { target } = this.options
    if (target.mode === 'controller' && linkId !== target.linkId) {
      this.handleConnectionFailure(new Error(
        `fabric agent path-control frame names link "${linkId}" on the "${target.linkId}" pipe`,
      ))
      return
    }
    if ('relayRequest' in frame) {
      this.options.onRelayRequest?.(linkId)
      return
    }
    this.options.onPathControl?.(linkId, frame.message.payload)
  }

  close(code?: number, reason?: string): void {
    if (this.closedByCaller) {
      return
    }
    this.closedByCaller = true
    this.closeEmitted = true
    const reject = this.connectReject
    this.connectResolve = null
    this.connectReject = null
    if (this.connectTimer) {
      clearTimeout(this.connectTimer)
      this.connectTimer = null
    }
    this.reader.stop()
    this.destroyAgentSocket()
    const delegate = this.delegate
    this.delegate = null
    delegate?.close(code, reason)
    this.writeQueue.length = 0
    this.queuedBytes = 0
    this.swapBuffer.length = 0
    this.swapBufferedBytes = 0
    this.writeBlocked = false
    // An aborted dial must not leave `connect()` pending forever.
    reject?.(new Error('fabric agent pipe was closed before it became ready'))
  }

  private handleConnected(): void {
    if (this.state !== 'connecting') {
      return
    }
    this.state = 'open'
    // No acknowledgement exists: the first frame carries the credentials and
    // everything after it is a bare v3 envelope.
    const headerAccepted = this.writeFrame(encodeJson(authenticationFrame(this.options.locator.token, this.options.target)))
    if (!headerAccepted) {
      this.blockWrites()
    }
    this.settleConnect()
  }

  /** Transport death, protocol error, or failed dial: one decision point. */
  private handleConnectionFailure(error: Error): void {
    if (this.torn) {
      return
    }
    this.torn = true
    if (this.state === 'connecting') {
      this.state = 'closed'
      this.reader.stop()
      this.destroyAgentSocket()
      this.settleConnect(error)
      return
    }
    if (this.closeEmitted || this.closedByCaller) {
      this.reader.stop()
      this.destroyAgentSocket()
      return
    }
    if (!this.envelopeExchanged && this.options.fallback) {
      void this.swapToDirectWebSocket(error)
      return
    }
    this.reader.stop()
    this.destroyAgentSocket()
    this.emitClose({ code: null, reason: error.message, cause: error })
  }

  /**
   * Setup failure: nothing crossed the pipe yet, so the same attempt continues
   * over the direct WebSocket instead of failing the Fabric link.
   */
  private async swapToDirectWebSocket(cause: Error): Promise<void> {
    this.swapping = true
    this.reader.stop()
    this.destroyAgentSocket()
    this.writeQueue.length = 0
    this.queuedBytes = 0
    this.writeBlocked = false
    this.state = 'closed'

    const fallback = this.options.fallback
    if (!fallback) {
      this.swapping = false
      this.emitClose({ code: null, reason: cause.message, cause })
      return
    }
    let pipe: EnvelopePipe
    try {
      pipe = await fallback()
    }
 catch (error) {
      this.swapping = false
      this.emitClose({
        code: null,
        reason: cause.message,
        cause: error instanceof Error ? error : new Error(String(error)),
      })
      return
    }
    if (this.closedByCaller) {
      pipe.close()
      return
    }
    this.delegate = pipe
    this.swapping = false
    const buffered = this.swapBuffer.splice(0)
    this.swapBufferedBytes = 0
    for (const envelope of buffered) {
      pipe.send(envelope)
    }
  }

  private bufferForFallback(envelope: Uint8Array): void {
    const bytes = envelope.byteLength
    if (bytes > FABRIC_AGENT_MAX_FRAME_BYTES || this.swapBuffer.length >= MAX_WRITE_QUEUE_FRAMES || this.swapBufferedBytes + bytes > MAX_WRITE_QUEUE_BYTES) {
      this.handleConnectionFailure(new Error('fabric agent fallback buffer exceeded its bound'))
      return
    }
    this.swapBuffer.push(envelope)
    this.swapBufferedBytes += bytes
  }

  private settleConnect(error?: Error): void {
    const resolve = this.connectResolve
    const reject = this.connectReject
    this.connectResolve = null
    this.connectReject = null
    if (this.connectTimer) {
      clearTimeout(this.connectTimer)
      this.connectTimer = null
    }
    if (error) {
      // Connect failure is reported through the rejection alone.
      this.closeEmitted = true
      reject?.(error)
      return
    }
    resolve?.()
  }

  private emitClose(event: EnvelopePipeCloseEvent): void {
    if (this.closeEmitted) {
      return
    }
    this.closeEmitted = true
    this.options.onClose(event)
  }

  private destroyAgentSocket(): void {
    const socket = this.socket
    this.socket = null
    if (!socket) {
      return
    }
    // Removing listeners keeps the socket's own teardown from re-entering the
    // close path the caller already handled.
    socket.removeAllListeners()
    socket.once('error', () => {})
    socket.destroy()
  }

  private enqueue(envelope: Uint8Array): void {
    if (envelope.byteLength > FABRIC_AGENT_MAX_FRAME_BYTES) {
      this.handleConnectionFailure(new Error(`Fabric agent frame of ${envelope.byteLength} bytes exceeds the fabric agent frame limit`))
      return
    }
    this.writeQueue.push(envelope)
    this.queuedBytes += envelope.byteLength
    if (this.writeQueue.length > MAX_WRITE_QUEUE_FRAMES || this.queuedBytes > MAX_WRITE_QUEUE_BYTES) {
      this.handleConnectionFailure(new Error('fabric agent write queue exceeded its bound'))
    }
  }

  private blockWrites(): void {
    const socket = this.socket
    if (!socket) {
      return
    }
    this.writeBlocked = true
    socket.once('drain', () => {
      this.writeBlocked = false
      this.flushWriteQueue()
    })
  }

  private flushWriteQueue(): void {
    while (this.writeQueue.length > 0 && !this.writeBlocked) {
      const envelope = this.writeQueue.shift()
      if (!envelope) {
        return
      }
      this.queuedBytes -= envelope.byteLength
      if (!this.writeEnvelope(envelope)) {
        this.blockWrites()
      }
    }
  }

  private writeEnvelope(envelope: Uint8Array): boolean {
    if (envelope.byteLength > FABRIC_AGENT_MAX_FRAME_BYTES) {
      this.handleConnectionFailure(new Error(`Fabric agent frame of ${envelope.byteLength} bytes exceeds the fabric agent frame limit`))
      return true
    }
    return this.writeFrame(envelope)
  }

  /** Write one length-prefixed frame. Returns `false` when backpressure applies. */
  private writeFrame(body: Uint8Array): boolean {
    const socket = this.socket
    if (!socket || socket.destroyed) {
      return true
    }
    const header = Buffer.allocUnsafe(FRAME_LENGTH_BYTES)
    header.writeUInt32BE(body.byteLength, 0)
    // Header and body are separate writes so envelope payloads are never
    // copied; Node coalesces them into one writev when the socket drains.
    const headerAccepted = socket.write(header)
    const bodyAccepted = body.byteLength === 0 ? true : socket.write(body)
    return headerAccepted && bodyAccepted
  }
}

function authenticationFrame(token: string, target: FabricRelayTarget): Record<string, unknown> {
  return {
    version: FABRIC_AGENT_AUTH_VERSION,
    token,
    role: target.mode,
    relayUrl: target.relayUrl,
    fabricId: target.fabricId,
    nodeId: target.nodeId,
    ...(target.mode === 'controller' ? { linkId: target.linkId } : {}),
    headers: target.headers,
  }
}

function encodeJson(value: unknown): Uint8Array {
  return new Uint8Array(Buffer.from(JSON.stringify(value), 'utf8'))
}

/**
 * One path-control IPC frame: `type:u8 = 1`, `payloadLength:u16`, then UTF-8
 * JSON. The JSON `type` field selects the message: `path-message` for an opaque
 * per-link path payload, `relay-config` / `relay-grant` for donor settings, and
 * `relay-request` for the one allocation request the agent may send.
 */
function encodeControlFrame(message: Record<string, unknown>): Uint8Array {
  const json = encodeJson(message)
  if (json.byteLength > 0xFFFF) {
    // The length field is 16 bits; truncating it would desynchronise the pipe.
    throw new Error(`fabric agent control frame of ${json.byteLength} bytes does not fit its 16-bit length field`)
  }
  const out = new Uint8Array(PATH_CONTROL_HEADER_BYTES + json.byteLength)
  out[0] = FRAME_TYPE_PATH_CONTROL
  new DataView(out.buffer).setUint16(1, json.byteLength)
  out.set(json, PATH_CONTROL_HEADER_BYTES)
  return out
}

function decodePathControlFrame(body: Uint8Array): AgentPathControlFrame {
  if (body.byteLength < PATH_CONTROL_HEADER_BYTES) {
    throw new Error('fabric agent path-control frame is too short')
  }
  const length = new DataView(body.buffer, body.byteOffset, body.byteLength).getUint16(1)
  if (length < 1 || PATH_CONTROL_HEADER_BYTES + length !== body.byteLength) {
    throw new Error(`fabric agent path-control frame declares ${length} payload bytes in a ${body.byteLength}-byte frame`)
  }
  let message: unknown
  try {
    message = JSON.parse(PATH_CONTROL_DECODER.decode(body.subarray(PATH_CONTROL_HEADER_BYTES)))
  }
 catch {
    throw new Error('fabric agent path-control frame is not valid UTF-8 JSON')
  }
  const type = typeof message === 'object' && message !== null ? (message as { type?: unknown }).type : undefined
  // A well-formed frame of an agent-only type is not a defect: only the agent
  // has a handler for it, so this side keeps the link and moves on.
  if (typeof type === 'string' && AGENT_ONLY_CONTROL_TYPES.has(type)) {
    return { ignored: type }
  }
  if (type === RELAY_REQUEST_TYPE) {
    const linkId = (message as { linkId?: unknown }).linkId
    // The agent's only request must name the link it applies to; without one
    // there is nothing to allocate and no way to address the answer.
    if (typeof linkId !== 'string' || linkId === '') {
      throw new Error('fabric agent relay-request frame has no link id')
    }
    return { relayRequest: linkId }
  }
  if (type === RELAY_STATUS_TYPE) {
    const snapshot = parseRelayStatus(message)
    // A snapshot this side cannot read is an agent defect, and accounting is
    // diagnostic: ignore it once rather than fail a healthy link over counters.
    return snapshot ? { relayStatus: snapshot } : { ignored: RELAY_STATUS_TYPE }
  }
  if (
    type !== PATH_CONTROL_MESSAGE_TYPE
    || typeof (message as { linkId?: unknown }).linkId !== 'string'
    || (message as { linkId: string }).linkId === ''
    || typeof (message as { payload?: unknown }).payload !== 'string'
  ) {
    throw new Error(`fabric agent path-control frame is not a ${PATH_CONTROL_MESSAGE_TYPE} message with a link id`)
  }
  let payload: Uint8Array
  try {
    payload = base64UrlToBytes((message as { payload: string }).payload)
  }
 catch {
    throw new Error('fabric agent path-control payload is not unpadded base64url')
  }
  if (payload.byteLength < 1 || payload.byteLength > RELAY_MAX_PATH_CONTROL_BYTES) {
    throw new Error(`fabric agent path-control payload of ${payload.byteLength} bytes is outside 1..${RELAY_MAX_PATH_CONTROL_BYTES}`)
  }
  return { message: { linkId: (message as { linkId: string }).linkId, payload } }
}

/**
 * Read one `relay-status` snapshot, or `null` when the frame is not one.
 *
 * Every counter must be a non-negative integer and every identifier a
 * non-empty string: a donor that reports `NaN`, a negative total, or a
 * fractional byte count cannot be describing real forwarding, and those numbers
 * reach a user-facing surface. Allocation entries that fail the same test drop
 * out individually, because one unreadable entry says nothing about the rest of
 * the snapshot.
 */
function parseRelayStatus(message: unknown): RelayStatusSnapshot | null {
  if (!isRecord(message)) {
    return null
  }
  const nodeId = message.nodeId
  const uptimeSeconds = readCounter(message.uptimeSeconds)
  const active = readCounter(message.active)
  const expired = readCounter(message.expired)
  const rejected = readCounter(message.rejected)
  const bytesForwarded = readCounter(message.bytesForwarded)
  const datagramsForwarded = readCounter(message.datagramsForwarded)
  const datagramsDropped = readCounter(message.datagramsDropped)
  if (
    typeof nodeId !== 'string'
    || nodeId === ''
    || uptimeSeconds === null
    || active === null
    || expired === null
    || rejected === null
    || bytesForwarded === null
    || datagramsForwarded === null
    || datagramsDropped === null
  ) {
    return null
  }
  const rawAllocations = Array.isArray(message.allocations) ? message.allocations : []
  const allocations: RelayStatusAllocation[] = []
  for (const entry of rawAllocations) {
    const allocation = parseRelayStatusAllocation(entry)
    if (allocation) {
      allocations.push(allocation)
    }
  }
  return {
    nodeId,
    uptimeSeconds,
    active,
    expired,
    rejected,
    bytesForwarded,
    datagramsForwarded,
    datagramsDropped,
    allocations,
  }
}

function parseRelayStatusAllocation(value: unknown): RelayStatusAllocation | null {
  if (!isRecord(value)) {
    return null
  }
  const { allocationId, fabricId, linkId } = value
  const bytes = readCounter(value.bytes)
  const forwarded = readCounter(value.forwarded)
  const throttled = readCounter(value.throttled)
  const byteCap = readCounter(value.byteCap)
  const maxBytesPerSecond = readCounter(value.maxBytesPerSecond)
  const expiresAt = readCounter(value.expiresAt)
  if (
    typeof allocationId !== 'string'
    || allocationId === ''
    || typeof fabricId !== 'string'
    || typeof linkId !== 'string'
    || bytes === null
    || forwarded === null
    || throttled === null
    || byteCap === null
    || maxBytesPerSecond === null
    || expiresAt === null
  ) {
    return null
  }
  return { allocationId, fabricId, linkId, bytes, forwarded, throttled, byteCap, maxBytesPerSecond, expiresAt }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** A counter on the wire: a finite, non-negative integer. */
function readCounter(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  }
 catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/** `GET /healthz` on the shared loopback port; anything but `200` means unavailable. */
function probeAgentHealth(port: number): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const socket = net.connect({ host: '127.0.0.1', port })
    const timer = setTimeout(() => {
      socket.destroy()
      reject(new Error(`fabric agent health probe timed out after ${HEALTH_PROBE_TIMEOUT_MS}ms`))
    }, HEALTH_PROBE_TIMEOUT_MS)
    timer.unref?.()
    const finish = (error?: Error) => {
      clearTimeout(timer)
      socket.removeAllListeners()
      socket.once('error', () => {})
      socket.destroy()
      if (error) {
        reject(error)
      }
 else {
        resolve()
      }
    }
    socket.once('connect', () => {
      socket.write('GET /healthz HTTP/1.1\r\nhost: 127.0.0.1\r\nconnection: close\r\n\r\n')
    })
    socket.once('data', (chunk: Buffer) => {
      const statusLine = chunk.toString('latin1').split('\r\n', 1)[0]
      if (!/^HTTP\/1\.[01] 200\b/u.test(statusLine)) {
        finish(new Error(`fabric agent health probe answered "${statusLine}"`))
        return
      }
      finish()
    })
    socket.once('error', error => finish(error))
    socket.once('close', () => finish(new Error('fabric agent health probe closed without a response')))
  })
}

/**
 * Incremental frame decoder. Envelope bodies are returned as views into the
 * received buffers; a payload is only copied when one frame spans several TCP
 * reads, which is what the length prefix makes necessary. Each frame is
 * dispatched by its type byte: `3` is a v3 envelope, `1` is path control, and
 * anything else closes the pipe.
 */
class FabricAgentFrameReader {
  private chunks: Buffer[] = []
  private buffered = 0
  private stopped = false

  constructor(
    private readonly onEnvelope: (envelope: Uint8Array) => void,
    private readonly onPathControl: (frame: AgentPathControlFrame) => void,
    private readonly onProtocolError: (error: Error) => void,
  ) {}

  stop(): void {
    this.stopped = true
    this.chunks = []
    this.buffered = 0
  }

  push(chunk: Buffer): void {
    if (this.stopped || chunk.byteLength === 0) {
      return
    }
    this.chunks.push(chunk)
    this.buffered += chunk.byteLength

    while (!this.stopped) {
      const length = this.peekLength()
      if (length === null) {
        return
      }
      if (length < 1 || length > FABRIC_AGENT_MAX_FRAME_BYTES) {
        this.onProtocolError(new Error(
          `fabric agent frame length ${length} is outside 1..${FABRIC_AGENT_MAX_FRAME_BYTES}`,
        ))
        return
      }
      if (this.buffered < FRAME_LENGTH_BYTES + length) {
        return
      }
      if (!this.dispatch(this.takeFrameBody(length))) {
        return
      }
    }
  }

  /** Route one frame body by its type byte. Returns `false` to stop reading. */
  private dispatch(body: Uint8Array): boolean {
    const type = body[0]!
    if (type === FABRIC_ENVELOPE_VERSION) {
      this.onEnvelope(body)
      return true
    }
    if (type !== FRAME_TYPE_PATH_CONTROL) {
      this.onProtocolError(new Error(`fabric agent frame type ${type} is unknown`))
      return false
    }
    let frame: AgentPathControlFrame
    try {
      frame = decodePathControlFrame(body)
    }
    catch (error) {
      this.onProtocolError(error instanceof Error ? error : new Error(String(error)))
      return false
    }
    this.onPathControl(frame)
    return true
  }

  private peekLength(): number | null {
    if (this.buffered < FRAME_LENGTH_BYTES) {
      return null
    }
    if (this.chunks[0].byteLength < FRAME_LENGTH_BYTES) {
      this.coalesceHead(FRAME_LENGTH_BYTES)
    }
    return this.chunks[0].readUInt32BE(0)
  }

  private takeFrameBody(length: number): Uint8Array {
    const total = FRAME_LENGTH_BYTES + length
    if (this.chunks[0].byteLength < total) {
      this.coalesceHead(total)
    }
    const head = this.chunks[0]
    const body = head.subarray(FRAME_LENGTH_BYTES, total)
    if (head.byteLength === total) {
      this.chunks.shift()
    }
 else {
      this.chunks[0] = head.subarray(total)
    }
    this.buffered -= total
    return body
  }

  /** Merge leading chunks until the head holds at least `bytes` bytes. */
  private coalesceHead(bytes: number): void {
    const merged: Buffer[] = []
    let total = 0
    while (total < bytes && this.chunks.length > 0) {
      const chunk = this.chunks.shift()
      if (!chunk) {
        break
      }
      merged.push(chunk)
      total += chunk.byteLength
    }
    this.chunks.unshift(Buffer.concat(merged, total))
  }
}
