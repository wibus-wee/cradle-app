import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { Logger } from '../../../logging/logger'
import type { RuntimeProviderTargetProfile, RuntimeSession } from '../../chat-runtime/runtime-provider-types'
import { generateClaudeSessionTitle } from './provider-title-generation'
import type { ClaudeAgentProviderDeps, ClaudeTitleGenerationThinkingEffort } from './types'

const sdkMocks = vi.hoisted(() => ({ query: vi.fn() }))
const anthropicMocks = vi.hoisted(() => ({
  stream: vi.fn(),
  constructorArgs: [] as unknown[],
}))

vi.mock('@anthropic-ai/claude-agent-sdk', () => ({ query: sdkMocks.query }))
vi.mock('@anthropic-ai/sdk', () => ({
  default: class MockAnthropic {
    beta = { messages: { stream: anthropicMocks.stream } }
    constructor(options: unknown) {
      anthropicMocks.constructorArgs.push(options)
    }
  },
}))

async function* titleStreamEvents(text: string) {
  if (text) {
    yield { type: 'content_block_delta', delta: { type: 'text_delta', text } }
  }
}

function createTestLogger(): Logger {
  const logger = new Logger()
  vi.spyOn(logger, 'warn').mockImplementation(() => undefined)
  vi.spyOn(logger, 'info').mockImplementation(() => undefined)
  vi.spyOn(logger, 'error').mockImplementation(() => undefined)
  return logger
}

function createDeps(logger = createTestLogger()): ClaudeAgentProviderDeps {
  return { readSecret: () => 'sk-ant-test', logger }
}

function createProfile(thinkingEffort: ClaudeTitleGenerationThinkingEffort = 'minimal'): RuntimeProviderTargetProfile {
  return createProfileWithConfig('profile-1', { apiKey: 'sk-ant-test', thinkingEffort })
}

function createProfileWithConfig(id: string, config: object): RuntimeProviderTargetProfile {
  return {
    id,
    name: id,
    providerKind: 'anthropic',
    enabled: true,
    configJson: JSON.stringify(config),
    credentialRef: null,
    customModels: '[]',
    iconSlug: null,
    providerTargetKind: 'manual',
    providerTargetId: id,
  }
}

function createRuntimeSession(): RuntimeSession {
  return {
    id: 'runtime-session-1',
    chatSessionId: 'chat-session-1',
    providerTargetId: 'profile-1',
    runtimeKind: 'claude-agent',
    providerSessionId: null,
    providerStateSnapshot: null,
  }
}

function input(overrides: Partial<Parameters<typeof generateClaudeSessionTitle>[0]> = {}) {
  return {
    runtimeSession: createRuntimeSession(),
    profile: createProfile(),
    promptText: 'Help me debug the login flow',
    modelId: 'claude-test-model',
    thinkingEffort: 'minimal' as const,
    workspacePath: '/tmp/cradle-test-workspace',
    agentId: null,
    deps: createDeps(),
    signal: new AbortController().signal,
    ...overrides,
  }
}

beforeEach(() => {
  anthropicMocks.stream.mockReturnValue(titleStreamEvents('Investigate the bug'))
})

afterEach(() => {
  sdkMocks.query.mockReset()
  anthropicMocks.stream.mockReset()
  anthropicMocks.constructorArgs.length = 0
  vi.unstubAllEnvs()
})

describe('generateClaudeSessionTitle', () => {
  it('uses the Anthropic Messages API for api-key profiles', async () => {
    const title = await generateClaudeSessionTitle(input())

    expect(title).toBe('Investigate the bug')
    expect(anthropicMocks.stream).toHaveBeenCalledWith(expect.objectContaining({
      model: 'claude-test-model',
      messages: [{ role: 'user', content: expect.stringContaining('Help me debug the login flow') }],
    }), expect.objectContaining({ signal: expect.any(AbortSignal) }))
    expect(sdkMocks.query).not.toHaveBeenCalled()
  })

  it('falls back to the profile config model when modelId is null', async () => {
    const profile = createProfileWithConfig('profile-2', { apiKey: 'sk-ant-test', model: 'claude-config-model' })

    await generateClaudeSessionTitle(input({ profile, modelId: null }))

    expect(anthropicMocks.stream).toHaveBeenCalledWith(expect.objectContaining({
      model: 'claude-config-model',
    }), expect.anything())
  })

  it('warns and returns null when generation produces no text', async () => {
    anthropicMocks.stream.mockReturnValue(titleStreamEvents(''))
    const logger = createTestLogger()

    const title = await generateClaudeSessionTitle(input({ deps: createDeps(logger) }))

    expect(title).toBeNull()
    expect(logger.warn).toHaveBeenCalledWith(
      'claude session title generation produced no assistant text',
      { modelId: 'claude-test-model' },
    )
  })

  it('skips title generation when the api key is missing', async () => {
    vi.stubEnv('ANTHROPIC_API_KEY', '')
    vi.stubEnv('ANTHROPIC_AUTH_TOKEN', '')
    vi.stubEnv('CLAUDE_CODE_OAUTH_TOKEN', '')
    const logger = createTestLogger()

    const title = await generateClaudeSessionTitle(input({
      profile: createProfileWithConfig('profile-no-key', {}),
      deps: { readSecret: () => 'unused', logger },
    }))

    expect(title).toBeNull()
    expect(anthropicMocks.stream).not.toHaveBeenCalled()
    expect(logger.warn).toHaveBeenCalledWith(
      'claude session title generation skipped: no api key resolved',
      expect.objectContaining({ modelId: 'claude-test-model' }),
    )
  })

  it('normalizes the provider base URL for the Messages API', async () => {
    await generateClaudeSessionTitle(input({
      profile: createProfileWithConfig('proxy-profile', {
        apiKey: 'sk-proxy-test',
        baseUrl: 'https://proxy.example',
      }),
    }))

    expect(anthropicMocks.constructorArgs[0]).toEqual(expect.objectContaining({
      baseURL: 'https://proxy.example',
      apiKey: 'sk-proxy-test',
    }))
  })
})
