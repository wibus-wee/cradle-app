// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { useChatActions } from './use-chat-actions'
import type { ChatSessionRuntimeControls } from './use-chat-session-runtime-controls'

const mocks = vi.hoisted(() => {
  const store = {
    messagesMap: new Map<string, unknown[]>(),
    appendMessage: vi.fn(),
    removeMessage: vi.fn(),
    setRunDisplayId: vi.fn(),
    markRunAccepted: vi.fn(),
  }

  return {
    store,
    startChatResponseStream: vi.fn(),
    consume: vi.fn(),
    finish: vi.fn(),
    fail: vi.fn(),
    handlerInstances: [] as Array<{
      start: ReturnType<typeof vi.fn>
      setTelemetryCorrelation: ReturnType<typeof vi.fn>
      adoptServerMessageId: ReturnType<typeof vi.fn>
      readActiveMessageId: ReturnType<typeof vi.fn>
    }>,
  }
})

vi.mock('~/components/ui/toast', () => ({ toastManager: { add: vi.fn() } }))
vi.mock('~/features/browser/side-conversation-message', () => ({ submitSideConversationMessage: vi.fn() }))
vi.mock('~/features/session/api/session-projection', () => ({
  projectSessionActivity: vi.fn(),
  refreshSessionProjections: vi.fn(),
  refreshSessionRuntimeStatus: vi.fn(),
}))
vi.mock('~/store/browser-panel', () => ({
  useBrowserPanelStore: { getState: () => ({ activeOwnerId: null, openSideConversationTab: vi.fn() }) },
}))
vi.mock('~/store/chat', () => ({
  chatSelectors: {
    isGenerating: () => () => false,
    sessionRunState: () => () => null,
  },
  useChatStore: { getState: () => mocks.store },
}))
vi.mock('../capabilities/chat-capabilities', () => ({
  runtimeUiSlotStatesQueryKey: () => ['runtime-ui-slot-states'],
}))
vi.mock('../commands/chat-response-command', () => ({
  cancelChatResponse: vi.fn(),
  createSideChat: vi.fn(),
  enqueueChatSessionQueueItem: vi.fn(),
  resolvePlanImplementationApproval: vi.fn(),
  steerChatSessionTurn: vi.fn(),
  submitRuntimeToolApproval: vi.fn(),
  submitRuntimeUserInput: vi.fn(),
}))
vi.mock('../commands/rollback-last-turn-command', () => ({ rollbackLastTurn: vi.fn() }))
vi.mock('../commands/runtime-settings-command', () => ({
  runtimeSettingsQueryKey: () => ['runtime-settings'],
  updateSessionRuntimeSettings: vi.fn(),
}))
vi.mock('../runtime/codex-app-server-bridge', () => ({ setCodexThreadGoal: vi.fn() }))
vi.mock('../runtime/use-runtime-session-status', () => ({
  runtimeSessionStatusQueryOptions: () => ({ queryKey: ['runtime-session-status'] }),
}))
vi.mock('../transport/chat-stream-transport', () => ({
  startChatResponseStream: mocks.startChatResponseStream,
}))
vi.mock('../transport/chat-streaming-handler', () => ({
  ChatStreamingHandler: class {
    start = vi.fn()
    setTelemetryCorrelation = vi.fn()
    adoptServerMessageId = vi.fn()
    readActiveMessageId = vi.fn(() => 'assistant-test')
    consume = mocks.consume
    finish = mocks.finish
    fail = mocks.fail

    constructor() {
      mocks.handlerInstances.push(this)
    }
  },
}))
vi.mock('./optimistic-bang-command', () => ({ executeOptimisticBangCommand: vi.fn() }))
vi.mock('./optimistic-chat-turn', () => ({
  buildOptimisticUserMessage: ({ messageId, text }: { messageId: string, text: string }) => ({
    id: messageId,
    role: 'user',
    parts: [{ type: 'text', text }],
  }),
  readGoalCommandObjective: () => null,
}))
vi.mock('./read-user-message-draft', () => ({ readUserMessageDraft: vi.fn(() => null) }))

function createControls(): ChatSessionRuntimeControls {
  return {
    queryClient: {
      fetchQuery: vi.fn(async () => ({ status: 'idle', activeRun: null })),
      invalidateQueries: vi.fn(),
    },
    scheduleSnapshotRefresh: vi.fn(),
    refreshSessionLists: vi.fn(),
    refreshQueue: vi.fn(),
  } as unknown as ChatSessionRuntimeControls
}

describe('useChatActions sendMessage', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.handlerInstances.length = 0
    mocks.store.messagesMap.clear()
    mocks.consume.mockImplementation(() => new Promise<void>(() => {}))
    mocks.startChatResponseStream.mockResolvedValue({
      streamId: 'stream-1',
      sessionId: 'session-1',
      runId: 'run-1',
      telemetrySessionId: null,
      telemetryRunId: null,
      assistantMessageId: 'assistant-server',
      stream: new ReadableStream(),
    })
  })

  it('rejects and rolls back the optimistic turn when the server never accepts it', async () => {
    const failure = new Error('offline')
    mocks.startChatResponseStream.mockRejectedValueOnce(failure)
    const view = renderHook(() => useChatActions({
      chatSessionId: 'session-1',
      controls: createControls(),
      runtimeStatus: { status: 'idle', activeRun: null } as never,
      supportsGoalCommand: false,
      supportsCodexGoalBridge: false,
    }))

    await expect(view.result.current.sendMessage('hello')).rejects.toBe(failure)

    expect(mocks.fail).toHaveBeenCalledWith('offline')
    expect(mocks.store.removeMessage).toHaveBeenCalledWith('session-1', expect.stringMatching(/^assistant-/))
    expect(mocks.store.removeMessage).toHaveBeenCalledWith('session-1', expect.stringMatching(/^user-/))
  })

  it('resolves when the server accepts the message without waiting for the assistant stream', async () => {
    const view = renderHook(() => useChatActions({
      chatSessionId: 'session-1',
      controls: createControls(),
      runtimeStatus: { status: 'idle', activeRun: null } as never,
      supportsGoalCommand: false,
      supportsCodexGoalBridge: false,
    }))

    let settled = false
    let sendPromise: Promise<unknown> = Promise.resolve()
    act(() => {
      sendPromise = Promise.resolve(view.result.current.sendMessage('hello'))
      void sendPromise.then(() => {
        settled = true
      })
    })

    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(mocks.startChatResponseStream).toHaveBeenCalled()
    expect(mocks.consume).toHaveBeenCalled()
    expect(settled).toBe(true)
  })
})
