import { describe, expect, it, vi } from 'vitest'
import { z } from 'zod'

import type {
  ProviderContext,
  RuntimeProviderTargetProfile,
  RuntimeSession,
} from '../../chat-runtime/runtime-provider-types'
import { SorbetProvider } from './provider'
import { projectSorbetRunTranscriptChunks, readSorbetRunUsage } from './run-recovery'

vi.mock('../../model-registry/model-info-registry', () => {
  const ModelsDevModelSchema = z.object({ id: z.string() }).passthrough()
  return {
    ModelsDevModelSchema,
    lookupModelRaw: vi.fn(async () => null),
    lookupModelRawExact: vi.fn(async () => null),
  }
})

vi.mock('../../model-registry/service', () => ({
  getMapping: vi.fn(() => null),
}))

function createProfile(): RuntimeProviderTargetProfile {
  return {
    id: 'profile-sorbet',
    name: 'Sorbet',
    providerKind: 'openai-compatible',
    enabled: true,
    configJson: JSON.stringify({
      baseUrl: 'http://sorbet-model.local/v1',
      model: 'gpt-test',
    }),
    credentialRef: null,
    customModels: '[]',
    iconSlug: null,
    providerTargetKind: 'manual',
    providerTargetId: 'profile-sorbet',
  }
}

function createRuntimeSession(chatSessionId = 'chat-session-recovery'): RuntimeSession {
  return {
    id: chatSessionId,
    chatSessionId,
    providerTargetId: 'profile-sorbet',
    runtimeKind: 'sorbet',
    providerSessionId: chatSessionId,
    providerStateSnapshot: null,
  }
}

function journalFact(runId: string, kind: string, payload: Record<string, unknown> = {}) {
  return {
    factId: `fact-${kind}-${runId}-${Math.random()}`,
    sessionId: 'chat-session-recovery',
    runId,
    kind,
    payload,
    sequence: 1,
    cursor: 'cursor',
    committedAt: 1,
  }
}

describe('readSorbetRunUsage', () => {
  it('sums usage from committed model responses exactly once', () => {
    const facts = [
      {
        ...journalFact('run-1', 'model.response.committed'),
        payload: {
          message: {
            usage: { input: 10, output: 5, cacheRead: 2, cacheWrite: 1, totalTokens: 15 },
          },
        },
      },
      {
        ...journalFact('run-1', 'model.response.committed'),
        payload: {
          message: {
            usage: { input: 4, output: 3, cacheRead: 0, cacheWrite: 0, totalTokens: 7, reasoning: 2 },
          },
        },
      },
      journalFact('run-1', 'run.completed'),
    ] as never

    expect(readSorbetRunUsage(facts)).toEqual([
      {
        promptTokens: 10,
        completionTokens: 5,
        totalTokens: 15,
        cachedInputTokens: 2,
        cacheWriteInputTokens: 1,
      },
      {
        promptTokens: 4,
        completionTokens: 3,
        totalTokens: 7,
        reasoningOutputTokens: 2,
      },
    ])
  })
})

describe('projectSorbetRunTranscriptChunks', () => {
  it('rebuilds text and tool calls for the target run only', () => {
    const entries = [
      {
        runId: 'run-other',
        messageId: 'm-other',
        sourceFactId: 'f1',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'other run content' }],
        },
      },
      {
        runId: 'run-target',
        messageId: 'm-1',
        sourceFactId: 'f2',
        message: {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: 'plan first' },
            { type: 'text', text: 'answer part' },
            { type: 'toolCall', id: 'call-1', name: 'bash', arguments: { command: 'ls' } },
          ],
        },
      },
      {
        runId: 'run-target',
        messageId: 'm-2',
        sourceFactId: 'f3',
        message: {
          role: 'toolResult',
          toolCallId: 'call-1',
          toolName: 'bash',
          content: [{ type: 'text', text: 'file-a' }],
          isError: false,
          timestamp: 1,
        },
      },
    ] as never

    const chunks = projectSorbetRunTranscriptChunks(entries, 'run-target')
    const types = chunks.map(chunk => chunk.type)
    expect(types).toEqual([
      'reasoning-start',
      'reasoning-delta',
      'reasoning-end',
      'text-start',
      'text-delta',
      'text-end',
      'tool-input-start',
      'tool-input-available',
      'tool-output-available',
    ])
    expect(chunks.some(chunk => 'delta' in chunk && chunk.delta === 'other run content')).toBe(false)
  })
})

describe('sorbet provider scan/resume', () => {
  it('scans open runs and exposes them through their Cradle idempotency keys', async () => {
    const facts = [
      {
        ...journalFact('sorbet-run-1', 'run.accepted'),
        payload: { idempotencyKey: 'cradle-run-1', cause: 'user-message' },
      },
      journalFact('sorbet-run-2', 'run.accepted', { cause: 'user-message' }),
      journalFact('sorbet-run-3', 'run.accepted', { idempotencyKey: 'cradle-run-3', cause: 'user-message' }),
      journalFact('sorbet-run-3', 'run.completed'),
    ]
    const fakeSession = {
      async readFacts() {
        return { facts, hasMore: false }
      },
      async snapshot() {
        return { status: 'executing' }
      },
      setThinkingLevel() {},
      async close() {},
    }
    const provider = new SorbetProvider({ readSecret: () => 'key' } satisfies ProviderContext, async input => ({
      fingerprint: input.fingerprint,
      session: fakeSession as never,
      close: async () => {},
    }))

    const scans = await provider.scanInterruptedRuns({
      runtimeSession: createRuntimeSession(),
      profile: createProfile(),
    })

    expect(scans).toEqual([
      { runId: 'cradle-run-1', state: 'interrupted', resumedAttempts: 0 },
    ])
  })

  it('reports parked status from the run snapshot', async () => {
    const facts = [
      {
        ...journalFact('sorbet-run-1', 'run.accepted'),
        payload: { idempotencyKey: 'cradle-run-1', cause: 'user-message' },
      },
      journalFact('sorbet-run-1', 'run.resumed', { attempt: 3 }),
    ]
    const fakeSession = {
      async readFacts() {
        return { facts, hasMore: false }
      },
      async snapshot() {
        return { status: 'parked' }
      },
      setThinkingLevel() {},
      async close() {},
    }
    const provider = new SorbetProvider({ readSecret: () => 'key' } satisfies ProviderContext, async input => ({
      fingerprint: input.fingerprint,
      session: fakeSession as never,
      close: async () => {},
    }))

    const scans = await provider.scanInterruptedRuns({
      runtimeSession: createRuntimeSession(),
      profile: createProfile(),
    })

    expect(scans).toEqual([
      { runId: 'cradle-run-1', state: 'parked', resumedAttempts: 3 },
    ])
  })

  it('resumes an interrupted run and returns the journal-authoritative transcript', async () => {
    const accepted = {
      ...journalFact('sorbet-run-1', 'run.accepted'),
      payload: { idempotencyKey: 'cradle-run-1', cause: 'user-message' },
    }
    const response = {
      ...journalFact('sorbet-run-1', 'model.response.committed'),
      payload: {
        message: {
          usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15 },
        },
      },
    }
    const entries = [
      {
        runId: 'sorbet-run-1',
        messageId: 'm-1',
        sourceFactId: 'f2',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'authoritative full answer' }],
        },
      },
    ]
    const fakeSession = {
      async readFacts() {
        return { facts: [accepted, response], hasMore: false }
      },
      async snapshot() {
        return { status: 'executing' }
      },
      async resumeInterruptedRun() {
        return {
          async* liveEvents() {},
          async result() {
            return { kind: 'completed' }
          },
          async abort() {},
          async steer() {
            return { kind: 'run.input.accepted' }
          },
        }
      },
      async conversationEntries() {
        return entries
      },
      setThinkingLevel() {},
      async close() {},
    }
    const provider = new SorbetProvider({ readSecret: () => 'key' } satisfies ProviderContext, async input => ({
      fingerprint: input.fingerprint,
      session: fakeSession as never,
      close: async () => {},
    }))

    const iterator = provider.resumeInterruptedRun({
      runId: 'cradle-run-1',
      runtimeSession: createRuntimeSession(),
      profile: createProfile(),
    })[Symbol.asyncIterator]()
    let result: ResumeInterruptedRunResultProbe | null = null
    while (true) {
      const next = await iterator.next()
      if (next.done) {
        result = next.value
        break
      }
    }

    expect(result?.outcome).toBe('completed')
    expect(result?.transcriptParts).toEqual([
      expect.objectContaining({ type: 'text', text: 'authoritative full answer' }),
    ])
    expect(result?.usage).toEqual({
      promptTokens: 10,
      completionTokens: 5,
      totalTokens: 15,
    })
    expect(result?.provenance).toMatchObject({
      runtimeKind: 'sorbet',
      resumedAttempts: 1,
    })
  })

  it('fails honestly when no journal run matches the Cradle run id', async () => {
    const fakeSession = {
      async readFacts() {
        return { facts: [], hasMore: false }
      },
      async snapshot() {
        return { status: 'executing' }
      },
      setThinkingLevel() {},
      async close() {},
    }
    const provider = new SorbetProvider({ readSecret: () => 'key' } satisfies ProviderContext, async input => ({
      fingerprint: input.fingerprint,
      session: fakeSession as never,
      close: async () => {},
    }))

    const iterator = provider.resumeInterruptedRun({
      runId: 'cradle-run-missing',
      runtimeSession: createRuntimeSession(),
      profile: createProfile(),
    })[Symbol.asyncIterator]()
    const terminal = await iterator.next()

    expect(terminal.done).toBe(true)
    const value = terminal.value as { outcome: string, errorText?: string | null } | undefined
    expect(value?.outcome).toBe('failed')
    expect(value?.errorText).toContain('No interrupted Sorbet run')
  })
})

type ResumeInterruptedRunResultProbe = {
  outcome: string
  errorText?: string | null
  transcriptParts: unknown[]
  usage?: unknown
  provenance: { runtimeKind: string, resumedAttempts: number }
}
