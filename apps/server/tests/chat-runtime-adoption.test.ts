import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { backendRuns, messages, providerTargets, sessions } from '@cradle/db'
import { eq } from 'drizzle-orm'
import { afterEach, describe, expect, it } from 'vitest'

import { db, shutdownInfra } from '../src/infra'
import { registerRuntime } from '../src/modules/chat-runtime/chat-runtime-provider-registry'
import { adoptInterruptedProviderRuns } from '../src/modules/chat-runtime/es/adoption'
import {
  hydrateMessage,
  putMessagePayload,
  readMessagePayload,
  toMessageProjectionValues,
} from '../src/modules/chat-runtime/message-payload-store'
import type {
  ChatRuntime,
  ResumeInterruptedRunResult,
  RuntimeInterruptedRun,
} from '../src/modules/chat-runtime/runtime-provider-types'

const INTERRUPTED_RUN_ERROR_TEXT
  = 'Response interrupted because the Cradle server process exited while the run was streaming.'

function restoreEnv(name: string, previousValue: string | undefined): void {
  if (previousValue === undefined) {
    delete process.env[name]
  }
  else {
    process.env[name] = previousValue
  }
}

async function withTempDataDir<T>(callback: () => Promise<T> | T): Promise<T> {
  const dataDir = mkdtempSync(join(tmpdir(), 'cradle-adoption-data-'))
  const previousDataDir = process.env.CRADLE_DATA_DIR
  process.env.CRADLE_DATA_DIR = dataDir
  try {
    return await callback()
  }
  finally {
    shutdownInfra()
    rmSync(dataDir, { recursive: true, force: true })
    restoreEnv('CRADLE_DATA_DIR', previousDataDir)
  }
}

const RUNTIME_KIND = 'test-adoptable-runtime'

function seedSession(sessionId: string): void {
  db()
    .insert(providerTargets)
    .values({
      id: 'target-adoption',
      kind: 'manual',
      providerKind: 'openai-compatible',
      displayName: 'Adoption Target',
      enabled: true,
      connectionConfigJson: JSON.stringify({ baseUrl: 'http://localhost:9/v1', model: 'test-model' }),
      credentialRef: null,
      enabledModelsJson: '[]',
      customModelsJson: '[]',
      createdAt: 1700000000,
      updatedAt: 1700000000,
    })
    .run()
  db()
    .insert(sessions)
    .values({
      id: sessionId,
      title: 'Adoption Session',
      titleSource: 'initial',
      runtimeKind: RUNTIME_KIND,
      providerTargetId: 'target-adoption',
      createdAt: 1700000000,
      updatedAt: 1700000000,
    })
    .run()
}

function seedAssistantMessage(input: {
  id: string
  sessionId: string
  status: 'streaming' | 'complete' | 'aborted' | 'failed'
  content?: string
}): void {
  const content = input.content ?? 'partial response'
  const message = {
    id: input.id,
    sessionId: input.sessionId,
    parentMessageId: null,
    parentToolCallId: null,
    taskId: null,
    depth: 0,
    role: 'assistant' as const,
    status: input.status,
    content,
    messageJson: JSON.stringify({
      id: input.id,
      role: 'assistant',
      parts: [{ type: 'text', text: content }],
    }),
    errorText: null,
    createdAt: 1700000000,
    updatedAt: 1700000000,
  }
  putMessagePayload(db(), message)
  db()
    .insert(messages)
    .values(toMessageProjectionValues(message))
    .run()
}

function seedStreamingRun(input: {
  id: string
  sessionId: string
  messageId: string | null
}): void {
  db()
    .insert(backendRuns)
    .values({
      id: input.id,
      bindingId: null,
      chatSessionId: input.sessionId,
      messageId: input.messageId,
      origin: 'user',
      status: 'streaming',
      stopReason: null,
      errorText: null,
      startedAt: 1700000000,
      finishedAt: null,
    })
    .run()
}

function readHydratedMessage(messageId: string) {
  const message = db().select().from(messages).where(eq(messages.id, messageId)).get()
  if (!message) {
    return undefined
  }
  const payload = readMessagePayload(db(), message.payloadId)
  return payload ? hydrateMessage(message, payload) : undefined
}

function createAdoptableRuntime(input: {
  scan: RuntimeInterruptedRun[]
  resume: (runId: string) => AsyncGenerator<
    import('ai').UIMessageChunk,
    ResumeInterruptedRunResult,
    void
  >
}): ChatRuntime {
  return {
    runtimeKind: RUNTIME_KIND,
    recovery: 'adoptable',
    metadata: {
      label: 'Test Adoptable Runtime',
      providerKinds: [],
      providerBinding: 'none',
      capabilities: {
        steer: 'unsupported',
        supportsShellExecution: false,
        supportsLastTurnRollback: false,
        supportsRuntimeSettings: false,
        supportsUiSlotStates: false,
        supportsDynamicCapabilities: false,
        supportsTitleGeneration: false,
        sessionModelSwitch: 'in-session',
      },
    },
    capabilities: {
      steer: 'unsupported',
      supportsShellExecution: false,
      supportsLastTurnRollback: false,
      supportsRuntimeSettings: false,
      supportsUiSlotStates: false,
      supportsDynamicCapabilities: false,
      supportsTitleGeneration: false,
      sessionModelSwitch: 'in-session',
    },
    startChatSession: async startInput => ({
      id: startInput.chatSessionId,
      chatSessionId: startInput.chatSessionId,
      providerTargetId: null,
      runtimeKind: RUNTIME_KIND,
      providerSessionId: null,
      providerStateSnapshot: null,
    }),
    resumeChatSession: async resumeInput => resumeInput.runtimeSession,
    async* streamTurn() {},
    cancelTurn: async () => undefined,
    scanInterruptedRuns: async () => input.scan,
    resumeInterruptedRun: resumeInput => input.resume(resumeInput.runId),
  } as ChatRuntime
}

function completedResumeResult(parts: ResumeInterruptedRunResult['transcriptParts']): ResumeInterruptedRunResult {
  return {
    outcome: 'completed',
    transcriptParts: parts,
    usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
    provenance: {
      runtimeKind: RUNTIME_KIND,
      resumedAttempts: 1,
      recoveredAt: 1700001000,
    },
  }
}

describe('provider run adoption', () => {
  afterEach(() => {
    shutdownInfra()
  })

  it('adopts a resumable run, replaces the partial transcript, and records recovery provenance', async () => {
    await withTempDataDir(async () => {
      seedSession('session-adopt')
      seedAssistantMessage({ id: 'message-adopt', sessionId: 'session-adopt', status: 'streaming', content: 'partial before crash' })
      seedStreamingRun({ id: 'run-adopt', sessionId: 'session-adopt', messageId: 'message-adopt' })

      async function* resume(): AsyncGenerator<import('ai').UIMessageChunk, ResumeInterruptedRunResult, void> {
        yield { type: 'text-start', id: 't1' }
        yield { type: 'text-delta', id: 't1', delta: 'continued after restart' }
        yield { type: 'text-end', id: 't1' }
        return completedResumeResult([
          { type: 'text', text: 'full journal answer' },
        ])
      }
      registerRuntime(createAdoptableRuntime({
        scan: [{ runId: 'run-adopt', state: 'interrupted', resumedAttempts: 0 }],
        resume: () => resume(),
      }))

      const result = await adoptInterruptedProviderRuns()
      expect(result.adoptedRuns).toBe(1)

      const run = db().select().from(backendRuns).where(eq(backendRuns.id, 'run-adopt')).get()
      expect(run?.status).toBe('complete')
      expect(run?.stopReason).toBe('response.completed')

      const hydrated = readHydratedMessage('message-adopt')
      expect(hydrated?.status).toBe('complete')
      const parsed = JSON.parse(hydrated?.messageJson ?? '{}') as {
        parts: { type: string, text?: string }[]
        metadata?: { cradle?: { recovery?: { runtimeKind: string, resumedAttempts: number } } }
      }
      expect(parsed.parts).toEqual([{ type: 'text', text: 'full journal answer' }])
      expect(parsed.metadata?.cradle?.recovery).toMatchObject({
        runtimeKind: RUNTIME_KIND,
        resumedAttempts: 1,
      })
    })
  })

  it('finalizes parked runs as interrupted instead of force-resuming them', async () => {
    await withTempDataDir(async () => {
      seedSession('session-parked')
      seedAssistantMessage({ id: 'message-parked', sessionId: 'session-parked', status: 'streaming' })
      seedStreamingRun({ id: 'run-parked', sessionId: 'session-parked', messageId: 'message-parked' })

      let resumed = false
      async function* resume(): AsyncGenerator<import('ai').UIMessageChunk, ResumeInterruptedRunResult, void> {
        resumed = true
        return completedResumeResult([])
      }
      registerRuntime(createAdoptableRuntime({
        scan: [{ runId: 'run-parked', state: 'parked', resumedAttempts: 3 }],
        resume: () => resume(),
      }))

      await adoptInterruptedProviderRuns()
      expect(resumed).toBe(false)

      const run = db().select().from(backendRuns).where(eq(backendRuns.id, 'run-parked')).get()
      expect(run?.status).toBe('failed')
      expect(run?.errorText).toBe(INTERRUPTED_RUN_ERROR_TEXT)
    })
  })

  it('finalizes the run when resume throws and never retries it afterwards', async () => {
    await withTempDataDir(async () => {
      seedSession('session-crash')
      seedAssistantMessage({ id: 'message-crash', sessionId: 'session-crash', status: 'streaming' })
      seedStreamingRun({ id: 'run-crash', sessionId: 'session-crash', messageId: 'message-crash' })

      let attempts = 0
      async function* resume(): AsyncGenerator<import('ai').UIMessageChunk, ResumeInterruptedRunResult, void> {
        attempts += 1
        throw new Error('journal corrupted mid-resume')
      }
      registerRuntime(createAdoptableRuntime({
        scan: [{ runId: 'run-crash', state: 'interrupted', resumedAttempts: 0 }],
        resume: () => resume(),
      }))

      await adoptInterruptedProviderRuns()
      await adoptInterruptedProviderRuns()
      // The first boot gets exactly one attempt; a deterministic resume crash
      // finalizes the run, so later boots never see it as streaming again.
      expect(attempts).toBe(1)

      const run = db().select().from(backendRuns).where(eq(backendRuns.id, 'run-crash')).get()
      expect(run?.status).toBe('failed')
      expect(run?.errorText).toBe(INTERRUPTED_RUN_ERROR_TEXT)
    })
  })

  it('leaves runs untouched when the provider journal does not know them', async () => {
    await withTempDataDir(async () => {
      seedSession('session-unknown')
      seedAssistantMessage({ id: 'message-unknown', sessionId: 'session-unknown', status: 'streaming' })
      seedStreamingRun({ id: 'run-unknown', sessionId: 'session-unknown', messageId: 'message-unknown' })

      registerRuntime(createAdoptableRuntime({
        scan: [],
        async* resume() {
          return completedResumeResult([])
        },
      }))

      const result = await adoptInterruptedProviderRuns()
      expect(result.adoptedRuns).toBe(0)

      const run = db().select().from(backendRuns).where(eq(backendRuns.id, 'run-unknown')).get()
      expect(run?.status).toBe('streaming')
    })
  })

  it('records cancelled outcomes as aborted rather than failed', async () => {
    await withTempDataDir(async () => {
      seedSession('session-cancelled')
      seedAssistantMessage({ id: 'message-cancelled', sessionId: 'session-cancelled', status: 'streaming' })
      seedStreamingRun({ id: 'run-cancelled', sessionId: 'session-cancelled', messageId: 'message-cancelled' })

      async function* resume(): AsyncGenerator<import('ai').UIMessageChunk, ResumeInterruptedRunResult, void> {
        return {
          ...completedResumeResult([{ type: 'text', text: 'partial work' }]),
          outcome: 'cancelled',
          errorText: 'user asked to stop',
        }
      }
      registerRuntime(createAdoptableRuntime({
        scan: [{ runId: 'run-cancelled', state: 'interrupted', resumedAttempts: 0 }],
        resume: () => resume(),
      }))

      await adoptInterruptedProviderRuns()
      const run = db().select().from(backendRuns).where(eq(backendRuns.id, 'run-cancelled')).get()
      expect(run?.status).toBe('aborted')
      const hydrated = readHydratedMessage('message-cancelled')
      expect(hydrated?.status).toBe('aborted')
    })
  })
})
