import { afterEach, describe, expect, it, vi } from 'vitest'

import { ClaudeAgentProvider } from './provider'
import { ClaudeAgentSessionArtifacts } from './session-artifacts'
import { createProfile, createResumedRuntimeSession, createRuntimeSession } from './test-kit'

const anthropicMocks = vi.hoisted(() => ({
  stream: vi.fn(),
}))
const sdkMocks = vi.hoisted(() => ({
  query: vi.fn(),
  getSessionInfo: vi.fn(),
  getSubagentMessages: vi.fn(),
  listSubagents: vi.fn(),
  renameSession: vi.fn(),
}))

vi.mock('@anthropic-ai/claude-agent-sdk', () => sdkMocks)
vi.mock('@anthropic-ai/sdk', () => ({
  default: class MockAnthropic {
    beta = { messages: { stream: anthropicMocks.stream } }
  },
}))

describe('claudeAgentSessionArtifacts', () => {
  afterEach(() => {
    vi.clearAllMocks()
  })

  it('lists Claude Agent subagent provider threads from SDK transcripts', async () => {
    sdkMocks.listSubagents.mockResolvedValue(['agent-a'])
    sdkMocks.getSubagentMessages.mockResolvedValue([
      {
        type: 'assistant',
        uuid: 'msg-subagent-1',
        session_id: 'claude-session-1',
        parent_tool_use_id: 'call_agent_1',
        timestamp: '2026-06-24T05:26:56.810Z',
        subagent_type: 'general-purpose',
        task_description: 'Inspect the runtime logs',
        message: {
          role: 'assistant',
          model: 'claude-sonnet-4-20250514',
          content: [{ type: 'text', text: 'Subagent report' }],
        },
      },
    ])

    const provider = new ClaudeAgentProvider({
      readSecret: () => 'sk-ant-test',
    })

    await expect(
      provider.listProviderThreads({
        runtimeSession: createResumedRuntimeSession(),
        profile: createProfile(),
        workspaceId: 'workspace-1',
        workspacePath: '/tmp/cradle-workspace',
      }),
    ).resolves.toMatchObject({
      runtimeKind: 'claude-agent',
      providerSessionId: 'claude-session-1',
      threads: [
        {
          id: 'call_agent_1',
          providerSessionTreeId: 'claude-session-1',
          forkedFromId: 'call_agent_1',
          preview: 'Subagent report',
          sourceKind: 'subAgent',
          source: expect.objectContaining({
            agentId: 'agent-a',
            parentToolUseId: 'call_agent_1',
          }),
          agentNickname: 'general-purpose',
          agentRole: 'Inspect the runtime logs',
          modelProvider: 'claude-sonnet-4-20250514',
        },
      ],
    })
    expect(sdkMocks.listSubagents).toHaveBeenCalledWith('claude-session-1', {
      dir: '/tmp/cradle-workspace',
    })
    expect(sdkMocks.getSubagentMessages).toHaveBeenCalledWith('claude-session-1', 'agent-a', {
      dir: '/tmp/cradle-workspace',
    })
  })

  it('reports a generated title even when provider-native rename races the transcript write', async () => {
    async function* events() {
      yield { type: 'content_block_delta', delta: { type: 'text_delta', text: '自动化工作区审阅' } }
    }
    anthropicMocks.stream.mockReturnValue(events())
    sdkMocks.renameSession.mockRejectedValue(new Error('transcript is not durable yet'))
    vi.useFakeTimers()
    try {
      const artifacts = new ClaudeAgentSessionArtifacts({
        readSecret: () => 'sk-ant-test',
      })
      const reportSessionTitle = vi.fn()

      artifacts.generateClaudeSessionTitleInBackground({
        runtimeSession: createRuntimeSession(),
        profile: createProfile(),
        mainSessionId: 'claude-session-1',
        promptText: '审阅当前工作区并生成一份简短报告。',
        modelId: 'claude-sonnet-4-20250514',
        fallbackModel: null,
        thinkingEffort: 'minimal',
        workspacePath: '/tmp/cradle-workspace',
        agentId: null,
        reportSessionTitle,
      })
      await vi.runAllTimersAsync()

      expect(reportSessionTitle).toHaveBeenCalledWith('自动化工作区审阅')
      expect(sdkMocks.renameSession).toHaveBeenCalledWith('claude-session-1', '自动化工作区审阅', {
        dir: '/tmp/cradle-workspace',
      })
    }
    finally {
      vi.useRealTimers()
    }
  })
})
