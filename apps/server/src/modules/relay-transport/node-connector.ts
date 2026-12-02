import { randomBytes } from 'node:crypto'
import net from 'node:net'

import { AppError } from '../../errors/app-error'
import { CRADLE_RELAY_TOKEN_HEADER } from '../../http/auth'
import { getLogger } from '../../logging/logger'
import type { MembershipCertificate } from '../fabric/protocol'
import { assertFabricCertificate, fabricAuthHeaders, fabricHeadersRecord } from '../fabric/protocol'
import { recordRelayStatus } from '../fabric/relay-accounting'
import { completeNodeEnrollment, fetchRelayKey, getFabricMembership, getRelayVolunteerConfig, hasPendingNodeEnrollment, registerLocalFabricController, registerRelayCapacity, registerRelaySettingsListener, requireFabricMembershipSecretRefs } from '../fabric/service'
import { readSecret, upsertSecret } from '../secrets/service'
import type { EnvelopePipe } from './envelope-pipe'
import { openEnvelopePipe } from './envelope-pipe'
import { decodeFabricEnvelope, encodeFabricEnvelope, toFabricSessionEnvelope } from './fabric-envelope'
import { FabricSession } from './session'

interface ActiveStream { socket: net.Socket, writer: FabricHttpRequestWriter }

/**
 * One authenticated WebSocket per local Node. Each Fabric link has its own
 * encrypted FabricSession and stream map, so a slow or revoked Controller can
 * never share byte accounting with another Controller.
 */
export class FabricNodeConnector {
  private pipe: EnvelopePipe | null = null
  private stopped = false
  private reconnectTimer: NodeJS.Timeout | null = null
  private enrollmentTimer: NodeJS.Timeout | null = null
  private readonly sessions = new Map<string, FabricSession>()
  /** Last link id whose path-control frame had no session, so the debug log stays once-per-link. */
  private lastUnroutedPathControlLinkId: string | null = null
  /** relayd's allocation key from the last successful fetch, reused for withdrawal. */
  private relayPublicKey: string | null = null
  /** Whether relayd currently holds this Node's donor capacity, per this process. */
  private relayCapacityRegistered = false
  /** Whether the current agent was told this Node volunteers. */
  private relayConfiguredAgent = false
  /** Detaches this connector from Fabric relay settings changes. */
  private unregisterRelaySettingsListener: (() => void) | null = null
  private readonly streams = new Map<string, Map<string, ActiveStream>>()
  private readonly logger = getLogger().child({ module: 'fabric-node-connector' })

  constructor(private readonly localServerHost: string, private readonly localServerPort: number) {}

  start(): void {
    this.stopped = false
    this.unregisterRelaySettingsListener ??= registerRelaySettingsListener(() => this.applyRelayPosture())
    if (getFabricMembership()) { void readFabricNodeAuthToken(); void this.connectAfterControllerRegistration(); return }
    if (hasPendingNodeEnrollment()) { void this.completeEnrollment() }
  }

  stop(): void { this.stopped = true; this.unregisterRelaySettingsListener?.(); this.unregisterRelaySettingsListener = null; if (this.reconnectTimer) { clearTimeout(this.reconnectTimer) } if (this.enrollmentTimer) { clearTimeout(this.enrollmentTimer) } this.reconnectTimer = null; this.enrollmentTimer = null; this.pipe?.close(); this.pipe = null; this.sessions.clear(); this.lastUnroutedPathControlLinkId = null; for (const streams of this.streams.values()) { for (const stream of streams.values()) { stream.socket.destroy() } } this.streams.clear() }

  /** Publish this Node's donor posture once its pipe is up. */
  private async publishRelayPosture(pipe: EnvelopePipe): Promise<void> {
    // A relayed path needs a local agent to bind and forward it, so a
    // WebSocket-carried pipe has nothing to configure and no consumer for
    // either message.
    if (pipe.transport !== 'agent') {
      return
    }
    const volunteer = getRelayVolunteerConfig()
    if (!volunteer.enabled) {
      await this.withdrawRelayCapacity(pipe)
      return
    }
    const relayKey = await fetchRelayKey()
    this.relayPublicKey = relayKey.publicKey
    await registerRelayCapacity({
      enabled: true,
      endpoints: volunteer.endpoints,
      byteCap: volunteer.caps.byteCap,
      durationSeconds: volunteer.caps.durationSeconds,
      maxBytesPerSecond: volunteer.caps.maxBytesPerSecond,
      maxAllocations: volunteer.caps.maxAllocations,
    })
    this.relayCapacityRegistered = true
    this.relayConfiguredAgent = true
    pipe.sendRelayConfig({
      enabled: true,
      relayPublicKey: relayKey.publicKey,
      caps: volunteer.caps,
    })
    this.logger.info('Fabric Node volunteers as a peer relay', {
      endpoints: volunteer.endpoints,
      maxAllocations: volunteer.caps.maxAllocations,
    })
  }

  /**
   * Stop offering this Node as a donor.
   *
   * Withdrawal is the same route with no endpoints, so relayd stops advertising
   * this Node instead of keeping stale capacity, and an agent that was told to
   * relay is told to stop on the same pipe that told it to start. `pipe` is
   * null when the caller has no live agent left to configure.
   */
  private async withdrawRelayCapacity(pipe: EnvelopePipe | null): Promise<void> {
    if (!this.relayCapacityRegistered) {
      return
    }
    const { caps } = getRelayVolunteerConfig()
    this.relayCapacityRegistered = false
    await registerRelayCapacity({
      enabled: false,
      endpoints: [],
      byteCap: caps.byteCap,
      durationSeconds: caps.durationSeconds,
      maxBytesPerSecond: caps.maxBytesPerSecond,
      maxAllocations: caps.maxAllocations,
    })
    if (this.relayConfiguredAgent && this.relayPublicKey && pipe) {
      this.relayConfiguredAgent = false
      pipe.sendRelayConfig({ enabled: false, relayPublicKey: this.relayPublicKey, caps })
    }
  }

  /**
   * Apply a saved donor posture to the live transport.
   *
   * The settings route has already persisted the change; this only tells the two
   * things that consume it. Application stays best-effort for the same reason
   * `publishRelayPosture` is: a Relay that refuses the call costs peer relaying
   * only, and the next connect publishes whatever is saved by then.
   */
  private applyRelayPosture(): void {
    if (this.stopped) {
      return
    }
    const pipe = this.pipe
    const applying = pipe && pipe.transport === 'agent'
      ? this.publishRelayPosture(pipe)
      // Nothing to configure without a local agent, but relayd may still hold
      // capacity registered through an earlier agent pipe: withdraw it.
      : this.withdrawRelayCapacity(null)
    void applying.catch((error) => {
      this.logger.warn('Fabric peer-relay posture was not applied', {
        transport: pipe?.transport,
        error: error instanceof Error ? error.message : String(error),
        code: error instanceof AppError ? error.code : undefined,
      })
    })
  }

  private async completeEnrollment(): Promise<void> {
    if (this.stopped || !hasPendingNodeEnrollment()) { return }
    try {
      const membership = await completeNodeEnrollment()
      if (membership) { readFabricNodeAuthToken(); void this.connect(); return }
    }
 catch { /* Retry while the owner is deciding. */ }
    if (!this.stopped) { this.enrollmentTimer = setTimeout(() => void this.completeEnrollment(), 1_000); this.enrollmentTimer.unref?.() }
  }

  private async registerLocalController(): Promise<void> {
    try {
      if (await registerLocalFabricController()) {
        const membership = getFabricMembership()
        this.logger.info('Fabric owner Controller registered with relay', {
          fabricId: membership?.fabricId,
          nodeId: membership?.localNodeId,
        })
      }
    }
    catch (error) {
      this.logger.warn('Fabric owner Controller registration failed', {
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  private async connectAfterControllerRegistration(): Promise<void> {
    await this.registerLocalController()
    if (!this.stopped) {
      await this.connect()
    }
  }

  private async connect(): Promise<void> {
    if (this.stopped) { return }
    const membership = getFabricMembership()
    if (!membership || membership.role === 'pending-node') { return }
    const secretRefs = requireFabricMembershipSecretRefs()
    const headers = fabricHeadersRecord(fabricAuthHeaders(membership.nodeCertificate, readSecret(secretRefs.identityKeySecretId), 'GET', '/v1/ws/nodes'))
    const fabricId = membership.fabricId
    const nodeId = membership.localNodeId
    // The pipe is the only thing that changes between the direct relayd
    // WebSocket and the local fabric-agent; routing, sessions, and reconnect
    // policy stay here.
    let active: EnvelopePipe | null = null
    const currentPipe = (): EnvelopePipe | null => active
    const reconnect = (pipe: EnvelopePipe) => {
      if (this.stopped || this.pipe !== pipe) { return }
      this.pipe = null
      this.reconnectTimer = setTimeout(() => void this.connect(), 1_000)
      this.reconnectTimer.unref?.()
    }
    let pipe: EnvelopePipe
    try {
      pipe = await openEnvelopePipe({
        target: { mode: 'node', relayUrl: membership.relayUrl, fabricId, nodeId, headers },
        logger: this.logger,
        onPipe: (candidate) => { active = candidate; this.pipe = candidate },
        onUnexpectedResponse: status => this.logger.warn('Fabric Node relay upgrade was rejected', {
          fabricId,
          nodeId,
          status,
        }),
        callbacks: {
          onEnvelope: (bytes) => {
            try { this.handleEnvelope(bytes, membership.nodeCertificate, readSecret(secretRefs.encryptionKeySecretId), fabricId) }
            catch (error) {
              this.logger.warn('Fabric Node rejected inbound relay frame', {
                fabricId,
                nodeId,
                transport: currentPipe()?.transport,
                error: error instanceof Error ? error.message : String(error),
              })
              const pipe = currentPipe()
              if (!pipe) { return }
              pipe.close(1008, 'Invalid Fabric frame')
              reconnect(pipe)
            }
          },
          onPathControl: (linkId, payload) => this.relayPathControlToSession(fabricId, linkId, payload),
          onRelayStatus: snapshot => recordRelayStatus(snapshot),
          onIgnoredControl: type => this.logger.debug('Fabric Node ignored an agent-only control message', {
            fabricId,
            nodeId,
            type,
          }),
          onClose: (event) => {
            this.logger.warn('Fabric Node relay connection closed', {
              fabricId,
              nodeId,
              transport: currentPipe()?.transport,
              code: event.code,
              reason: event.reason,
              ...(event.cause ? { error: event.cause.message } : {}),
            })
            const pipe = currentPipe()
            if (pipe) { reconnect(pipe) }
          },
        },
      })
    }
 catch (error) {
      this.logger.warn('Fabric Node relay connection failed', {
        fabricId,
        nodeId,
        transport: currentPipe()?.transport,
        error: error instanceof Error ? error.message : String(error),
      })
      if (this.stopped) { return }
      this.pipe = null
      this.reconnectTimer = setTimeout(() => void this.connect(), 1_000)
      this.reconnectTimer.unref?.()
      return
    }
    if (this.stopped) { pipe.close(); return }
    this.logger.info('Fabric Node connected to relay', {
      fabricId,
      nodeId,
      transport: pipe.transport,
    })
    // Donor posture never blocks the link: a Relay that refuses the capacity
    // call, or a key it cannot serve, costs peer relaying only.
    void this.publishRelayPosture(pipe).catch((error) => {
      this.logger.warn('Fabric peer-relay posture was not published', {
        fabricId,
        nodeId,
        transport: pipe.transport,
        error: error instanceof Error ? error.message : String(error),
        code: error instanceof AppError ? error.code : undefined,
      })
    })
  }

  private handleEnvelope(bytes: Uint8Array, nodeCertificate: MembershipCertificate, encryptionPrivateKey: string, fabricId: string): void {
    const envelope = decodeFabricEnvelope(bytes)
    if (envelope.fabricId !== fabricId || envelope.nodeId !== nodeCertificate.subjectId) { throw new AppError({ code: 'fabric_protocol_route_mismatch', status: 400, message: 'Fabric relay route mismatch.' }) }
    if (envelope.kind === 'link_open') { this.openLink(envelope.linkId, envelope.payload, nodeCertificate, encryptionPrivateKey, fabricId); return }
    const session = this.sessions.get(envelope.linkId)
    if (!session) { throw new AppError({ code: 'fabric_link_not_open', status: 400, message: 'Fabric link has not been authorized by this Node.' }) }
    session.handleEnvelope(toFabricSessionEnvelope(envelope))
  }

  /**
   * Carry one path-control payload from the agent into the encrypted session of
   * the link it names. The peer's agent may speak before that link's session
   * exists, and path negotiation is optional, so an unknown or not-yet-ready
   * link drops the payload instead of failing the pipe.
   */
  private relayPathControlToSession(fabricId: string, linkId: string, payload: Uint8Array): void {
    const session = this.sessions.get(linkId)
    if (session?.isReady) {
      this.lastUnroutedPathControlLinkId = null
      session.sendPathControl(payload)
      return
    }
    if (this.lastUnroutedPathControlLinkId !== linkId) {
      this.lastUnroutedPathControlLinkId = linkId
      this.logger.debug('Fabric Node dropped a path-control frame without an open link session', {
        fabricId,
        linkId,
        linkSessionOpen: session !== undefined,
      })
    }
  }

  private openLink(linkId: string, payload: Uint8Array, nodeCertificate: MembershipCertificate, encryptionPrivateKey: string, fabricId: string): void {
    if (this.sessions.has(linkId)) { return }
    const controller = JSON.parse(new TextDecoder().decode(payload)) as MembershipCertificate
    assertFabricCertificate(controller, nodeCertificate.issuerPubkey, fabricId)
    if (controller.subjectKind !== 'controller' || (controller.nodeId !== undefined && controller.nodeId !== nodeCertificate.subjectId) || !controller.scopes.some(scope => scope === 'control' || scope === 'admin')) { throw new AppError({ code: 'fabric_controller_unauthorized', status: 403, message: 'Controller certificate cannot control this Node.' }) }
    const streams = new Map<string, ActiveStream>(); this.streams.set(linkId, streams)
    const session = new FabricSession('node', encryptionPrivateKey, {
      fabricId,
      linkId,
      expectedPeerPubkey: controller.encryptionPubkey,
      ourPublicKeyBase64: nodeCertificate.encryptionPubkey,
      encodeOutboundEnvelope: frame => encodeFabricEnvelope({ fabricId, nodeId: nodeCertificate.subjectId, linkId }, frame),
    }, {
      send: (data) => { this.pipe?.send(data) },
      onPathControl: (payload) => { this.pipe?.sendPathControl(linkId, payload) },
      onStreamOpen: streamId => this.openStream(linkId, streamId, session),
      onStreamData: (streamId, data) => { const stream = streams.get(streamId); stream?.writer.write(data, consumed => session.reportStreamDataConsumed(streamId, consumed)) },
      onStreamClose: (streamId) => { streams.get(streamId)?.socket.destroy(); streams.delete(streamId) },
      onPeerClosed: () => this.closeLink(linkId),
onError: () => this.closeLink(linkId),
      onPauseStream: streamId => streams.get(streamId)?.socket.pause(),
onResumeStream: streamId => streams.get(streamId)?.socket.resume(),
    })
    this.sessions.set(linkId, session); session.start()
  }

  private openStream(linkId: string, streamId: string, session: FabricSession): void {
    const socket = net.connect({ host: this.localServerHost, port: this.localServerPort })
    const streams = this.streams.get(linkId)!; streams.set(streamId, { socket, writer: new FabricHttpRequestWriter(socket, readFabricNodeAuthToken(), () => session.closeStream(streamId, 'invalid relay request')) })
    socket.on('data', chunk => session.writeStreamData(streamId, new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength)))
    socket.on('close', () => { session.closeStream(streamId, 'local server socket closed'); streams.delete(streamId) })
    socket.on('error', () => { session.closeStream(streamId, 'local server socket error'); streams.delete(streamId) })
  }

  private closeLink(linkId: string): void { this.sessions.get(linkId)?.close(); this.sessions.delete(linkId); for (const stream of this.streams.get(linkId)?.values() ?? []) { stream.socket.destroy() } this.streams.delete(linkId) }
}

function readFabricNodeAuthToken(): string {
  const membership = getFabricMembership(); if (!membership) { throw new Error('Fabric membership is unavailable') }
  const id = `fabric-node-auth:${membership.fabricId}:${membership.localNodeId}`
  try { return readSecret(id) }
 catch { const token = randomBytes(32).toString('base64url'); upsertSecret({ id, kind: 'system-fabric-node-auth-token', label: 'Cradle Fabric Node tunnel token', secret: token }); return token }
}

export function listActiveFabricNodeAuthTokens(): string[] {
  try { return [readFabricNodeAuthToken()] }
 catch { return [] }
}

class FabricHttpRequestWriter {
  private buffered: Buffer[] = []; private length = 0; private released = false; private pendingBytes = 0
  constructor(private readonly socket: net.Socket, private readonly token: string, private readonly reject: () => void) {}
  write(data: Uint8Array, consumed: (bytes: number) => void): void {
    const chunk = Buffer.from(data); if (this.released) { return this.writeSocket(chunk, data.byteLength, consumed) }
    this.buffered.push(chunk); this.length += chunk.byteLength; this.pendingBytes += chunk.byteLength
    if (this.length > 64 * 1024) { return this.reject() }
    const all = Buffer.concat(this.buffered, this.length); const end = all.indexOf('\r\n\r\n'); if (end < 0) { return }
    const head = rewriteHead(all.subarray(0, end).toString('latin1'), this.token); if (!head) { return this.reject() }
    this.released = true; const original = this.pendingBytes; this.buffered = []; this.length = 0; this.pendingBytes = 0
    this.writeSocket(Buffer.concat([Buffer.from(`${head}\r\n\r\n`, 'latin1'), all.subarray(end + 4)]), original, consumed)
  }

  private writeSocket(data: Buffer, original: number, consumed: (bytes: number) => void): void {
 this.socket.write(data, (error) => {
 if (error) { this.socket.destroy() }
 else { consumed(original) }
})
}
}

function rewriteHead(header: string, token: string): string | null {
  const lines = header.split('\r\n'); if (!lines[0] || !/^[A-Z!#$%&'*+.^_`|~-]+ \S+ HTTP\/1\.[01]$/.test(lines[0])) { return null }
  const hasUpgrade = lines.slice(1).some(line => line.toLowerCase().startsWith('upgrade:') || line.toLowerCase().includes('connection: upgrade'))
  return [lines[0], ...lines.slice(1).filter(line => !line.toLowerCase().startsWith(`${CRADLE_RELAY_TOKEN_HEADER}:`) && !line.toLowerCase().startsWith('connection:')), `${CRADLE_RELAY_TOKEN_HEADER}: ${token}`, ...(hasUpgrade ? [] : ['Connection: close'])].join('\r\n')
}
