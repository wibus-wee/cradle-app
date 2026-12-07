import { createHash } from 'node:crypto'

import type { RuntimeUsageEvent, TokenUsage } from '../../chat-runtime/runtime-provider-types'
import type { KimiAgentUsage, KimiWebSocketEvent } from './websocket/client'

export class KimiUsageEventProjector {
  private modelId: string | null
  private readonly projectedTurnIds = new Set<string>()

  constructor(
    private readonly providerSessionId: string,
    fallbackModelId: string | null | undefined,
  ) {
    this.modelId = fallbackModelId?.trim() || null
  }

  project(event: KimiWebSocketEvent): RuntimeUsageEvent | null {
    if (event.type === 'agent' && event.agent.model) {
      this.modelId = event.agent.model.trim() || this.modelId
      return null
    }
    if (event.type !== 'turn') {
      return null
    }
    const usage = event.turn.usage
    if (!usage || !this.modelId || this.projectedTurnIds.has(event.turn.turn_id)) {
      return null
    }
    this.projectedTurnIds.add(event.turn.turn_id)
    const tokenUsage = toTokenUsage(usage)
    if (tokenUsage.totalTokens <= 0) {
      return null
    }
    const providerThreadId = event.agent_id?.trim() || this.providerSessionId
    return {
      id: createKimiUsageEventId(providerThreadId, event.turn.turn_id),
      providerThreadId,
      providerTurnId: event.turn.turn_id,
      modelId: this.modelId,
      occurredAt: parseKimiTimestamp(event.turn.ended_at),
      usage: tokenUsage,
      providerTotal: tokenUsage,
    }
  }
}

export function createKimiUsageEventId(providerThreadId: string, providerTurnId: string): string {
  return createHash('sha256')
    .update(['kimi', providerThreadId, providerTurnId].join(':'))
    .digest('hex')
}

function toTokenUsage(usage: KimiAgentUsage): TokenUsage {
  const promptTokens = usage.input_other + usage.input_cache_read + usage.input_cache_creation
  return {
    promptTokens,
    completionTokens: usage.output,
    totalTokens: promptTokens + usage.output,
    cachedInputTokens: usage.input_cache_read,
    cacheWriteInputTokens: usage.input_cache_creation,
  }
}

function parseKimiTimestamp(timestamp: unknown): number {
  if (typeof timestamp !== 'string') {
    return Math.floor(Date.now() / 1000)
  }
  const occurredAt = Date.parse(timestamp)
  return Number.isFinite(occurredAt)
    ? Math.floor(occurredAt / 1000)
    : Math.floor(Date.now() / 1000)
}
