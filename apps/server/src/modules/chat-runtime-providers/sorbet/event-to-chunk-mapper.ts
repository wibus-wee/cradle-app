import { randomUUID } from 'node:crypto'

import type { RunLiveEvent } from '@sorbetai/runtime'
import type { UIMessageChunk } from 'ai'

import { providerChunk } from '../kit/chunk-mapper'
import { createSorbetToolInputPayload, createSorbetToolResultPayload } from './tools/mapper'

export interface SorbetBridgeState {
  textBlocks: Map<number, string>
  reasoningBlocks: Map<number, string>
  toolCalls: Map<string, {
    apiName: string
    args: unknown
  }>
  assistantStarted: boolean
  sawRetry: boolean
}

export function createSorbetBridgeState(): SorbetBridgeState {
  return {
    textBlocks: new Map(),
    reasoningBlocks: new Map(),
    toolCalls: new Map(),
    assistantStarted: false,
    sawRetry: false,
  }
}

export function mapSorbetLiveEventToChunks(
  event: RunLiveEvent,
  state: SorbetBridgeState,
): UIMessageChunk[] {
  switch (event.type) {
    case 'message_update':
      return mapSorbetAssistantMessageEvent(event.assistantMessageEvent, state)
    case 'tool_execution_start':
      state.toolCalls.set(event.toolCallId, {
        apiName: event.toolName,
        args: event.args,
      })
      return [
        providerChunk.toolInputStart(event.toolCallId, event.toolName),
        providerChunk.toolInputAvailable({
          toolCallId: event.toolCallId,
          toolName: event.toolName,
          input: createSorbetToolInputPayload(event.toolName, event.args),
        }),
      ]
    case 'tool_execution_end': {
      const toolCall = state.toolCalls.get(event.toolCallId) ?? {
        apiName: event.toolName,
        args: undefined,
      }
      state.toolCalls.delete(event.toolCallId)
      if (event.isError) {
        return [providerChunk.toolOutputError(event.toolCallId, readToolErrorText(event.result))]
      }
      return [providerChunk.toolOutputAvailable({
        toolCallId: event.toolCallId,
        output: createSorbetToolResultPayload({
          apiName: toolCall.apiName,
          args: toolCall.args,
          result: event.result,
        }),
      })]
    }
    case 'auto_retry_start':
      state.sawRetry = true
      return [providerChunk.runtimeWarning({
        message: `Sorbet is retrying the model request (attempt ${event.attempt}).`,
        additionalDetails: event.errorMessage,
      })]
    default:
      return []
  }
}

export function mapSorbetAssistantMessageEvent(
  event: Extract<RunLiveEvent, { type: 'message_update' }>['assistantMessageEvent'],
  state: SorbetBridgeState,
): UIMessageChunk[] {
  const out: UIMessageChunk[] = []

  switch (event.type) {
    case 'text_start':
      openTextBlock(state, out, event.contentIndex)
      break
    case 'text_delta':
      if (!state.textBlocks.has(event.contentIndex)) {
        openTextBlock(state, out, event.contentIndex)
      }
      if (event.delta) {
        out.push(providerChunk.textDelta(state.textBlocks.get(event.contentIndex)!, event.delta))
      }
      break
    case 'text_end':
      closeTextBlock(state, out, event.contentIndex)
      break
    case 'thinking_start':
      openReasoningBlock(state, out, event.contentIndex)
      break
    case 'thinking_delta':
      if (!state.reasoningBlocks.has(event.contentIndex)) {
        openReasoningBlock(state, out, event.contentIndex)
      }
      if (event.delta) {
        out.push(providerChunk.reasoningDelta(state.reasoningBlocks.get(event.contentIndex)!, event.delta))
      }
      break
    case 'thinking_end':
      closeReasoningBlock(state, out, event.contentIndex)
      break
    case 'toolcall_start':
      closeTextAndReasoningBlocks(state, out)
      break
    case 'error':
      if (state.textBlocks.size === 0) {
        openTextBlock(state, out, 0)
      }
      for (const textId of state.textBlocks.values()) {
        out.push(providerChunk.textDelta(textId, '\n\n[Error occurred]'))
      }
      break
  }

  return out
}

export function closeSorbetBridgeState(state: SorbetBridgeState): UIMessageChunk[] {
  const out: UIMessageChunk[] = []
  closeTextAndReasoningBlocks(state, out)
  return out
}

function closeTextAndReasoningBlocks(state: SorbetBridgeState, out: UIMessageChunk[]): void {
  for (const contentIndex of [...state.textBlocks.keys()]) {
    closeTextBlock(state, out, contentIndex)
  }
  for (const contentIndex of [...state.reasoningBlocks.keys()]) {
    closeReasoningBlock(state, out, contentIndex)
  }
}

function closeTextBlock(state: SorbetBridgeState, out: UIMessageChunk[], contentIndex: number): void {
  const id = state.textBlocks.get(contentIndex)
  if (id) {
    out.push(providerChunk.textEnd(id))
    state.textBlocks.delete(contentIndex)
  }
}

function closeReasoningBlock(state: SorbetBridgeState, out: UIMessageChunk[], contentIndex: number): void {
  const id = state.reasoningBlocks.get(contentIndex)
  if (id) {
    out.push(providerChunk.reasoningEnd(id))
    state.reasoningBlocks.delete(contentIndex)
  }
}

function openTextBlock(state: SorbetBridgeState, out: UIMessageChunk[], contentIndex: number): void {
  closeReasoningBlock(state, out, contentIndex)
  if (state.textBlocks.has(contentIndex)) {
    return
  }
  const id = randomUUID()
  state.textBlocks.set(contentIndex, id)
  out.push(providerChunk.textStart(id))
  state.assistantStarted = true
}

function openReasoningBlock(state: SorbetBridgeState, out: UIMessageChunk[], contentIndex: number): void {
  closeTextBlock(state, out, contentIndex)
  if (state.reasoningBlocks.has(contentIndex)) {
    return
  }
  const id = randomUUID()
  state.reasoningBlocks.set(contentIndex, id)
  out.push(providerChunk.reasoningStart(id))
}

function readToolErrorText(result: unknown): string {
  if (typeof result === 'object' && result !== null && 'content' in result) {
    const content = (result as { content?: unknown }).content
    if (Array.isArray(content)) {
      const text = content
        .map(item => typeof item === 'object' && item !== null && 'text' in item ? String((item as { text?: unknown }).text ?? '') : '')
        .filter(Boolean)
        .join('\n')
      if (text) {
        return text
      }
    }
  }
  return 'Sorbet tool execution failed'
}
