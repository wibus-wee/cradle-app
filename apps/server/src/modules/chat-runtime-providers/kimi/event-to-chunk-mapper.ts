import type { UIMessageChunk } from 'ai'

import { providerChunk } from '../kit/chunk-mapper'
import { buildKimiToolInput, buildKimiToolOutput } from './tools/mapper'
import type { KimiTranscriptTurn } from './transcript-projector'
import type { KimiTurnItem, KimiWebSocketEvent } from './websocket/client'

interface TrackedItem {
  type: KimiTurnItem['type']
  name?: string
  input?: unknown
  inputText?: string
  textBlockId?: string
  completed: boolean
  errored: boolean
  emittedText: string
  outputEmitted: boolean
}

export class KimiEventToChunkMapper {
  private readonly items = new Map<string, TrackedItem>()
  private textBlockCount = 0
  private thinkingBlockCount = 0
  private readonly itemTurns = new Map<string, string>()

  map(event: KimiWebSocketEvent): UIMessageChunk[] {
    switch (event.type) {
      case 'item':
        return this.mapItemFrame(event.turn_id, event.item)
      case 'item_delta':
        return this.mapItemDelta(event.item_id, event.field, event.delta)
      case 'item_updated':
        return this.mapItemUpdated(event.item_id, event.set)
      case 'item_removed':
        return this.removeItem(event.item_id)
      case 'turn':
        return event.turn.status === 'ended' ? this.finishTurnFromTurn(event.turn) : []
      case 'notice':
        return event.level === 'info'
          ? []
          : [providerChunk.runtimeWarning({
            message: event.title,
            additionalDetails: event.detail ?? event.code ?? null,
          })]
      default:
        return []
    }
  }

  finishFromRecovery(reason: 'completed' | 'cancelled' | 'failed' | 'blocked'): UIMessageChunk[] {
    return this.finishTurn({ reason })
  }

  reconcileTranscriptTurn(turn: KimiTranscriptTurn): UIMessageChunk[] {
    const chunks: UIMessageChunk[] = []
    for (const item of turn.items) {
      switch (item.type) {
        case 'assistant_message':
        case 'reasoning': {
          const tracked = this.trackItem(item.item_id, item.type, turn.turn_id)
          const missing = item.text.startsWith(tracked.emittedText)
            ? item.text.slice(tracked.emittedText.length)
            : item.text
          if (missing.length > 0) {
            chunks.push(...this.emitTextDelta(item.item_id, item.type, missing, turn.turn_id))
          }
          if (item.status === 'ended') {
            chunks.push(...this.closeItemBlock(item.item_id))
          }
          break
        }
        case 'tool_call': {
          const tracked = this.trackToolItem(item.item_id, item.name, item.input ?? item.input_text, turn.turn_id)
          chunks.push(...this.openToolCall(item.item_id, item.name, item.input ?? item.input_text, tracked, turn.turn_id))
          if (item.status === 'ended' && !tracked.completed) {
            chunks.push(...this.completeToolCall(item.item_id, item.outcome === 'failed' || !!item.error, item.error ?? null, item.output, item.input ?? item.input_text))
          }
          break
        }
        case 'notification':
          if (item.status === 'ended' && !this.items.has(`${item.item_id}:notified`)) {
            this.items.set(`${item.item_id}:notified`, this.emptyTracked('notification'))
            chunks.push(providerChunk.runtimeWarning({ message: item.title, additionalDetails: item.body || null }))
          }
          break
      }
    }
    return chunks
  }

  private mapItemFrame(turnId: string, item: KimiTurnItem): UIMessageChunk[] {
    switch (item.type) {
      case 'assistant_message':
      case 'reasoning': {
        const tracked = this.trackItem(item.item_id, item.type, turnId)
        if (item.text && tracked.emittedText.length === 0) {
          return this.emitTextDelta(item.item_id, item.type, item.text, turnId)
        }
        return []
      }
      case 'tool_call': {
        const tracked = this.trackToolItem(item.item_id, item.name, item.input ?? item.input_text, turnId)
        return this.openToolCall(item.item_id, item.name, item.input ?? item.input_text, tracked, turnId)
      }
      case 'notification':
        return item.severity === 'error' || item.severity === 'warning'
          ? [providerChunk.runtimeWarning({ message: item.title, additionalDetails: item.body || null })]
          : []
      default:
        return []
    }
  }

  private mapItemDelta(itemId: string, field: 'text' | 'input_text' | 'output', delta: string): UIMessageChunk[] {
    const tracked = this.items.get(itemId)
    if (!tracked) {
      return []
    }
    if (field === 'text') {
      return this.emitTextDelta(itemId, tracked.type, delta, this.itemTurns.get(itemId) ?? '')
    }
    if (field === 'input_text') {
      return [providerChunk.toolInputDelta(itemId, delta)]
    }
    return [providerChunk.toolOutputAvailable({
      toolCallId: itemId,
      output: buildKimiToolOutput(tracked.name ?? 'unknown', tracked.input ?? tracked.inputText, delta),
      preliminary: true,
    })]
  }

  private mapItemUpdated(itemId: string, set: Record<string, unknown>): UIMessageChunk[] {
    const tracked = this.items.get(itemId)
    if (!tracked) {
      return []
    }
    const chunks: UIMessageChunk[] = []
    if (tracked.type === 'tool_call') {
      if (typeof set.output === 'string' && !tracked.outputEmitted && tracked.completed === false && set.status !== 'ended') {
        chunks.push(providerChunk.toolOutputAvailable({
          toolCallId: itemId,
          output: buildKimiToolOutput(tracked.name ?? 'unknown', tracked.input ?? tracked.inputText, set.output),
          preliminary: true,
        }))
      }
      if (set.status === 'ended' && !tracked.completed) {
        chunks.push(...this.completeToolCall(
          itemId,
          set.outcome === 'failed' || typeof set.error === 'string',
          typeof set.error === 'string' ? set.error : null,
          typeof set.output === 'string' ? set.output : undefined,
          tracked.input ?? tracked.inputText,
        ))
      }
      return chunks
    }
    if (set.status === 'ended') {
      chunks.push(...this.closeItemBlock(itemId))
    }
    return chunks
  }

  private removeItem(itemId: string): UIMessageChunk[] {
    const chunks = this.closeItemBlock(itemId)
    this.items.delete(itemId)
    this.itemTurns.delete(itemId)
    return chunks
  }

  private finishTurnFromTurn(turn: {
    turn_id: string
    outcome?: 'completed' | 'interrupted' | 'failed'
    end_reason?: 'user_cancelled' | 'aborted' | 'max_steps' | 'error' | 'filtered' | 'blocked'
    duration_ms?: number
    error?: { code: string, message: string, retryable?: boolean }
  }): UIMessageChunk[] {
    const reason = turn.outcome === 'completed'
      ? 'completed'
      : turn.end_reason === 'user_cancelled' || turn.end_reason === 'aborted'
        ? 'cancelled'
        : turn.end_reason === 'blocked'
          ? 'blocked'
          : 'failed'
    return this.finishTurn({
      turnId: turn.turn_id,
      reason,
      interruptReason: turn.end_reason,
      durationMs: turn.duration_ms,
      error: turn.error ? { code: turn.error.code, message: turn.error.message, retryable: turn.error.retryable ?? false } : undefined,
    })
  }

  private finishTurn(input: {
    turnId?: string
    reason: 'completed' | 'cancelled' | 'failed' | 'blocked'
    interruptReason?: 'user_cancelled' | 'aborted' | 'max_steps' | 'error' | 'filtered' | 'blocked'
    durationMs?: number
    error?: { code: string, message: string, retryable: boolean }
  }): UIMessageChunk[] {
    const interruptIsFailure = input.interruptReason === 'max_steps'
      || input.interruptReason === 'error'
      || input.interruptReason === 'filtered'
      || input.interruptReason === 'blocked'
    const finishReason = input.reason === 'failed' || input.reason === 'blocked' || interruptIsFailure
      ? 'error'
      : 'stop'

    return [
      ...this.closeAllBlocks(),
      {
        type: 'data-runtime-event',
        data: {
          kind: 'kimi.turn.ended',
          turnId: input.turnId ?? null,
          reason: input.reason,
          interruptReason: input.interruptReason ?? null,
          durationMs: input.durationMs ?? null,
          error: input.error ?? null,
        },
      },
      providerChunk.finish(finishReason),
    ]
  }

  private emptyTracked(type: KimiTurnItem['type']): TrackedItem {
    return { type, completed: false, errored: false, emittedText: '', outputEmitted: false }
  }

  private trackItem(itemId: string, type: KimiTurnItem['type'], turnId: string): TrackedItem {
    let tracked = this.items.get(itemId)
    if (!tracked) {
      tracked = this.emptyTracked(type)
      this.items.set(itemId, tracked)
    }
    if (!this.itemTurns.has(itemId)) {
      this.itemTurns.set(itemId, turnId)
    }
    return tracked
  }

  private trackToolItem(itemId: string, name: string, input: unknown, turnId: string): TrackedItem {
    const tracked = this.trackItem(itemId, 'tool_call', turnId)
    tracked.name = name
    if (input !== undefined) {
      if (typeof input === 'string') {
        tracked.inputText = input
      }
      else {
        tracked.input = input
      }
    }
    return tracked
  }

  private emitTextDelta(itemId: string, type: KimiTurnItem['type'], delta: string, turnId: string): UIMessageChunk[] {
    if (!delta) {
      return []
    }
    const tracked = this.items.get(itemId)
    if (!tracked) {
      return []
    }
    tracked.emittedText += delta
    if (type === 'reasoning') {
      if (tracked.textBlockId) {
        return [providerChunk.reasoningDelta(tracked.textBlockId, delta)]
      }
      this.thinkingBlockCount += 1
      const id = `kimi-thinking-${turnId}-${this.thinkingBlockCount}`
      tracked.textBlockId = id
      return [providerChunk.reasoningStart(id), providerChunk.reasoningDelta(id, delta)]
    }
    if (tracked.textBlockId) {
      return [providerChunk.textDelta(tracked.textBlockId, delta)]
    }
    this.textBlockCount += 1
    const id = `kimi-text-${turnId}-${this.textBlockCount}`
    tracked.textBlockId = id
    return [providerChunk.textStart(id), providerChunk.textDelta(id, delta)]
  }

  private openToolCall(itemId: string, name: string, input: unknown, tracked: TrackedItem, _turnId: string): UIMessageChunk[] {
    if (tracked.completed || tracked.outputEmitted) {
      return []
    }
    if (this.items.has(`${itemId}:opened`)) {
      return []
    }
    this.items.set(`${itemId}:opened`, this.emptyTracked('tool_call'))
    return [
      providerChunk.toolInputStart(itemId, name),
      providerChunk.toolInputAvailable({
        toolCallId: itemId,
        toolName: name,
        input: buildKimiToolInput(name, input),
      }),
    ]
  }

  private completeToolCall(itemId: string, errored: boolean, error: string | null, output: unknown, input: unknown): UIMessageChunk[] {
    const tracked = this.items.get(itemId)
    if (!tracked || tracked.completed) {
      return []
    }
    tracked.completed = true
    tracked.errored = errored
    if (errored) {
      return [providerChunk.toolOutputError(itemId, error ?? 'Kimi tool call failed.')]
    }
    tracked.outputEmitted = true
    return [providerChunk.toolOutputAvailable({
      toolCallId: itemId,
      output: buildKimiToolOutput(tracked.name ?? 'unknown', input ?? tracked.input ?? tracked.inputText, output),
    })]
  }

  private closeItemBlock(itemId: string): UIMessageChunk[] {
    const tracked = this.items.get(itemId)
    if (!tracked?.textBlockId) {
      return []
    }
    const blockId = tracked.textBlockId
    tracked.textBlockId = undefined
    return tracked.type === 'reasoning'
      ? [providerChunk.reasoningEnd(blockId)]
      : [providerChunk.textEnd(blockId)]
  }

  private closeAllBlocks(): UIMessageChunk[] {
    const chunks: UIMessageChunk[] = []
    for (const itemId of this.items.keys()) {
      chunks.push(...this.closeItemBlock(itemId))
    }
    return chunks
  }
}
