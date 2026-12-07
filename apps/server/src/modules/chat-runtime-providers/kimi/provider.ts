import type { UIMessageChunk } from 'ai'

import { getRegisteredMcpServers } from '../../../plugins/mcp-registry'
import type {
  BackgroundTerminalListResult,
  CancelRuntimeTaskInput,
  CancelTurnInput,
  ChatRuntime,
  GetCapabilitiesInput,
  GetContextUsageInput,
  GetUiSlotStatesInput,
  ListBackgroundTerminalsInput,
  ListRuntimeModelsInput,
  ProviderContext,
  ProviderHealthStatus,
  ProviderThread,
  ProviderThreadListInput,
  ProviderThreadListResult,
  ProviderThreadReadInput,
  ProviderThreadReadResult,
  ProviderThreadTurnsInput,
  ProviderThreadTurnsResult,
  ResumeChatSessionInput,
  RuntimeContextUsage,
  RuntimeMcpServerSummary,
  RuntimeModelCatalog,
  RuntimeProgressItem,
  RuntimeSession,
  RuntimeSessionStorageDeletionResult,
  RuntimeSettings,
  RuntimeUiSlotState,
  RuntimeUserInputResolution,
  StartChatSessionInput,
  SteerTurnInput,
  StreamTurnInput,
  SubmitRuntimeUserInputInput,
  TerminateBackgroundTerminalInput,
  UpdateRuntimeSettingsInput,
} from '../../chat-runtime/runtime-provider-types'
import { ProviderErrors, ProviderRuntimeError, requireRuntimeProviderTargetProfile } from '../../chat-runtime/runtime-provider-types'
import { lookupModelRaw } from '../../model-registry/model-info-registry'
import { requestProviderToolApproval } from '../kit/permission-bridge'
import { readProviderStateSnapshot } from '../kit/state-snapshot'
import { projectKimiProviderConfig, resolveKimiModelReference } from './config'
import { KimiEventToChunkMapper } from './event-to-chunk-mapper'
import type { KimiWebHostLease } from './host-lease'
import { acquireKimiWebHostLease, stopKimiWebHostForSessionStorage } from './host-lease'
import { KIMI_RUNTIME_CAPABILITIES, KIMI_RUNTIME_KIND, KIMI_RUNTIME_METADATA } from './metadata'
import { createKimiRuntimePresentation } from './presentation'
import { projectKimiPrompt } from './prompt-content'
import {
  getApiV1McpServers,
  getApiV1Models,
  getApiV1OauthUsage,
  getApiV1Sessions,
  getApiV1SessionsBySessionId,
  getApiV1SessionsBySessionIdAgentsByAgentIdTurns,
  getApiV1SessionsBySessionIdContextSummary,
  listSessionInteractions,
  listSkills,
  postApiV1Config,
  postApiV1Sessions,
  postApiV1SessionsBySessionIdInteractionsByInteractionId,
  postApiV1SessionsBySessionIdProfile,
  promptAction,
  steerPrompts,
  submitPrompt,
} from './protocol/rest/sdk.gen'
import type {
  GetSessionsInteractionsResponseOkItems,
  GetSessionsResponseOkItems,
} from './protocol/rest/types.gen'
import { getKimiEventAgentId, KimiProviderThreadEventProjector } from './provider-thread-event-projector'
import { projectKimiRuntimeSettings } from './runtime-settings'
import { deleteKimiSessionStorage } from './session-storage'
import {
  projectKimiTaskCrewState,
  projectKimiTaskProgressItems,
  projectKimiTranscriptTurns,
} from './transcript-projector'
import { KimiUsageEventProjector } from './usage-event-projector'
import { projectKimiOauthUsageSlotState } from './usage-slot-projector'
import type { KimiGoalState, KimiTask, KimiWebSocketEvent } from './websocket/client'

const KIMI_COMMAND = process.env.KIMI_COMMAND || 'kimi'

type KimiInteractionItem = GetSessionsInteractionsResponseOkItems[number]

export function createKimiProvider(ctx: ProviderContext): ChatRuntime {
  return new KimiProvider(ctx)
}

class KimiProvider implements ChatRuntime {
  readonly runtimeKind = KIMI_RUNTIME_KIND
  readonly metadata = KIMI_RUNTIME_METADATA
  readonly capabilities = KIMI_RUNTIME_CAPABILITIES

  constructor(private readonly deps: ProviderContext) {}

  getDraftPresentation() {
    return createKimiRuntimePresentation()
  }

  async getPresentation(_input: GetCapabilitiesInput) {
    return createKimiRuntimePresentation()
  }

  async startChatSession(input: StartChatSessionInput): Promise<RuntimeSession> {
    const profile = requireRuntimeProviderTargetProfile(input.profile, this.runtimeKind)
    const providerConfig = projectKimiProviderConfig(profile)
    const model = resolveKimiModelReference(providerConfig, input.modelId ?? providerConfig.defaultModel)
    if (!model) {
      throw new ProviderRuntimeError(ProviderErrors.requestFailed(
        this.runtimeKind,
        'session.create',
        `Provider target ${profile.name} needs a defaultModel before Kimi can start a session.`,
      ))
    }
    const lease = await this.acquire(profile)
    try {
      const modelInfo = await lookupModelRaw(input.modelId ?? providerConfig.defaultModel ?? '')
      if (!modelInfo?.limit?.context) {
        throw new ProviderRuntimeError(ProviderErrors.requestFailed(this.runtimeKind, 'config.models', `models.dev has no context window for ${input.modelId ?? providerConfig.defaultModel}.`))
      }
      await lease.resource.http.request(postApiV1Config({
        client: lease.resource.http.client,
        body: {
          default_model: model,
          models: {
            [model]: {
              provider: providerConfig.id,
              model: input.modelId ?? providerConfig.defaultModel,
              max_context_size: modelInfo.limit.context,
              max_output_size: modelInfo.limit.output,
            },
          },
        },
      }))
      const created = await lease.resource.http.request(postApiV1Sessions({
        client: lease.resource.http.client,
        body: {
          metadata: { cwd: input.workspacePath, cradle_chat_session_id: input.chatSessionId },
          environment_cwd: input.workspacePath,
          agent_config: model
            ? { model }
            : undefined,
        },
      }))
      if (!created || !('id' in created)) {
        throw new ProviderRuntimeError(ProviderErrors.requestFailed(this.runtimeKind, 'session.create', 'Kimi did not return a session.'))
      }
      return {
        id: input.chatSessionId,
        chatSessionId: input.chatSessionId,
        providerTargetId: profile.providerTargetId,
        runtimeKind: this.runtimeKind,
        providerSessionId: created.id,
        providerRuntimeLease: lease,
        providerStateSnapshot: JSON.stringify({
          models: { currentModelId: input.modelId ?? providerConfig.defaultModel },
          kimi: { providerTargetId: profile.providerTargetId, workspacePath: input.workspacePath },
        }),
      }
    }
    catch (error) {
      lease.release()
      throw error
    }
  }

  async resumeChatSession(input: ResumeChatSessionInput): Promise<RuntimeSession> {
    const profile = requireRuntimeProviderTargetProfile(input.profile, this.runtimeKind)
    const snapshot = readProviderStateSnapshot(input.runtimeSession.providerStateSnapshot)
    const lease = await this.acquire(profile)
    return {
      ...input.runtimeSession,
      providerTargetId: profile.providerTargetId,
      providerRuntimeLease: lease,
      providerStateSnapshot: JSON.stringify({
        ...snapshot,
        models: { ...snapshot.models, currentModelId: input.modelId ?? snapshot.models.currentModelId },
        kimi: { providerTargetId: profile.providerTargetId, workspacePath: input.workspacePath },
      }),
    }
  }

  async listModels(input: ListRuntimeModelsInput): Promise<RuntimeModelCatalog> {
    const profile = requireRuntimeProviderTargetProfile(input.profile ?? null, this.runtimeKind)
    const lease = await this.acquire(profile)
    try {
      const catalog = await lease.resource.http.request(getApiV1Models({ client: lease.resource.http.client }))
      return {
        runtimeKind: this.runtimeKind,
        source: 'runtime',
        fetchedAt: Date.now(),
        models: catalog.items.map(model => ({
          id: model.model,
          label: model.display_name ?? model.model,
          providerKind: profile.providerKind ?? 'openai-compatible',
          runtimeKind: this.runtimeKind,
          source: 'runtime',
          nativeProviderId: model.provider,
          capabilities: {
            contextWindow: model.max_context_size,
          },
        })),
      }
    }
    finally {
      lease.release()
    }
  }

  async healthCheck(): Promise<ProviderHealthStatus> {
    return { status: 'unknown', message: 'Kimi health is provider-target scoped.', lastCheckedAt: Date.now() }
  }

  async getContextUsage(input: GetContextUsageInput): Promise<RuntimeContextUsage | null> {
    const providerSessionId = input.runtimeSession.providerSessionId
    if (!providerSessionId) { return null }
    const profile = requireRuntimeProviderTargetProfile(input.profile, this.runtimeKind)
    const lease = await this.acquire(profile)
    try {
      const summary = await lease.resource.http.request(getApiV1SessionsBySessionIdContextSummary({
        client: lease.resource.http.client,
        path: { session_id: providerSessionId },
      }))
      if (!summary || !('tokens' in summary)) { return null }
      const maxTokens = summary.tokens.max ?? null
      return {
        runtimeKind: this.runtimeKind,
        providerSessionId,
        source: 'kimi.session.context-summary',
        model: summary.model ?? null,
        totalTokens: summary.tokens.used,
        maxTokens,
        rawMaxTokens: maxTokens,
        percentage: maxTokens ? summary.tokens.used / maxTokens * 100 : null,
        sections: summary.groups.map(group => ({ kind: group.role, label: group.role, tokenCount: group.tokens, color: null, isDeferred: false, items: [] })),
        messageBreakdown: null,
        apiUsage: null,
        raw: summary,
        updatedAt: Date.now(),
      }
    }
    finally { lease.release() }
  }

  async getUiSlotStates(input: GetUiSlotStatesInput): Promise<RuntimeUiSlotState[]> {
    const providerSessionId = input.runtimeSession.providerSessionId
    if (!providerSessionId) { return [] }
    const profile = requireRuntimeProviderTargetProfile(input.profile, this.runtimeKind)
    const lease = await this.acquire(profile)
    try {
      const [session, native, interactions, mcp, skills, oauthUsage] = await Promise.all([
        lease.resource.http.request(getApiV1SessionsBySessionId({ client: lease.resource.http.client, path: { session_id: providerSessionId } })).catch(() => null),
        this.readInitialSessionState(lease, providerSessionId).catch(() => null),
        lease.resource.http.request(listSessionInteractions({ client: lease.resource.http.client, path: { session_id: providerSessionId } })).catch(() => null),
        lease.resource.http.request(getApiV1McpServers({ client: lease.resource.http.client })).catch(() => null),
        lease.resource.http.request(listSkills({ client: lease.resource.http.client, path: { session_id: providerSessionId } })).catch(() => null),
        lease.resource.http.request(getApiV1OauthUsage({ client: lease.resource.http.client })).catch(() => null),
      ])
      const updatedAt = Date.now()
      const states: RuntimeUiSlotState[] = []
      const usageState = projectKimiOauthUsageSlotState({
        threadId: providerSessionId,
        data: oauthUsage,
        updatedAt,
      })
      if (usageState) {
        states.push(usageState)
      }
      if (session && 'activity' in session) {
        const busy = session.activity !== 'idle'
        states.push({ kind: 'status', slotId: 'kimi:status', threadId: providerSessionId, status: busy ? 'active' : 'idle', activeFlags: [], updatedAt })
      }
      if (native) {
        states.push({ kind: 'model', slotId: 'kimi:model', threadId: providerSessionId, modelId: native?.agentModel ?? null, modelLabel: native?.agentModel ?? null, modelProvider: null, serviceTier: null, serviceTiers: [], supportsImages: null, supportsWebSearch: null, supportsNamespaceTools: null, updatedAt })
        states.push({ kind: 'config', slotId: 'kimi:config', threadId: providerSessionId, modelId: native?.agentModel ?? null, approvalPolicy: native?.permissionMode ?? null, sandboxMode: null, allowedApprovalPolicyCount: null, allowedSandboxModeCount: null, featureRequirementCount: null, webSearchModeCount: null, updatedAt })
        if (native?.planMode) {
          states.push({
            kind: 'plan',
            slotId: 'kimi:plan',
            threadId: providerSessionId,
            turnId: null,
            explanation: null,
            content: 'Kimi plan mode is active.',
            steps: [],
            currentStep: null,
            pendingCount: 0,
            inProgressCount: 0,
            completedCount: 0,
            updatedAt,
          })
        }
      }
      if (native?.goal) {
        states.push({
          kind: 'goal',
          slotId: 'kimi:goal',
          threadId: providerSessionId,
          objective: native.goal.objective,
          status: native.goal.status,
          tokenBudget: null,
          tokensUsed: native.goal.tokens_used,
          timeUsedSeconds: Math.floor(native.goal.wall_clock_ms / 1000),
          createdAt: updatedAt,
          updatedAt,
        })
      }
      const pendingInteractions = (interactions?.items ?? []).filter(item => !('outcome' in item && item.outcome))
      const pendingApprovals = pendingInteractions.filter((item): item is Extract<KimiInteractionItem, { kind: 'approval' }> => item.kind === 'approval')
      const pendingQuestions = pendingInteractions.filter((item): item is Extract<KimiInteractionItem, { kind: 'question' }> => item.kind === 'question')
      states.push({
        kind: 'approvals',
        slotId: 'kimi:approvals',
        threadId: providerSessionId,
        turnId: null,
        pendingCount: pendingApprovals.length,
        approvedCount: 0,
        deniedCount: 0,
        recentItems: pendingApprovals.map(approval => ({ id: approval.interaction_id, targetItemId: approval.tool_call_id ?? null, status: 'pending', label: approval.request.action, riskLevel: null, rationale: approval.request.tool_name, startedAt: null, completedAt: null })),
        updatedAt,
      })
      for (const question of pendingQuestions) {
        states.push({
          kind: 'userInput',
          slotId: 'kimi:questions',
          threadId: providerSessionId,
          runId: `kimi:${question.interaction_id}`,
          requestId: question.interaction_id,
          providerMethod: 'session.question.resolve',
          toolCallId: question.tool_call_id ?? question.interaction_id,
          questionCount: question.request.questions.length,
          questions: question.request.questions.map(item => ({
            id: item.id,
            header: item.header ?? '',
            question: item.question,
            isOther: item.allow_other ?? false,
            isSecret: false,
            multiSelect: item.multi_select ?? false,
            options: item.options.map(option => ({ label: option.label, description: option.description ?? '' })),
          })),
          createdAt: updatedAt,
          updatedAt,
        })
      }
      const tasks = native?.tasks ?? []
      const taskItems: RuntimeProgressItem[] = projectKimiTaskProgressItems(tasks)
      states.push({
        kind: 'progress',
        slotId: 'kimi:tasks',
        threadId: providerSessionId,
        turnId: null,
        source: 'kimi.tasks',
        items: taskItems,
        currentItem: taskItems.find(item => item.status === 'inProgress')?.label ?? null,
        pendingCount: taskItems.filter(item => item.status === 'pending').length,
        inProgressCount: taskItems.filter(item => item.status === 'inProgress').length,
        completedCount: taskItems.filter(item => item.status === 'completed').length,
        updatedAt,
      })
      const shellTasks = tasks.filter(task => task.kind === 'shell')
      states.push({
        kind: 'terminal',
        slotId: 'kimi:terminal',
        threadId: providerSessionId,
        turnId: null,
        activeCount: shellTasks.filter(task => task.status === 'running').length,
        completedCount: shellTasks.filter(task => task.status === 'ended' && task.outcome === 'completed').length,
        failedCount: shellTasks.filter(task => task.status === 'ended' && task.outcome !== 'completed').length,
        lastCommand: shellTasks.at(-1)?.command ?? null,
        lastOutputPreview: null,
        backgroundTerminals: shellTasks.filter(task => task.status === 'running').map(task => ({ itemId: task.task_id, processId: task.task_id, command: task.command ?? '', cwd: '', osPid: null, cpuPercent: null, rssKb: null })),
        updatedAt,
      })
      const crewState = projectKimiTaskCrewState(tasks, providerSessionId, updatedAt)
      if (crewState) {
        states.push(crewState)
      }
      const mcpServers: RuntimeMcpServerSummary[] = (Array.isArray(mcp) ? mcp : []).map(server => ({
        name: server.name,
        status: 'unknown' as const,
        authStatus: 'unknown' as const,
        toolCount: 0,
        resourceCount: 0,
        error: null,
      }))
      states.push({
        kind: 'mcp',
        slotId: 'kimi:mcp',
        threadId: providerSessionId,
        serverCount: mcpServers.length,
        readyCount: 0,
        failedCount: 0,
        needsLoginCount: 0,
        recentProgress: null,
        servers: mcpServers,
        updatedAt,
      })
      if (skills && 'skills' in skills) {
        states.push({
          kind: 'skills',
          slotId: 'kimi:skills',
          threadId: providerSessionId,
          enabledCount: skills.skills.length,
          disabledCount: 0,
          errorCount: 0,
          roots: [...new Set(skills.skills.map(skill => skill.path))],
          updatedAt,
        })
      }
      return states
    }
    finally { lease.release() }
  }

  async* streamTurn(input: StreamTurnInput): AsyncGenerator<UIMessageChunk, void, void> {
    const profile = requireRuntimeProviderTargetProfile(input.profile, this.runtimeKind)
    const sessionId = input.runtimeSession.providerSessionId
    if (!sessionId) { throw new ProviderRuntimeError(ProviderErrors.sessionNotFound(this.runtimeKind, input.runtimeSession.chatSessionId)) }
    const lease = await this.acquire(profile)
    const mapper = new KimiEventToChunkMapper()
    const providerThreadProjector = new KimiProviderThreadEventProjector()
    const queue: Array<{ event: KimiWebSocketEvent }> = []
    const bridgedApprovalIds = new Set<string>()
    const bridgedQuestionIds = new Set<string>()
    let resolveNext: (() => void) | null = null
    const unsubscribe = lease.resource.events.subscribe(sessionId, (event) => {
      queue.push({ event })
      resolveNext?.()
      resolveNext = null
    })
    try {
      const snapshot = readProviderStateSnapshot(input.runtimeSession.providerStateSnapshot)
      const usageProjector = new KimiUsageEventProjector(
        sessionId,
        input.modelId ?? snapshot.models.currentModelId,
      )
      await this.applyRuntimeSettings({ lease, sessionId, settings: input.providerOptions?.runtimeSettings })
      const promptProjection = projectKimiPrompt(input.message)
      const prompt = await lease.resource.http.request(submitPrompt({
        client: lease.resource.http.client,
        path: { session_id: sessionId },
        body: promptProjection,
      }))
      if (!prompt || !('prompt_id' in prompt)) { throw new ProviderRuntimeError(ProviderErrors.requestFailed(this.runtimeKind, 'prompt.submit', 'Kimi did not accept the prompt.')) }
      let activeTurnId: string | null = null
      for (;;) {
        while (queue.length === 0) { await new Promise<void>((resolve) => { resolveNext = resolve }) }
        const item = queue.shift()!
        if (item.event.type === 'disconnected') {
          throw new ProviderRuntimeError(ProviderErrors.requestFailed(this.runtimeKind, 'websocket.reconnect', item.event.error))
        }
        if (item.event.type === 'subscription.ready') {
          await this.resolvePendingInteractions({
            lease,
            sessionId,
            input,
            profile,
            handledApprovalIds: bridgedApprovalIds,
            handledQuestionIds: bridgedQuestionIds,
          })
          continue
        }
        if (item.event.type === 'interaction') {
          await this.resolvePendingInteractions({
            lease,
            sessionId,
            input,
            profile,
            handledApprovalIds: bridgedApprovalIds,
            handledQuestionIds: bridgedQuestionIds,
          })
          continue
        }
        const eventAgentId = getKimiEventAgentId(item.event)
        if (eventAgentId && eventAgentId !== 'main') {
          const providerThreadEvent = providerThreadProjector.project(item.event)
          if (providerThreadEvent) {
            try {
              input.onProviderThreadEvent?.(providerThreadEvent)
            }
            catch {
              // Child-thread subscribers must not affect the parent turn stream.
            }
          }
          continue
        }
        if (item.event.type === 'item'
          && item.event.item.type === 'user_message'
          && item.event.item.prompt_ids.includes(prompt.prompt_id)) {
          activeTurnId = item.event.turn_id
        }
        if (activeTurnId && 'turn_id' in item.event && typeof item.event.turn_id === 'string' && item.event.turn_id !== activeTurnId) {
          continue
        }
        const usageEvent = usageProjector.project(item.event)
        if (usageEvent) {
          await input.onUsageEvent?.(usageEvent)
        }
        const chunks = mapper.map(item.event)
        for (const chunk of chunks) { yield chunk }
        if (item.event.type === 'turn' && item.event.turn.status === 'ended') {
          if (!activeTurnId || item.event.turn.turn_id === activeTurnId) {
            return
          }
        }
      }
    }
    finally {
      unsubscribe()
      lease.release()
    }
  }

  async steerTurn(input: SteerTurnInput): Promise<void> {
    const profile = requireRuntimeProviderTargetProfile(input.profile, this.runtimeKind)
    const sessionId = input.runtimeSession.providerSessionId
    if (!sessionId) { throw new ProviderRuntimeError(ProviderErrors.sessionNotFound(this.runtimeKind, input.runtimeSession.chatSessionId)) }
    const lease = await this.acquire(profile)
    try {
      const prompt = await lease.resource.http.request(submitPrompt({
        client: lease.resource.http.client,
        path: { session_id: sessionId },
        body: projectKimiPrompt(input.message),
      }))
      if (!prompt || !('prompt_id' in prompt)) { throw new ProviderRuntimeError(ProviderErrors.requestFailed(this.runtimeKind, 'prompt.steer.submit', 'Kimi did not accept the steering prompt.')) }
      await lease.resource.http.request(steerPrompts({ client: lease.resource.http.client, path: { session_id: sessionId }, body: { prompt_ids: [prompt.prompt_id] } }))
    }
    finally { lease.release() }
  }

  async listBackgroundTerminals(input: ListBackgroundTerminalsInput): Promise<BackgroundTerminalListResult> {
    const profile = requireRuntimeProviderTargetProfile(input.profile, this.runtimeKind)
    const sessionId = input.runtimeSession.providerSessionId
    if (!sessionId) { return { runtimeKind: this.runtimeKind, providerSessionId: null, terminals: [], nextCursor: null } }
    const lease = await this.acquire(profile)
    try {
      const native = await this.readInitialSessionState(lease, sessionId).catch(() => null)
      const shellTasks = (native?.tasks ?? []).filter(task => task.kind === 'shell' && task.status === 'running')
      return {
        runtimeKind: this.runtimeKind,
        providerSessionId: sessionId,
        terminals: shellTasks.map(task => ({ itemId: task.task_id, processId: task.task_id, command: task.command ?? '', cwd: '', osPid: null, cpuPercent: null, rssKb: null })),
        nextCursor: null,
      }
    }
    finally { lease.release() }
  }

  async listProviderThreads(input: ProviderThreadListInput): Promise<ProviderThreadListResult> {
    const profile = requireRuntimeProviderTargetProfile(input.profile, this.runtimeKind)
    const lease = await this.acquire(profile)
    try {
      const sessions = await lease.resource.http.request(getApiV1Sessions({
        client: lease.resource.http.client,
        query: {
          before_id: input.cursor ?? undefined,
          page_size: input.limit ?? 50,
          busy: false,
          has_prompt: true,
          include_archive: input.archived ?? false,
          exclude_empty: false,
          archived_only: input.archived ?? false,
        },
      }))
      const flatItems = readFlatKimiSessions(sessions)
      const search = input.searchTerm?.trim().toLocaleLowerCase()
      const items = search
        ? flatItems.filter(session => `${session.title}\n${session.last_prompt ?? ''}`.toLocaleLowerCase().includes(search))
        : flatItems
      return {
        runtimeKind: this.runtimeKind,
        providerSessionId: input.runtimeSession.providerSessionId,
        threads: items.map(projectKimiProviderThread),
        nextCursor: sessions.has_more && items.at(-1) ? items.at(-1)!.id : null,
        backwardsCursor: null,
      }
    }
    finally { lease.release() }
  }

  async readProviderThread(input: ProviderThreadReadInput): Promise<ProviderThreadReadResult> {
    const profile = requireRuntimeProviderTargetProfile(input.profile, this.runtimeKind)
    const lease = await this.acquire(profile)
    try {
      const session = await lease.resource.http.request(getApiV1SessionsBySessionId({
        client: lease.resource.http.client,
        path: { session_id: input.threadId },
      }))
      return { runtimeKind: this.runtimeKind, providerSessionId: input.runtimeSession.providerSessionId, thread: projectKimiProviderThread(session) }
    }
    finally { lease.release() }
  }

  async listProviderThreadTurns(input: ProviderThreadTurnsInput): Promise<ProviderThreadTurnsResult> {
    const profile = requireRuntimeProviderTargetProfile(input.profile, this.runtimeKind)
    const lease = await this.acquire(profile)
    try {
      const result = await lease.resource.http.request(getApiV1SessionsBySessionIdAgentsByAgentIdTurns({
        client: lease.resource.http.client,
        path: { session_id: input.threadId, agent_id: 'main' },
        query: {
          before_ordinal: input.cursor ? Number(input.cursor) : undefined,
          page_size: input.limit ?? 100,
        },
      }))
      const projected = projectKimiTranscriptTurns(result)
      return {
        runtimeKind: this.runtimeKind,
        providerSessionId: input.runtimeSession.providerSessionId,
        threadId: input.threadId,
        turns: projected.turns,
        messages: projected.messages,
        nextCursor: projected.nextCursor,
        backwardsCursor: null,
      }
    }
    finally { lease.release() }
  }

  async terminateBackgroundTerminal(input: TerminateBackgroundTerminalInput) {
    const profile = requireRuntimeProviderTargetProfile(input.profile, this.runtimeKind)
    const sessionId = input.runtimeSession.providerSessionId
    if (!sessionId) { return { runtimeKind: this.runtimeKind, providerSessionId: null, processId: input.processId, terminated: false } }
    const lease = await this.acquire(profile)
    try {
      const stopped = await this.stopTask(lease, sessionId, input.processId)
      return { runtimeKind: this.runtimeKind, providerSessionId: sessionId, processId: input.processId, terminated: stopped }
    }
    finally { lease.release() }
  }

  async submitUserInput(input: SubmitRuntimeUserInputInput) {
    const profile = requireRuntimeProviderTargetProfile(input.profile, this.runtimeKind)
    const sessionId = input.runtimeSession.providerSessionId
    if (!sessionId) { throw new ProviderRuntimeError(ProviderErrors.sessionNotFound(this.runtimeKind, input.runtimeSession.chatSessionId)) }
    const lease = await this.acquire(profile)
    try {
      const pending = await lease.resource.http.request(listSessionInteractions({
        client: lease.resource.http.client,
        path: { session_id: sessionId },
      }))
      const question = pending.items.find((item): item is Extract<KimiInteractionItem, { kind: 'question' }> =>
        item.kind === 'question' && item.interaction_id === input.requestId)
      if (!question) { return null }
      await lease.resource.http.request(postApiV1SessionsBySessionIdInteractionsByInteractionId({
        client: lease.resource.http.client,
        path: { session_id: sessionId, interaction_id: input.requestId },
        body: { kind: 'question', answers: projectKimiInteractionAnswers(question, input.answers) },
      }))
      return { requestId: input.requestId, answers: input.answers }
    }
    finally { lease.release() }
  }

  async cancelRuntimeTask(input: CancelRuntimeTaskInput): Promise<void> {
    const profile = requireRuntimeProviderTargetProfile(input.profile, this.runtimeKind)
    const sessionId = input.runtimeSession.providerSessionId
    if (!sessionId) {
      throw new ProviderRuntimeError(ProviderErrors.sessionNotFound(this.runtimeKind, input.runtimeSession.chatSessionId))
    }
    const lease = await this.acquire(profile)
    try {
      await this.stopTask(lease, sessionId, input.taskId)
    }
    finally { lease.release() }
  }

  async cancelTurn(input: CancelTurnInput): Promise<void> {
    const profile = requireRuntimeProviderTargetProfile(input.profile, this.runtimeKind)
    const sessionId = input.runtimeSession.providerSessionId
    if (!sessionId) { return }
    const lease = await this.acquire(profile)
    try {
      await lease.resource.http.request(promptAction({ client: lease.resource.http.client, path: { session_id: sessionId, tail: 'abort' } }))
    }
    finally { lease.release() }
  }

  async deleteSessionStorage(input: GetCapabilitiesInput): Promise<RuntimeSessionStorageDeletionResult> {
    const providerSessionId = input.runtimeSession.providerSessionId
    if (!providerSessionId) {
      return { status: 'not_applicable' as const }
    }
    const profile = requireRuntimeProviderTargetProfile(input.profile, this.runtimeKind)

    const hostStatus = await stopKimiWebHostForSessionStorage(profile.providerTargetId)
    if (hostStatus === 'busy') {
      return {
        status: 'preserved',
        detail: 'Kimi storage cannot be deleted while another session is using the same provider target.',
      }
    }
    input.runtimeSession.providerRuntimeLease?.release()

    const result = deleteKimiSessionStorage({
      providerTargetId: profile.providerTargetId,
      providerSessionIds: [providerSessionId],
      clearDerivedCache: true,
    })
    return {
      status: 'deleted' as const,
      detail: `Deleted ${result.bytes} bytes from Kimi session storage.`,
    }
  }

  async updateRuntimeSettings(input: UpdateRuntimeSettingsInput): Promise<void> {
    const sessionId = input.runtimeSession.providerSessionId
    if (!sessionId) { return }
    const profile = requireRuntimeProviderTargetProfile(input.profile, this.runtimeKind)
    const lease = await this.acquire(profile)
    try {
      await this.applyRuntimeSettings({ lease, sessionId, settings: input.settings })
    }
    finally { lease.release() }
  }

  private async acquire(profile: NonNullable<StartChatSessionInput['profile']>): Promise<KimiWebHostLease> {
    return await acquireKimiWebHostLease({
      runtimeKind: this.runtimeKind,
      providerTargetId: profile.providerTargetId,
      options: {
        command: KIMI_COMMAND,
        providerTargetId: profile.providerTargetId,
        providerConfig: projectKimiProviderConfig(profile),
        credential: profile.credentialRef ? this.deps.readSecret(profile.credentialRef) : null,
        mcpServers: getRegisteredMcpServers(),
      },
    })
  }

  private async applyRuntimeSettings(input: {
    lease: KimiWebHostLease
    sessionId: string
    settings: RuntimeSettings | null | undefined
  }): Promise<void> {
    const settings = projectKimiRuntimeSettings(input.settings)
    await input.lease.resource.http.request(postApiV1SessionsBySessionIdProfile({
      client: input.lease.resource.http.client,
      path: { session_id: input.sessionId },
      body: {
        agent_config: {
          permission_mode: settings.permissionMode,
          plan_mode: settings.planMode,
        },
      },
    }))
  }

  private readInitialSessionState(lease: KimiWebHostLease, sessionId: string): Promise<{
    tasks: KimiTask[]
    goal?: KimiGoalState
    agentModel?: string
    permissionMode?: string
    planMode?: boolean
  }> {
    return new Promise((resolve, reject) => {
      const state: {
        tasks: KimiTask[]
        goal?: KimiGoalState
        agentModel?: string
        permissionMode?: string
        planMode?: boolean
        sawAgent: boolean
        sawTaskList: boolean
      } = { tasks: [], sawAgent: false, sawTaskList: false }
      const timer = setTimeout(() => {
        unsubscribe()
        resolve(state)
      }, 3000)
      const finishIfReady = () => {
        if (state.sawAgent && state.sawTaskList) {
          clearTimeout(timer)
          unsubscribe()
          resolve(state)
        }
      }
      const unsubscribe = lease.resource.events.subscribe(sessionId, (event) => {
        if (event.type === 'agent' && event.agent_id === 'main') {
          state.sawAgent = true
          state.agentModel = event.agent.model
          state.permissionMode = event.agent.permission_mode
          state.planMode = event.agent.plan_mode
          finishIfReady()
        }
        if (event.type === 'task_list' && event.agent_id === 'main') {
          state.sawTaskList = true
          state.tasks = event.tasks
          finishIfReady()
        }
        if (event.type === 'goal') {
          state.goal = event.goal
        }
        if (event.type === 'disconnected') {
          clearTimeout(timer)
          unsubscribe()
          reject(new Error(event.error))
        }
      })
    })
  }

  private async stopTask(lease: KimiWebHostLease, sessionId: string, taskId: string): Promise<boolean> {
    return await new Promise((resolve) => {
      const timer = setTimeout(() => {
        unsubscribe()
        resolve(false)
      }, 3000)
      const unsubscribe = lease.resource.events.subscribe(sessionId, (event) => {
        if (event.type === 'task' && event.task.task_id === taskId && event.task.status === 'ended') {
          clearTimeout(timer)
          unsubscribe()
          resolve(true)
        }
      })
      lease.resource.events.stopTask?.(sessionId, taskId)
    })
  }

  private async resolvePendingInteractions(input: {
    lease: KimiWebHostLease
    sessionId: string
    input: StreamTurnInput
    profile: NonNullable<StartChatSessionInput['profile']>
    handledApprovalIds: Set<string>
    handledQuestionIds: Set<string>
  }): Promise<void> {
    const pending = await input.lease.resource.http.request(listSessionInteractions({
      client: input.lease.resource.http.client,
      path: { session_id: input.sessionId },
    }))
    for (const interaction of pending.items) {
      if (interaction.kind === 'approval') {
        if (input.handledApprovalIds.has(interaction.interaction_id)) { continue }
        input.handledApprovalIds.add(interaction.interaction_id)
        const resolution = await requestProviderToolApproval({
          deps: this.deps,
          sessionId: input.sessionId,
          runId: input.input.runId,
          providerRequestId: interaction.interaction_id,
          providerKind: input.profile.providerKind ?? 'openai-compatible',
          runtimeKind: this.runtimeKind,
          providerMethod: 'session.approval.resolve',
          toolCallId: interaction.tool_call_id ?? interaction.interaction_id,
          metadata: { action: interaction.request.action, toolName: interaction.request.tool_name, input: interaction.request.tool_input_display },
        })
        await input.lease.resource.http.request(postApiV1SessionsBySessionIdInteractionsByInteractionId({
          client: input.lease.resource.http.client,
          path: { session_id: input.sessionId, interaction_id: interaction.interaction_id },
          body: { kind: 'approval', decision: resolution.approved ? 'approved' : 'rejected' },
        }))
        continue
      }
      if (interaction.kind === 'question') {
        if (input.handledQuestionIds.has(interaction.interaction_id)) { continue }
        input.handledQuestionIds.add(interaction.interaction_id)
        if (!this.deps.requestUserInput) {
          throw new ProviderRuntimeError(ProviderErrors.requestFailed(
            this.runtimeKind,
            'session.question.resolve',
            'Chat Runtime does not expose pending user input handling for Kimi questions.',
          ))
        }
        const resolution = await this.deps.requestUserInput({
          sessionId: input.input.runtimeSession.chatSessionId,
          runId: input.input.runId,
          providerRequestId: interaction.interaction_id,
          providerKind: input.input.profile?.providerKind ?? 'universal',
          runtimeKind: this.runtimeKind,
          providerMethod: 'session.question.resolve',
          toolCallId: interaction.tool_call_id ?? interaction.interaction_id,
          questions: interaction.request.questions.map(item => ({
            id: item.id,
            header: item.header ?? '',
            question: item.question,
            isOther: item.allow_other ?? false,
            isSecret: false,
            multiSelect: item.multi_select ?? false,
            options: item.options.map(option => ({ label: option.label, description: option.description ?? '' })),
          })),
          metadata: { kimi: { sessionId: input.sessionId, interactionId: interaction.interaction_id } },
        })
        await input.lease.resource.http.request(postApiV1SessionsBySessionIdInteractionsByInteractionId({
          client: input.lease.resource.http.client,
          path: { session_id: input.sessionId, interaction_id: interaction.interaction_id },
          body: { kind: 'question', answers: projectKimiInteractionAnswers(interaction, resolution.answers) },
        }))
      }
    }
  }
}

function projectKimiInteractionAnswers(
  interaction: Extract<KimiInteractionItem, { kind: 'question' }>,
  answers: RuntimeUserInputResolution['answers'],
) {
  return Object.fromEntries(interaction.request.questions.map((item) => {
    const selected = answers[item.id] ?? []
    const optionIds = selected
      .map(answer => item.options.find(option => option.id === answer || option.label === answer)?.id)
      .filter((value): value is string => value !== undefined)
    const other = selected.find(answer => !item.options.some(option => option.id === answer || option.label === answer))
    if (other && optionIds.length > 0) { return [item.id, { kind: 'multi_with_other' as const, option_ids: optionIds, other_text: other }] }
    if (other) { return [item.id, { kind: 'other' as const, text: other }] }
    if (item.multi_select && optionIds.length > 0) { return [item.id, { kind: 'multi' as const, option_ids: optionIds }] }
    if (optionIds[0]) { return [item.id, { kind: 'single' as const, option_id: optionIds[0] }] }
    return [item.id, { kind: 'skipped' as const }]
  }))
}

function readFlatKimiSessions(sessions: { items?: GetSessionsResponseOkItems, groups?: Array<{ sessions: GetSessionsResponseOkItems }> }): Array<{
  id: string
  title?: string
  last_prompt?: string
  archived?: boolean
  activity?: string
}> {
  if (Array.isArray(sessions.items)) {
    return sessions.items.filter((item): item is Extract<GetSessionsResponseOkItems[number], { title: string }> => 'title' in item)
  }
  if (Array.isArray(sessions.groups)) {
    return sessions.groups.flatMap(group => group.sessions).filter((item): item is Extract<GetSessionsResponseOkItems[number], { title: string }> => 'title' in item)
  }
  return []
}

function projectKimiProviderThread(session: {
  id: string
  title?: string
  last_prompt?: string
  archived?: boolean
  activity?: string
  metadata?: Record<string, unknown>
  environment_cwd?: string
  cwd?: string
}): ProviderThread {
  const cwd = session.environment_cwd
    ?? session.cwd
    ?? (typeof session.metadata?.cwd === 'string' ? session.metadata.cwd : '')
  return {
    id: session.id,
    providerSessionTreeId: null,
    forkedFromId: null,
    preview: session.last_prompt ?? null,
    ephemeral: false,
    modelProvider: null,
    createdAt: null,
    updatedAt: null,
    status: session.archived ? 'archived' : session.activity && session.activity !== 'idle' ? 'active' : 'idle',
    sourceKind: 'unknown',
    source: { runtime: 'kimi' },
    threadSource: { runtime: 'kimi' },
    agentNickname: null,
    agentRole: null,
    name: session.title ?? '',
    cwd,
  }
}
