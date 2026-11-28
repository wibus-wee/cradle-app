import WebSocket from 'ws'

import type { EnvelopePipe, EnvelopePipeCallbacks, EnvelopePipeTransport, RelayAgentConfig } from './envelope-pipe'
import { closeRelayWebSocket } from './websocket'
import { relayWebSocketDataView } from './websocket-data'

export interface WebSocketEnvelopePipeOptions extends EnvelopePipeCallbacks {
  /** Complete `ws(s)://` relayd endpoint URL. */
  url: string
  /** Already-signed Fabric auth headers presented on the upgrade request. */
  headers: Record<string, string>
  onUnexpectedResponse?: (statusCode: number) => void
}

/**
 * Direct relayd WebSocket transport: one socket, one relayd peer.
 *
 * This is the pre-existing behaviour and the fallback whenever the
 * fabric-agent is absent or unusable.
 */
export class WebSocketEnvelopePipe implements EnvelopePipe {
  readonly transport: EnvelopePipeTransport = 'websocket'

  private ws: WebSocket | null = null
  private closeEmitted = false
  private connectReject: ((error: Error) => void) | null = null

  constructor(private readonly options: WebSocketEnvelopePipeOptions) {}

  connect(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      let settled = false
      const settleConnected = () => {
        if (settled) {
          return
        }
        settled = true
        this.connectReject = null
        resolve()
      }
      const settleFailed = (error: Error) => {
        if (settled) {
          return
        }
        settled = true
        this.connectReject = null
        // A failed connect is reported through the rejection; the socket's own
        // teardown must not surface as a second close to the caller.
        this.closeEmitted = true
        reject(error)
        const ws = this.ws
        this.ws = null
        if (ws) {
          closeRelayWebSocket(ws)
        }
      }
      this.connectReject = settleFailed

      let ws: WebSocket
      try {
        ws = new WebSocket(this.options.url, { headers: this.options.headers })
      }
 catch (error) {
        settleFailed(error instanceof Error ? error : new Error(String(error)))
        return
      }
      this.ws = ws

      ws.on('message', (data) => {
        this.options.onEnvelope(relayWebSocketDataView(data))
      })
      ws.once('open', () => settleConnected())
      ws.once('unexpected-response', (_request, response) => {
        const status = response.statusCode ?? 0
        this.options.onUnexpectedResponse?.(status)
        settleFailed(new Error(`relayd rejected the Fabric upgrade with HTTP ${status}`))
      })
      ws.on('error', (error) => {
        if (!settled) {
          settleFailed(error)
          return
        }
        this.emitClose({ code: null, reason: error.message, cause: error })
      })
      ws.once('close', (code, reason) => this.emitClose({ code, reason: reason.toString() }))
    })
  }

  send(envelope: Uint8Array): void {
    const ws = this.ws
    if (!ws || this.closeEmitted || ws.readyState !== WebSocket.OPEN) {
      return
    }
    ws.send(envelope)
  }

  /**
   * No-op. Path negotiation exists only between two fabric-agents; a direct
   * relayd WebSocket has no direct path to negotiate, so there is nothing to
   * hand on and `onPathControl` is never invoked here.
   */
  sendPathControl(_linkId: string, _payload: Uint8Array): void {}

  /**
   * No-op. Peer relaying is donor configuration for the local agent; a direct
   * relayd WebSocket neither relays for anyone nor can use a relayed path, so
   * there is no consumer for either message.
   */
  sendRelayConfig(_config: RelayAgentConfig): void {}

  /** No-op, for the same reason as `sendRelayConfig`. */
  sendRelayGrant(_linkId: string, _grant: string, _endpoints: string[]): void {}

  close(code?: number, reason?: string): void {
    this.closeEmitted = true
    const ws = this.ws
    this.ws = null
    const reject = this.connectReject
    this.connectReject = null
    // A caller that aborts a dial must not leave `connect()` pending forever.
    reject?.(new Error('relay WebSocket pipe was closed before it became ready'))
    if (!ws) {
      return
    }
    if (code === undefined && reason === undefined) {
      closeRelayWebSocket(ws)
      return
    }
    ws.removeAllListeners()
    // Aborting an in-flight upgrade emits an error on the next tick.
    ws.once('error', () => {})
    if (ws.readyState === WebSocket.OPEN) {
      ws.close(code, reason)
      return
    }
    ws.terminate()
  }

  private emitClose(event: { code: number | null, reason: string, cause?: Error }): void {
    if (this.closeEmitted) {
      return
    }
    this.closeEmitted = true
    const ws = this.ws
    this.ws = null
    this.options.onClose(event)
    if (ws) {
      // The caller now owns the reconnect or exit path; release the socket so
      // a close callback never leaves a live WebSocket behind.
      closeRelayWebSocket(ws)
    }
  }
}
