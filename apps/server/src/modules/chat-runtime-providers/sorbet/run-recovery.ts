import type { SorbetSession } from '@sorbetai/durable/pi'
import type { ConversationEntry, JournalFact } from '@sorbetai/runtime'
import { readPagesToEnd } from '@sorbetai/runtime'
import type { UIMessage } from 'ai'

import type { TokenUsage } from '../../chat-runtime/runtime-provider-types'
import { providerChunk } from '../kit/chunk-mapper'
import { createSorbetToolInputPayload, createSorbetToolResultPayload } from './tools/mapper'

export interface SorbetInterruptedRunScan {
  /** The Cradle run id recovered from the journal's idempotency key. */
  runId: string
  /** Sorbet's internal run id, needed for snapshot/resume calls. */
  sorbetRunId: string
  resumedAttempts: number
}

const RUN_TERMINAL_KINDS = new Set(['run.completed', 'run.failed', 'run.cancelled'])

interface AcceptedRunFacts {
  idempotencyKey?: string
  resumedAttempts: number
  terminal: boolean
}

/**
 * Scan the durable journal for runs that never reached a terminal fact. Reads
 * only — no model execution, no admission. A run is adoptable through its
 * Cradle idempotency key; runs admitted without one cannot be correlated back
 * to a Cradle run and are skipped.
 */
export async function scanSorbetInterruptedRuns(session: SorbetSession): Promise<SorbetInterruptedRunScan[]> {
  const runs = new Map<string, AcceptedRunFacts>()
  for await (const page of readPagesToEnd(options => session.readFacts(options))) {
    for (const fact of page.facts) {
      if (!('runId' in fact) || typeof fact.runId !== 'string') {
        continue
      }
      const entry = runs.get(fact.runId) ?? { resumedAttempts: 0, terminal: false }
      if (fact.kind === 'run.accepted') {
        const key = (fact.payload as { idempotencyKey?: string }).idempotencyKey
        if (key) {
          entry.idempotencyKey = key
        }
      }
      else if (fact.kind === 'run.resumed') {
        entry.resumedAttempts = Math.max(entry.resumedAttempts, (fact.payload as { attempt?: number }).attempt ?? 0)
      }
      else if (RUN_TERMINAL_KINDS.has(fact.kind)) {
        entry.terminal = true
      }
      runs.set(fact.runId, entry)
    }
  }

  const interrupted: SorbetInterruptedRunScan[] = []
  for (const [sorbetRunId, entry] of runs) {
    if (entry.terminal || !entry.idempotencyKey) {
      continue
    }
    interrupted.push({
      runId: entry.idempotencyKey,
      sorbetRunId,
      resumedAttempts: entry.resumedAttempts,
    })
  }
  return interrupted
}

/**
 * Sum usage for one run from its committed model responses. Replayed facts
 * are the same durable facts, so this is exactly-once across the crash: the
 * original process never recorded any of them.
 */
export function readSorbetRunUsage(facts: readonly JournalFact[]): TokenUsage[] {
  const steps: TokenUsage[] = []
  for (const fact of facts) {
    if (fact.kind !== 'model.response.committed') {
      continue
    }
    const usage = (fact.payload as { message?: { usage?: {
      input: number
      output: number
      cacheRead: number
      cacheWrite: number
      totalTokens: number
      reasoning?: number
    } } }).message?.usage
    if (!usage) {
      continue
    }
    steps.push({
      promptTokens: usage.input,
      completionTokens: usage.output,
      totalTokens: usage.totalTokens,
      ...(usage.cacheRead > 0 ? { cachedInputTokens: usage.cacheRead } : {}),
      ...(usage.cacheWrite > 0 ? { cacheWriteInputTokens: usage.cacheWrite } : {}),
      ...(usage.reasoning ? { reasoningOutputTokens: usage.reasoning } : {}),
    })
  }
  return steps
}

export async function readSorbetRunFacts(session: SorbetSession, runId: string): Promise<JournalFact[]> {
  const facts: JournalFact[] = []
  for await (const page of readPagesToEnd(options => session.readFacts(options))) {
    for (const fact of page.facts) {
      if ('runId' in fact && fact.runId === runId) {
        facts.push(fact)
      }
    }
  }
  return facts
}

/**
 * Rebuild the run's assistant output as Cradle UIMessage parts by replaying
 * the journal-authoritative conversation through the same chunk vocabulary the
 * live stream uses. Replacement semantics: callers must overwrite, not merge,
 * any pre-crash partial projection.
 */
export function projectSorbetRunTranscriptChunks(
  entries: readonly ConversationEntry[],
  runId: string,
): import('ai').UIMessageChunk[] {
  const chunks: import('ai').UIMessageChunk[] = []
  const toolArgsByCallId = new Map<string, unknown>()
  const toolNameByCallId = new Map<string, string>()
  let textBlockOpen = false
  let reasoningBlockOpen = false
  const closeText = () => {
    if (textBlockOpen) {
      chunks.push(providerChunk.textEnd(`recovery-text-${chunks.length}`))
      textBlockOpen = false
    }
  }
  const closeReasoning = () => {
    if (reasoningBlockOpen) {
      chunks.push(providerChunk.reasoningEnd(`recovery-reasoning-${chunks.length}`))
      reasoningBlockOpen = false
    }
  }

  for (const entry of entries) {
    if (entry.runId !== runId) {
      continue
    }
    const message = entry.message
    if (message.role === 'assistant') {
      for (const part of message.content) {
        if (part.type === 'text') {
          closeReasoning()
          const id = `recovery-text-${chunks.length}`
          chunks.push(providerChunk.textStart(id))
          chunks.push(providerChunk.textDelta(id, part.text))
          chunks.push(providerChunk.textEnd(id))
        }
        else if (part.type === 'thinking') {
          closeText()
          const id = `recovery-reasoning-${chunks.length}`
          chunks.push(providerChunk.reasoningStart(id))
          chunks.push(providerChunk.reasoningDelta(id, part.thinking))
          chunks.push(providerChunk.reasoningEnd(id))
        }
        else if (part.type === 'toolCall') {
          closeText()
          closeReasoning()
          toolArgsByCallId.set(part.id, part.arguments)
          toolNameByCallId.set(part.id, part.name)
          chunks.push(providerChunk.toolInputStart(part.id, part.name))
          chunks.push(providerChunk.toolInputAvailable({
            toolCallId: part.id,
            toolName: part.name,
            input: createSorbetToolInputPayload(part.name, part.arguments),
          }))
        }
      }
    }
    else if (message.role === 'toolResult') {
      const toolName = toolNameByCallId.get(message.toolCallId) ?? message.toolName
      if (message.isError) {
        const errorText = message.content
          .map(item => item.type === 'text' ? item.text : '')
          .filter(Boolean)
          .join('\n') || 'Sorbet tool execution failed'
        chunks.push(providerChunk.toolOutputError(message.toolCallId, errorText))
      }
      else {
        chunks.push(providerChunk.toolOutputAvailable({
          toolCallId: message.toolCallId,
          output: createSorbetToolResultPayload({
            apiName: toolName,
            args: toolArgsByCallId.get(message.toolCallId),
            result: {
              content: message.content.map(item => item.type === 'text' ? { type: 'text', text: item.text } : item),
              details: message.details,
            },
          }),
        }))
      }
    }
  }
  closeText()
  closeReasoning()
  return chunks
}

export type { UIMessage }
