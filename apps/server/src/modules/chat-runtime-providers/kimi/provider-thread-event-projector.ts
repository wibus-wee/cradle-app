import type { ProviderThreadEvent } from '../../chat-runtime/runtime-provider-types'
import { KimiEventToChunkMapper } from './event-to-chunk-mapper'
import type { KimiWebSocketEvent } from './websocket/client'

export function getKimiEventAgentId(event: KimiWebSocketEvent): string | null {
  return 'agent_id' in event && typeof event.agent_id === 'string' ? event.agent_id : null
}

export class KimiProviderThreadEventProjector {
  private readonly mappers = new Map<string, KimiEventToChunkMapper>()

  project(event: KimiWebSocketEvent): ProviderThreadEvent | null {
    const providerThreadId = getKimiEventAgentId(event)
    if (!providerThreadId || providerThreadId === 'main') {
      return null
    }
    let mapper = this.mappers.get(providerThreadId)
    if (!mapper) {
      mapper = new KimiEventToChunkMapper()
      this.mappers.set(providerThreadId, mapper)
    }
    const chunks = mapper.map(event)
    if (chunks.length === 0) {
      return null
    }
    return {
      providerThreadId,
      providerTurnId: 'turn_id' in event && typeof event.turn_id === 'string' ? event.turn_id : null,
      notification: event,
      chunks,
    }
  }
}
