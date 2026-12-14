import type { UIMessage, UIMessageChunk } from 'ai'
import { describe, expect, it, vi } from 'vitest'
import { z } from 'zod'

import { assertChatRuntime } from '../../chat-runtime/chat-runtime-provider-registry'
import type {
  ProviderContext,
  RuntimeProviderTargetProfile,
  RuntimeSession,
  RuntimeTurnResult,
} from '../../chat-runtime/runtime-provider-types'
import type { ModelsDevModel } from '../../model-registry/model-info-registry'
import { SorbetProvider } from './provider'

const modelRegistryMocks = vi.hoisted(() => ({
  lookupModelRaw: vi.fn(async (_modelId: string): Promise<ModelsDevModel | null> => null),
}))

vi.mock('../../model-registry/model-info-registry', () => {
  const ModelsDevModelSchema = z.object({ id: z.string() }).passthrough()
  return {
    ModelsDevModelSchema,
    lookupModelRaw: modelRegistryMocks.lookupModelRaw,
    lookupModelRawExact: vi.fn(async () => null),
  }
})

vi.mock('../../model-registry/service', () => ({
  getMapping: vi.fn(() => null),
}))

interface FakeRunInput {
  prompt: string
  idempotencyKey?: string
}

interface FakeSessionFactoryInput {
  chatSessionId: string
  systemPrompt: string
  thinkingLevel?: string
  tools: readonly { name: string }[]
  fingerprint: string
}

function createFakeSorbetSession(input: {
  events?: unknown[]
  outcome?: unknown
  onStart?: (input: FakeRunInput) => void
  steerReceipt?: unknown
  holdEvents?: boolean
}) {
  const thinkingLevels: unknown[] = []
  const steeredPrompts: string[] = []
  const events = input.events ?? []
  const outcome = input.outcome ?? { kind: 'completed' }
  const steerReceipt = input.steerReceipt ?? { kind: 'run.input.accepted' }
  let releaseEvents: (() => void) | null = null
  const eventsHeld = input.holdEvents
    ? new Promise<void>((resolve) => { releaseEvents = resolve })
    : null
  return {
    thinkingLevels,
    steeredPrompts,
    releaseEvents: () => releaseEvents?.(),
    session: {
      async start(startInput: FakeRunInput) {
        input.onStart?.(startInput)
        return {
          async* liveEvents() {
            await eventsHeld
            for (const event of events) {
              yield event
            }
          },
          async result() {
            return outcome
          },
          async abort() {},
          async steer(prompt: string) {
            steeredPrompts.push(prompt)
            return steerReceipt
          },
        }
      },
      setThinkingLevel(level: unknown) {
        thinkingLevels.push(level)
      },
      async close() {},
    },
  }
}

function createProviderContext(): ProviderContext {
  return {
    readSecret: () => 'test-key',
  }
}

function createProfile(config: Record<string, unknown> = {}): RuntimeProviderTargetProfile {
  return {
    id: 'profile-sorbet',
    name: 'Sorbet',
    providerKind: 'openai-compatible',
    enabled: true,
    configJson: JSON.stringify({
      baseUrl: 'http://sorbet-model.local/v1',
      model: 'gpt-test',
      ...config,
    }),
    credentialRef: null,
    customModels: '[]',
    iconSlug: null,
    providerTargetKind: 'manual',
    providerTargetId: 'profile-sorbet',
  }
}

function createRuntimeSession(chatSessionId = 'chat-session-sorbet'): RuntimeSession {
  return {
    id: chatSessionId,
    chatSessionId,
    providerTargetId: 'profile-sorbet',
    runtimeKind: 'sorbet',
    providerSessionId: chatSessionId,
    providerStateSnapshot: null,
  }
}

function createUserMessage(text = 'Create an issue'): UIMessage {
  return {
    id: 'message-sorbet',
    role: 'user',
    parts: [{ type: 'text', text }],
  }
}

async function collectChunks(provider: SorbetProvider, overrides: Record<string, unknown> = {}) {
  const chunks: UIMessageChunk[] = []
  for await (const chunk of provider.streamTurn({
    runId: 'run-sorbet',
    runtimeSession: createRuntimeSession(),
    profile: createProfile(),
    message: createUserMessage(),
    workspaceId: 'workspace-cradle',
    workspacePath: process.cwd(),
    systemPrompt: 'Test system prompt',
    ...overrides,
  })) {
    chunks.push(chunk)
  }
  return chunks
}

async function collectChunksWithTurnResult(
  provider: SorbetProvider,
  overrides: Record<string, unknown> = {},
): Promise<{ chunks: UIMessageChunk[], turnResult: RuntimeTurnResult | null }> {
  let turnResult: RuntimeTurnResult | null = null
  const chunks = await collectChunks(provider, {
    reportTurnResult: (result: RuntimeTurnResult) => {
      turnResult = {
        ...turnResult,
        ...result,
      }
    },
    ...overrides,
  })
  return { chunks, turnResult }
}

describe('sorbetProvider', () => {
  it('satisfies the runtime catalog registration contract', () => {
    const provider = new SorbetProvider(createProviderContext(), async () => {
      throw new Error('not used')
    })

    // Registering this runtime is what materializes the catalog; a capability that
    // claims a hook the adapter never implemented fails here and takes the whole
    // runtime list down with it.
    expect(() => assertChatRuntime(provider)).not.toThrow()
  })

  it('creates builtin shell tools with Cradle chat and workspace environment injection', async () => {
    const opened: FakeSessionFactoryInput[] = []
    const fake = createFakeSorbetSession({})
    const provider = new SorbetProvider(createProviderContext(), async (input) => {
      opened.push(input)
      return {
        fingerprint: input.fingerprint,
        session: fake.session as never,
        close: async () => {},
      }
    })

    await collectChunks(provider)

    expect(opened).toHaveLength(1)
    expect(opened[0]?.tools.map(tool => tool.name)).toEqual(['read', 'write', 'edit', 'bash'])

    const bashTool = opened[0]?.tools.find(tool => tool.name === 'bash') as {
      execute: (toolCallId: string, parameters: { command: string }) => Promise<{
        content: { type: string, text?: string }[]
      }>
    } | undefined
    expect(bashTool).toBeDefined()
    const result = await bashTool!.execute('tool-call-env', {
      command: 'printf "%s/%s" "$CRADLE_CHAT_SESSION_ID" "$CRADLE_WORKSPACE_ID"',
    })
    expect(result.content[0]?.text).toContain('chat-session-sorbet/workspace-cradle')

    const background = await bashTool!.execute('tool-call-bg', {
      command: 'printf bg-ok',
      runInBackground: true,
    } as { command: string })
    expect(background.content[0]?.text).not.toContain('unavailable')
    expect(background.content[0]?.text).toContain('taskId')

    await new Promise(resolve => setTimeout(resolve, 400))
    const listed = await bashTool!.execute('tool-call-list', {
      action: 'list',
    } as unknown as { command: string })
    expect(listed.content[0]?.text).toContain('bg-ok')
  })

  it('projects live Sorbet events and usage through the provider boundary', async () => {
    const fake = createFakeSorbetSession({
      events: [
        {
          type: 'message_update',
          message: { role: 'assistant', content: [] },
          assistantMessageEvent: {
            type: 'text_delta',
            contentIndex: 0,
            delta: 'hello',
            partial: {},
          },
        },
        {
          type: 'model.usage',
          contextWindow: 128_000,
          usage: {
            input: 10,
            output: 5,
            cacheRead: 2,
            cacheWrite: 1,
            totalTokens: 15,
          },
        },
        {
          type: 'model.usage',
          contextWindow: 128_000,
          usage: {
            input: 4,
            output: 3,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 7,
          },
        },
      ],
    })
    const provider = new SorbetProvider(createProviderContext(), async input => ({
      fingerprint: input.fingerprint,
      session: fake.session as never,
      close: async () => {},
    }))

    const { chunks, turnResult } = await collectChunksWithTurnResult(provider)

    expect(chunks.map(chunk => chunk.type)).toEqual(['text-start', 'text-delta', 'text-end'])
    expect(provider.lastUsage).toEqual({
      promptTokens: 14,
      completionTokens: 8,
      totalTokens: 22,
      cachedInputTokens: 2,
      cacheWriteInputTokens: 1,
    })
    expect(turnResult).toEqual({
      modelId: 'gpt-test',
      usage: {
        promptTokens: 14,
        completionTokens: 8,
        totalTokens: 22,
        cachedInputTokens: 2,
        cacheWriteInputTokens: 1,
      },
      stepUsages: [
        {
          stepNumber: 0,
          stepType: 'initial',
          modelId: 'gpt-test',
          usage: {
            promptTokens: 10,
            completionTokens: 5,
            totalTokens: 15,
            cachedInputTokens: 2,
            cacheWriteInputTokens: 1,
          },
        },
        {
          stepNumber: 1,
          stepType: 'tool-result',
          modelId: 'gpt-test',
          usage: {
            promptTokens: 4,
            completionTokens: 3,
            totalTokens: 7,
          },
        },
      ],
    })
  })

  it('reuses the durable session for the same model fingerprint and applies live thinking level', async () => {
    modelRegistryMocks.lookupModelRaw.mockResolvedValueOnce({
      id: 'gpt-test',
      reasoning: true,
      family: 'gpt-5',
    }).mockResolvedValueOnce({
      id: 'gpt-test',
      reasoning: true,
      family: 'gpt-5',
    })
    const opened: FakeSessionFactoryInput[] = []
    const fake = createFakeSorbetSession({})
    const provider = new SorbetProvider(createProviderContext(), async (input) => {
      opened.push(input)
      return {
        fingerprint: input.fingerprint,
        session: fake.session as never,
        close: async () => {},
      }
    })

    await collectChunks(provider, {
      providerOptions: { thinkingEffort: 'high' },
    })
    await collectChunks(provider, {
      providerOptions: { thinkingEffort: 'ultra' },
    })

    expect(opened).toHaveLength(1)
    expect(fake.thinkingLevels).toEqual(['high', 'max'])
  })

  it('reopens the durable unit when the model changes', async () => {
    const opened: FakeSessionFactoryInput[] = []
    const closes: number[] = []
    const provider = new SorbetProvider(createProviderContext(), async (input) => {
      opened.push(input)
      const fake = createFakeSorbetSession({})
      return {
        fingerprint: input.fingerprint,
        session: fake.session as never,
        close: async () => {
          closes.push(1)
        },
      }
    })

    await collectChunks(provider, { modelId: 'gpt-test' })
    await collectChunks(provider, { modelId: 'gpt-other' })

    expect(opened).toHaveLength(2)
    expect(closes).toHaveLength(1)
    expect(opened[0]?.fingerprint).not.toBe(opened[1]?.fingerprint)
  })

  it('throws failed run outcomes after closing streamed blocks', async () => {
    const fake = createFakeSorbetSession({
      events: [
        {
          type: 'message_update',
          message: { role: 'assistant', content: [] },
          assistantMessageEvent: {
            type: 'text_delta',
            contentIndex: 0,
            delta: 'partial',
            partial: {},
          },
        },
        {
          type: 'model.usage',
          contextWindow: 128_000,
          usage: {
            input: 10,
            output: 5,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 15,
          },
        },
      ],
      outcome: { kind: 'failed', error: new Error('model exploded') },
    })
    const provider = new SorbetProvider(createProviderContext(), async input => ({
      fingerprint: input.fingerprint,
      session: fake.session as never,
      close: async () => {},
    }))

    let turnResult: RuntimeTurnResult | null = null
    await expect(collectChunks(provider, {
      reportTurnResult: (result: RuntimeTurnResult) => {
        turnResult = { ...turnResult, ...result }
      },
    })).rejects.toThrow('model exploded')
    expect(turnResult).toMatchObject({
      modelId: 'gpt-test',
      usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
    })
  })

  it('reopens the session when the resolved credential rotates', async () => {
    let secret = 'sk-first'
    const opened: FakeSessionFactoryInput[] = []
    const fake = createFakeSorbetSession({})
    const provider = new SorbetProvider({
      readSecret: () => secret,
    }, async (input) => {
      opened.push(input)
      return {
        fingerprint: input.fingerprint,
        session: fake.session as never,
        close: async () => {},
      }
    })
    const profile = createProfile({ credentialRef: undefined })
    profile.credentialRef = 'cred-sorbet'

    await collectChunks(provider, { profile })
    secret = 'sk-second'
    await collectChunks(provider, { profile })

    expect(opened).toHaveLength(2)
    expect(opened[0]?.fingerprint).not.toBe(opened[1]?.fingerprint)
  })

  it('reuses the session while the resolved credential is unchanged', async () => {
    const opened: FakeSessionFactoryInput[] = []
    const fake = createFakeSorbetSession({})
    const provider = new SorbetProvider({
      readSecret: () => 'sk-stable',
    }, async (input) => {
      opened.push(input)
      return {
        fingerprint: input.fingerprint,
        session: fake.session as never,
        close: async () => {},
      }
    })
    const profile = createProfile()
    profile.credentialRef = 'cred-sorbet'

    await collectChunks(provider, { profile })
    await collectChunks(provider, { profile })

    expect(opened).toHaveLength(1)
  })

  it('steers the active run with the projected user prompt', async () => {
    const fake = createFakeSorbetSession({ holdEvents: true })
    const provider = new SorbetProvider(createProviderContext(), async input => ({
      fingerprint: input.fingerprint,
      session: fake.session as never,
      close: async () => {},
    }))

    const consuming = collectChunks(provider)
    await new Promise(resolve => setTimeout(resolve, 25))
    await provider.steerTurn({
      runtimeSession: createRuntimeSession(),
      profile: createProfile(),
      message: createUserMessage('focus on the failing test first'),
    })
    fake.releaseEvents()
    await consuming

    expect(fake.steeredPrompts).toEqual(['focus on the failing test first'])
  })

  it('rejects steer when there is no active run', async () => {
    const provider = new SorbetProvider(createProviderContext(), async input => ({
      fingerprint: input.fingerprint,
      session: createFakeSorbetSession({}).session as never,
      close: async () => {},
    }))

    await expect(provider.steerTurn({
      runtimeSession: createRuntimeSession(),
      profile: createProfile(),
      message: createUserMessage('hello?'),
    })).rejects.toThrow()
  })

  it('rejects steer placed in a successor run', async () => {
    const fake = createFakeSorbetSession({
      holdEvents: true,
      steerReceipt: { kind: 'run.accepted' },
    })
    const provider = new SorbetProvider(createProviderContext(), async input => ({
      fingerprint: input.fingerprint,
      session: fake.session as never,
      close: async () => {},
    }))

    const consuming = collectChunks(provider)
    await new Promise(resolve => setTimeout(resolve, 25))
    await expect(provider.steerTurn({
      runtimeSession: createRuntimeSession(),
      profile: createProfile(),
      message: createUserMessage('too late'),
    })).rejects.toThrow('successor run')
    fake.releaseEvents()
    await consuming
  })
})
