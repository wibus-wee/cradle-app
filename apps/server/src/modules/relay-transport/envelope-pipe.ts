import type { Logger } from '../../logging/logger'
import { getLogger } from '../../logging/logger'
import type { RelayStatusSnapshot } from '../fabric/relay-accounting'
import { AgentEnvelopePipe, probeFabricAgent } from './agent-envelope-pipe'
import { WebSocketEnvelopePipe } from './websocket-envelope-pipe'

/**
 * Transport of one relayd connection.
 *
 * `websocket` dials relayd from this process. `agent` hands the same dial to a
 * local fabric-agent over loopback IPC so the network-facing data plane can
 * live outside the Cradle Server. Both carry complete Fabric v3 envelopes and
 * are interchangeable to every caller.
 */
export type EnvelopePipeTransport = 'websocket' | 'agent'

export interface EnvelopePipeCloseEvent {
  /** Transport close code, or `null` when the transport failed without one. */
  code: number | null
  reason: string
  /** Local failure that caused the close, when one was observed. */
  cause?: Error
}

export interface EnvelopePipeCallbacks {
  /** One complete Fabric v3 envelope, viewed in place where the transport allows. */
  onEnvelope: (envelope: Uint8Array) => void
  /**
   * One opaque path-negotiation payload from the local agent, addressed to the
   * link it belongs to. Transports with no path-control channel never call it.
   */
  onPathControl?: (linkId: string, payload: Uint8Array) => void
  /**
   * One `relay-request` from the local agent: it wants an allocation for
   * `linkId` because a direct path failed. The pipe validates the frame only;
   * selection, allocation, and the `relay-grant` answer belong to the caller.
   *
   * Only the controller's agent asks, because only it initiates the race.
   */
  onRelayRequest?: (linkId: string) => void
  /**
   * One `relay-status` snapshot from the donor's agent: what it is forwarding,
   * for how long, and how much its caps dropped. Only the donor agent sends it,
   * every reporting interval while it relays and once when it starts.
   */
  onRelayStatus?: (snapshot: RelayStatusSnapshot) => void
  /**
   * One agent-only control message (`relay-config`, `relay-grant`) this pipe
   * ignored, at most once per type. Diagnostic only: the Cradle Server never
   * consumes them, and ignoring one never affects the link.
   */
  onIgnoredControl?: (type: string) => void
  /** Fired at most once, and never after an explicit `close()` or a failed `connect()`. */
  onClose: (event: EnvelopePipeCloseEvent) => void
}

/** What a donor agent may spend. Mirrors relayd's private donor caps. */
export interface RelayAgentCaps {
  durationSeconds: number
  byteCap: number
  maxBytesPerSecond: number
  maxAllocations: number
}

/**
 * Donor configuration for one agent (`relay-config` on the IPC contract).
 *
 * Advisory by design: an agent that never receives it simply never relays, so
 * a lost message costs an optimization and never a Fabric link.
 */
export interface RelayAgentConfig {
  enabled: boolean
  /** Unpadded base64url of relayd's Ed25519 allocation key. */
  relayPublicKey: string
  caps: RelayAgentCaps
}

/**
 * The minimal relayd transport contract shared by the direct WebSocket pipe
 * and the fabric-agent IPC pipe. It deliberately knows nothing about Fabric
 * sessions, flow control, or reconnect policy: callers own all three.
 */
export interface EnvelopePipe {
  /** The hop carrying this pipe right now; diagnostic only. */
  readonly transport: EnvelopePipeTransport
  /** Dial and authenticate. Rejects when the pipe never became usable. */
  connect: () => Promise<void>
  /** Queue one complete envelope. No-op before `connect()` resolves or after close. */
  send: (envelope: Uint8Array) => void
  /**
   * Queue one opaque path-negotiation payload for `linkId` at the local agent.
   * A transport without a path-control channel drops it: path negotiation is an
   * agent-only concern, so losing it never affects the link.
   */
  sendPathControl: (linkId: string, payload: Uint8Array) => void
  /**
   * Tell the local agent whether this Node relays, with which key it verifies
   * grants, and what it may spend. Dropped by transports with no agent.
   */
  sendRelayConfig: (config: RelayAgentConfig) => void
  /**
   * Hand `linkId` one relay allocation, as relayd minted it. Dropped by
   * transports with no agent, because a relayed path needs an agent to bind it.
   */
  sendRelayGrant: (linkId: string, grant: string, endpoints: string[]) => void
  /**
   * Close now. Callbacks are suppressed afterwards, so a caller that closes on
   * purpose owns whatever state transition follows.
   */
  close: (code?: number, reason?: string) => void
}

interface FabricRelayTargetBase {
  /** Base relay URL, e.g. `http://127.0.0.1:8787`. Paths are derived per transport. */
  relayUrl: string
  fabricId: string
  nodeId: string
  /** Already-signed Fabric auth headers for the relayd upgrade request. */
  headers: Record<string, string>
}

/**
 * What the pipe should dial. The agent appends its own relayd path, so only the
 * base URL and the route identity cross the IPC boundary.
 */
export type FabricRelayTarget
  = | (FabricRelayTargetBase & { mode: 'node' })
    | (FabricRelayTargetBase & { mode: 'controller', linkId: string })

/** The relayd WebSocket endpoint this target maps onto. */
export function relayTargetEndpointUrl(target: FabricRelayTarget): string {
  const path = target.mode === 'node'
    ? '/v1/ws/nodes'
    : `/v1/ws/controllers/${encodeURIComponent(target.linkId)}`
  return relayEndpointUrl(target.relayUrl, path)
}

/** Build the `ws(s)` URL for one relayd endpoint path from the configured relay URL. */
export function relayEndpointUrl(relayUrl: string, path: string): string {
  const url = new URL(path, `${relayUrl.replace(/\/+$/u, '')}/`)
  if (url.protocol === 'http:') {
    url.protocol = 'ws:'
  }
 else if (url.protocol === 'https:') {
    url.protocol = 'wss:'
  }
  return url.toString()
}

/** Throttles the fallback warning; it must never influence which transport is tried. */
export interface FabricAgentFallbackState {
  lastReportedAt: number | null
}

export const FABRIC_AGENT_FALLBACK_WARN_INTERVAL_MS = 60_000

export const sharedFabricAgentFallbackState: FabricAgentFallbackState = { lastReportedAt: null }

export interface OpenEnvelopePipeOptions {
  target: FabricRelayTarget
  callbacks: EnvelopePipeCallbacks
  /**
   * Called with each candidate pipe before it connects, so the caller can close
   * an in-flight attempt from its own stop/teardown path.
   */
  onPipe?: (pipe: EnvelopePipe) => void
  /** Direct-WebSocket upgrade rejections, forwarded from the `ws` client. */
  onUnexpectedResponse?: (statusCode: number) => void
  logger?: Pick<Logger, 'warn'>
  env?: Record<string, string | undefined>
  /** Shared throttling state for the fallback warning. */
  fallbackState?: FabricAgentFallbackState
  agentConnectTimeoutMs?: number
}

/**
 * Open the best available pipe for `target`.
 *
 * A fabric-agent is used when `CRADLE_FABRIC_AGENT_LOCATOR` resolves to a live,
 * healthy agent. Every way the agent can be unusable — missing locator, dead
 * process, failed health probe, refused token, or a connection lost before any
 * envelope crossed — continues the same attempt over a direct relayd
 * WebSocket. The agent is therefore an optimization that can never fail a
 * Fabric link on its own.
 */
export async function openEnvelopePipe(options: OpenEnvelopePipeOptions): Promise<EnvelopePipe> {
  const logger = options.logger ?? getLogger().child({ module: 'relay-transport' })
  const fallbackState = options.fallbackState ?? sharedFabricAgentFallbackState

  const reportFallback = (reason: string): void => {
    const now = Date.now()
    if (fallbackState.lastReportedAt !== null && now - fallbackState.lastReportedAt < FABRIC_AGENT_FALLBACK_WARN_INTERVAL_MS) {
      return
    }
    fallbackState.lastReportedAt = now
    logger.warn('Fabric agent transport unavailable, using relayd WebSockets', {
      mode: options.target.mode,
      reason,
    })
  }

  const openDirectWebSocket = async (register: boolean): Promise<EnvelopePipe> => {
    const websocket = new WebSocketEnvelopePipe({
      url: relayTargetEndpointUrl(options.target),
      headers: options.target.headers,
      onEnvelope: options.callbacks.onEnvelope,
      onClose: options.callbacks.onClose,
      onUnexpectedResponse: options.onUnexpectedResponse,
    })
    // A fallback opened from inside the agent pipe stays owned by that pipe, so
    // the caller keeps one stable handle to close.
    if (register) {
      options.onPipe?.(websocket)
    }
    await websocket.connect()
    return websocket
  }

  const availability = await probeFabricAgent(options.env)
  if (availability.available) {
    const agent = new AgentEnvelopePipe({
      ...options.callbacks,
      locator: availability.locator,
      target: options.target,
      connectTimeoutMs: options.agentConnectTimeoutMs,
      fallback: async () => {
        reportFallback('fabric agent connection lost before the first envelope')
        return openDirectWebSocket(false)
      },
    })
    options.onPipe?.(agent)
    try {
      await agent.connect()
      return agent
    }
    catch (error) {
      reportFallback(error instanceof Error ? error.message : String(error))
    }
  }
 else if (availability.configured) {
    reportFallback(availability.reason)
  }

  return openDirectWebSocket(true)
}
