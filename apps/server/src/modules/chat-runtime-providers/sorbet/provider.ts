import { createHash } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import path from 'node:path'

import {
  applyUIMessageChunk,
  createUIMessageStreamState,
  finalizeUIMessageStreamState,
} from '@cradleapp/ai-sdk'
import type { SorbetSession } from '@sorbetai/durable/pi'
import type { DiscoverableTool, RunLiveEvent, SorbetRun } from '@sorbetai/runtime'
import { UnitRuntime } from '@sorbetai/runtime'
import { JsonlUnitStore } from '@sorbetai/runtime/node'
import { CommandTasks, createBashTool, createEditTool, createReadTool, createWriteTool, FileCommandStore } from '@sorbetai/tools-node'
import { NodeExecutionEnv } from '@sorbetai/tools-node/environment'
import type { UIMessage, UIMessageChunk } from 'ai'

import { getRegisteredMcpServers } from '../../../plugins/mcp-registry'
import { appendHarnessFragmentsToSystemPrompt } from '../../chat-runtime/harness/projection'
import type {
  CancelTurnInput,
  ChatRuntime,
  ProviderContext,
  ResumeChatSessionInput,
  ResumeInterruptedRunInput,
  ResumeInterruptedRunResult,
  RuntimeInterruptedRun,
  RuntimeLogger,
  RuntimeSession,
  ScanInterruptedRunsInput,
  StartChatSessionInput,
  SteerTurnInput,
  StreamTurnInput,
  TokenUsage,
} from '../../chat-runtime/runtime-provider-types'
import { ProviderErrors, ProviderRuntimeError, requireRuntimeProviderTargetProfile } from '../../chat-runtime/runtime-provider-types'
import { readTrustedSorbetProviderConfig } from './config'
import {
  closeSorbetBridgeState,
  createSorbetBridgeState,
  mapSorbetLiveEventToChunks,
} from './event-to-chunk-mapper'
import { projectSorbetUserPrompt } from './input-projector'
import { createSorbetMcpTools } from './mcp-tools'
import {
  SORBET_RUNTIME_CAPABILITIES,
  SORBET_RUNTIME_KIND,
  SORBET_RUNTIME_METADATA,
} from './metadata'
import {
  createSorbetModelRuntime,
  projectSorbetThinkingEffort,
  resolveSorbetConnection,
  resolveSorbetRuntimeRegistryModel,
  selectSorbetThinkingLevel,
} from './model-registry-bridge'
import {
  projectSorbetRunTranscriptChunks,
  readSorbetRunFacts,
  readSorbetRunUsage,
  scanSorbetInterruptedRuns,
} from './run-recovery'
import { resolveSorbetRuntimeContext, resolveSorbetUnitFilePath } from './runtime-context'
import { projectSorbetModelSnapshot } from './state-projector'

interface SorbetSessionEntry {
  fingerprint: string
  session: SorbetSession
  close: () => Promise<void>
}

interface SorbetTurnEnvironment {
  apiKey: string | null
  credentialRef: string | null
  fingerprint: string
  model: string
  modelRuntime: ReturnType<typeof createSorbetModelRuntime>
  sessionId: string
  systemPrompt: string
  thinkingLevel?: Parameters<SorbetSession['setThinkingLevel']>[0]
  workspaceId?: string | null
  workspaceRoot: string
}

type SorbetSessionFactory = (input: {
  chatSessionId: string
  modelRuntime: ReturnType<typeof createSorbetModelRuntime>
  systemPrompt: string
  thinkingLevel?: Parameters<SorbetSession['setThinkingLevel']>[0]
  tools: readonly DiscoverableTool[]
  fingerprint: string
}) => Promise<SorbetSessionEntry>

interface SorbetToolResources {
  tools: DiscoverableTool[]
  close: () => Promise<void>
}

export function createSorbetProvider(ctx: ProviderContext): ChatRuntime {
  return new SorbetProvider(ctx)
}

export class SorbetProvider implements ChatRuntime {
  readonly runtimeKind = SORBET_RUNTIME_KIND
  readonly metadata = SORBET_RUNTIME_METADATA
  readonly capabilities = SORBET_RUNTIME_CAPABILITIES
  readonly recovery = 'adoptable' as const

  private readonly activeTurns = new Map<string, {
    abort: () => Promise<void>
    steer: (prompt: string) => Promise<'run.accepted' | 'run.input.accepted' | 'placed'>
  }>()

  private readonly sessionEntries = new Map<string, Promise<SorbetSessionEntry>>()
  private _lastUsage: TokenUsage | null = null
  private _lastModelId: string | null = null

  constructor(
    private readonly deps: ProviderContext,
    private readonly sessionFactory: SorbetSessionFactory = openSorbetSession,
  ) {}

  get lastUsage(): TokenUsage | null {
    return this._lastUsage
  }

  get lastModelId(): string | null {
    return this._lastModelId
  }

  async startChatSession(input: StartChatSessionInput): Promise<RuntimeSession> {
    const profile = requireRuntimeProviderTargetProfile(input.profile, this.runtimeKind)
    const config = readTrustedSorbetProviderConfig(profile.configJson)
    const currentModelId = input.modelId ?? config.model
    return {
      id: input.chatSessionId,
      chatSessionId: input.chatSessionId,
      providerTargetId: profile.providerTargetId,
      runtimeKind: SORBET_RUNTIME_KIND,
      providerSessionId: input.chatSessionId,
      providerStateSnapshot: JSON.stringify({
        models: { currentModelId },
      }),
    }
  }

  async resumeChatSession(input: ResumeChatSessionInput): Promise<RuntimeSession> {
    if (!input.modelId) {
      return input.runtimeSession
    }
    return {
      ...input.runtimeSession,
      providerStateSnapshot: projectSorbetModelSnapshot(input.runtimeSession.providerStateSnapshot, input.modelId),
    }
  }

  async* streamTurn(input: StreamTurnInput): AsyncGenerator<UIMessageChunk, void, void> {
    const userPrompt = projectSorbetUserPrompt(input.message)
    const environment = await this.prepareTurnEnvironment({
      chatSessionId: input.runtimeSession.chatSessionId,
      profile: input.profile,
      modelId: input.modelId,
      workspaceId: input.workspaceId,
      workspacePath: input.workspacePath,
      systemPrompt: appendHarnessFragmentsToSystemPrompt(input.systemPrompt, input.harness),
      thinkingEffort: input.providerOptions?.thinkingEffort,
    })
    const { sessionId, model } = environment
    const sessionEntry = await this.openSessionForEnvironment(environment)

    const run = await sessionEntry.session.start({
      prompt: userPrompt,
      idempotencyKey: input.runId,
    })

    let aborted = false
    this.activeTurns.set(sessionId, {
      abort: async () => {
        aborted = true
        await run.abort('Cancelled by Cradle')
      },
      steer: async (prompt) => {
        const receipt = await run.steer(prompt, { kind: 'cradle.steer' })
        return readSorbetSteerPlacement(receipt)
      },
    })
    this._lastUsage = null
    this._lastModelId = model

    const bridgeState = createSorbetBridgeState()
    const stepUsages: TokenUsage[] = []

    try {
      for await (const event of run.liveEvents()) {
        if (aborted) {
          break
        }
        captureLiveUsage(event, stepUsages)
        const chunks = mapSorbetLiveEventToChunks(event, bridgeState)
        for (const chunk of chunks) {
          yield chunk
        }
      }

      for (const chunk of closeSorbetBridgeState(bridgeState)) {
        yield chunk
      }

      const outcome = await run.result()
      if (outcome.kind === 'failed') {
        throw new Error(outcome.error.message)
      }
      if (outcome.kind === 'cancelled' && !aborted) {
        throw new Error(outcome.reason || 'Sorbet run was cancelled')
      }
    }
    finally {
      const usage = sumSorbetStepUsages(stepUsages)
      this._lastUsage = usage
      input.reportTurnResult?.({
        modelId: model,
        usage,
        stepUsages: stepUsages.map((stepUsage, index) => ({
          stepNumber: index,
          stepType: index === 0 ? 'initial' : 'tool-result',
          modelId: model,
          usage: stepUsage,
        })),
      })
      this.activeTurns.delete(sessionId)
    }
  }

  async cancelTurn(input: CancelTurnInput): Promise<void> {
    const sessionId = input.runtimeSession.chatSessionId
    const activeTurn = this.activeTurns.get(sessionId)
    if (activeTurn) {
      await activeTurn.abort()
      this.activeTurns.delete(sessionId)
    }
  }

  async scanInterruptedRuns(input: ScanInterruptedRunsInput): Promise<RuntimeInterruptedRun[]> {
    const environment = await this.prepareTurnEnvironment({
      chatSessionId: input.runtimeSession.chatSessionId,
      profile: input.profile,
      modelId: input.modelId,
      workspaceId: input.workspaceId,
      workspacePath: input.workspacePath,
    })
    const sessionEntry = await this.openSessionForEnvironment(environment)
    const scans = await scanSorbetInterruptedRuns(sessionEntry.session)
    const out: RuntimeInterruptedRun[] = []
    for (const scan of scans) {
      const view = await sessionEntry.session.snapshot(scan.sorbetRunId)
      out.push({
        runId: scan.runId,
        state: view.status === 'parked' ? 'parked' : 'interrupted',
        resumedAttempts: scan.resumedAttempts,
      })
    }
    return out
  }

  async* resumeInterruptedRun(
    input: ResumeInterruptedRunInput,
  ): AsyncGenerator<UIMessageChunk, ResumeInterruptedRunResult, void> {
    const environment = await this.prepareTurnEnvironment({
      chatSessionId: input.runtimeSession.chatSessionId,
      profile: input.profile,
      modelId: input.modelId,
      workspaceId: input.workspaceId,
      workspacePath: input.workspacePath,
      systemPrompt: input.systemPrompt,
    })
    const { sessionId } = environment
    const sessionEntry = await this.openSessionForEnvironment(environment)
    const scans = await scanSorbetInterruptedRuns(sessionEntry.session)
    const scan = scans.find(candidate => candidate.runId === input.runId)
    if (!scan) {
      return {
        outcome: 'failed',
        errorText: 'No interrupted Sorbet run matches this Cradle run id; falling back to interruption finalization.',
        transcriptParts: [],
        provenance: {
          runtimeKind: SORBET_RUNTIME_KIND,
          resumedAttempts: 0,
          recoveredAt: Date.now(),
        },
      }
    }

    const run = await sessionEntry.session.resumeInterruptedRun(scan.sorbetRunId)
    let aborted = false
    this.activeTurns.set(sessionId, {
      abort: async () => {
        aborted = true
        await run.abort('Cancelled by Cradle')
      },
      steer: async (prompt) => {
        const receipt = await run.steer(prompt, { kind: 'cradle.steer' })
        return readSorbetSteerPlacement(receipt)
      },
    })

    const bridgeState = createSorbetBridgeState()
    try {
      for await (const event of run.liveEvents()) {
        if (aborted) {
          break
        }
        for (const chunk of mapSorbetLiveEventToChunks(event, bridgeState)) {
          yield chunk
        }
      }
      for (const chunk of closeSorbetBridgeState(bridgeState)) {
        yield chunk
      }
    }
    finally {
      this.activeTurns.delete(sessionId)
    }

    const terminal = await run.result()
    // The journal is authoritative: usage totals and transcript parts are read
    // from committed facts, never from the live stream, so pre-crash and
    // post-resume content merge exactly once.
    const runFacts = await readSorbetRunFacts(sessionEntry.session, scan.sorbetRunId)
    const stepUsages = readSorbetRunUsage(runFacts)
    const entries = await sessionEntry.session.conversationEntries()
    const projection = createUIMessageStreamState()
    const message: UIMessage = { id: `recovery-${input.runId}`, role: 'assistant', parts: [] }
    for (const chunk of projectSorbetRunTranscriptChunks(entries, scan.sorbetRunId)) {
      applyUIMessageChunk({ message, state: projection }, chunk)
    }
    finalizeUIMessageStreamState({ message, state: projection })

    const usage = sumSorbetStepUsages(stepUsages)
    const provenance = {
      runtimeKind: SORBET_RUNTIME_KIND,
      resumedAttempts: scan.resumedAttempts + 1,
      recoveredAt: Date.now(),
    } as const

    if (terminal.kind === 'failed') {
      return {
        outcome: 'failed',
        errorText: terminal.error.message,
        transcriptParts: message.parts,
        usage,
        stepUsages: stepUsages.map((stepUsage, index) => ({
          stepNumber: index,
          stepType: index === 0 ? 'initial' : 'tool-result',
          modelId: environment.model,
          usage: stepUsage,
        })),
        provenance,
      }
    }
    if (terminal.kind === 'cancelled') {
      return {
        outcome: 'cancelled',
        errorText: terminal.reason || null,
        transcriptParts: message.parts,
        usage,
        stepUsages: stepUsages.map((stepUsage, index) => ({
          stepNumber: index,
          stepType: index === 0 ? 'initial' : 'tool-result',
          modelId: environment.model,
          usage: stepUsage,
        })),
        provenance,
      }
    }
    return {
      outcome: 'completed',
      transcriptParts: message.parts,
      usage,
      stepUsages: stepUsages.map((stepUsage, index) => ({
        stepNumber: index,
        stepType: index === 0 ? 'initial' : 'tool-result',
        modelId: environment.model,
        usage: stepUsage,
      })),
      provenance,
    }
  }

  async steerTurn(input: SteerTurnInput): Promise<void> {
    const sessionId = input.runtimeSession.chatSessionId
    const activeTurn = this.activeTurns.get(sessionId)
    if (!activeTurn) {
      throw new ProviderRuntimeError(
        ProviderErrors.sessionNotFound(this.runtimeKind, sessionId),
      )
    }
    const prompt = projectSorbetUserPrompt(input.message)
    const placement = await activeTurn.steer(prompt)
    if (placement === 'run.accepted') {
      throw new ProviderRuntimeError(
        ProviderErrors.requestFailed(
          this.runtimeKind,
          'steerTurn',
          'Sorbet placed the steer in a successor run; the active run had already finished',
        ),
      )
    }
  }

  async dispose(): Promise<void> {
    const entries = [...this.sessionEntries.values()]
    this.sessionEntries.clear()
    await Promise.allSettled(entries.map(async (entryPromise) => {
      const entry = await entryPromise
      await entry.close()
    }))
  }

  private async getOrCreateSessionEntry(
    chatSessionId: string,
    fingerprint: string,
    create: () => Promise<SorbetSessionEntry>,
  ): Promise<SorbetSessionEntry> {
    const existingPromise = this.sessionEntries.get(chatSessionId)
    if (existingPromise) {
      const existing = await existingPromise
      if (existing.fingerprint === fingerprint) {
        return existing
      }
      this.sessionEntries.delete(chatSessionId)
      await existing.close().catch((error) => {
        this.deps.logger?.warn('failed to close stale Sorbet session before reopening', {
          chatSessionId,
          error: error instanceof Error ? error.message : String(error),
        })
      })
    }

    const created = create().catch((error) => {
      this.sessionEntries.delete(chatSessionId)
      throw error
    })
    this.sessionEntries.set(chatSessionId, created)
    return created
  }

  private async prepareTurnEnvironment(input: {
    chatSessionId: string
    profile: Parameters<typeof requireRuntimeProviderTargetProfile>[0]
    modelId?: string | null
    workspaceId?: string | null
    workspacePath?: string
    systemPrompt?: string
    thinkingEffort?: Parameters<typeof projectSorbetThinkingEffort>[0]
  }): Promise<SorbetTurnEnvironment> {
    const profile = requireRuntimeProviderTargetProfile(input.profile, this.runtimeKind)
    const config = readTrustedSorbetProviderConfig(profile.configJson)
    const connection = resolveSorbetConnection({
      config,
      profileProviderKind: profile.providerKind ?? 'universal',
      rawConfigJson: profile.configJson,
    })
    const model = input.modelId ?? config.model
    if (!model) {
      throw new Error('Sorbet provider requires a configured model')
    }
    const runtimeRegistryModel = await resolveSorbetRuntimeRegistryModel(model)
    const thinkingLevel = selectSorbetThinkingLevel(
      model,
      projectSorbetThinkingEffort(input.thinkingEffort, config.thinkingLevel),
      runtimeRegistryModel,
    )
    const apiKey = resolveSorbetApiKey(config.apiKey, profile.credentialRef ?? null, connection.provider, this.deps)
    const modelRuntime = createSorbetModelRuntime({
      api: connection.api,
      apiKey,
      baseUrl: connection.baseUrl,
      config,
      modelId: model,
      provider: connection.provider,
      registryModel: runtimeRegistryModel,
    })
    const systemPrompt = input.systemPrompt ?? 'You are Sorbet, a helpful system assistant.'
    const sessionId = input.chatSessionId
    const runtimeContext = resolveSorbetRuntimeContext()
    const workspaceRoot = input.workspacePath ?? runtimeContext.workspaceRoot
    const fingerprint = JSON.stringify({
      api: connection.api,
      baseUrl: connection.baseUrl,
      provider: connection.provider,
      model,
      systemPrompt,
      workspaceRoot,
      workspaceId: input.workspaceId ?? null,
      headers: config.headers,
      compat: config.compat,
      credential: fingerprintSorbetCredential(apiKey, profile.credentialRef ?? null),
    })
    return {
      apiKey,
      credentialRef: profile.credentialRef ?? null,
      fingerprint,
      model,
      modelRuntime,
      sessionId,
      systemPrompt,
      thinkingLevel,
      workspaceId: input.workspaceId,
      workspaceRoot,
    }
  }

  private async openSessionForEnvironment(environment: SorbetTurnEnvironment): Promise<SorbetSessionEntry> {
    const sessionEntry = await this.getOrCreateSessionEntry(environment.sessionId, environment.fingerprint, async () => {
      const tools = await createSorbetToolResources({
        chatSessionId: environment.sessionId,
        workspaceId: environment.workspaceId,
        workspaceRoot: environment.workspaceRoot,
        logger: this.deps.logger,
      })
      try {
        const entry = await this.sessionFactory({
          chatSessionId: environment.sessionId,
          modelRuntime: environment.modelRuntime,
          systemPrompt: environment.systemPrompt,
          thinkingLevel: environment.thinkingLevel,
          tools: tools.tools,
          fingerprint: environment.fingerprint,
        })
        return {
          ...entry,
          close: async () => {
            const results = await Promise.allSettled([
              entry.close(),
              tools.close(),
            ])
            const failure = results.find((result): result is PromiseRejectedResult => result.status === 'rejected')
            if (failure) {
              throw failure.reason
            }
          },
        }
      }
      catch (error) {
        await tools.close().catch(() => {})
        throw error
      }
    })
    if (environment.thinkingLevel !== undefined) {
      sessionEntry.session.setThinkingLevel(environment.thinkingLevel)
    }
    return sessionEntry
  }
}

/**
 * A steer durably placed inside the live run reports `run.input.accepted`
 * (or the non-journal `PlacedRunInput` shape). Anything that became its own
 * `run.accepted` fact landed in a successor run, which Cradle's live-steer
 * contract cannot stream — the caller must treat that as a rejection.
 */
function readSorbetSteerPlacement(
  receipt: Awaited<ReturnType<SorbetRun['steer']>>,
): 'run.accepted' | 'run.input.accepted' | 'placed' {
  return 'kind' in receipt ? receipt.kind as 'run.accepted' | 'run.input.accepted' : 'placed'
}

function captureLiveUsage(event: RunLiveEvent, stepUsages: TokenUsage[]): void {
  if (event.type !== 'model.usage') {
    return
  }
  stepUsages.push({
    promptTokens: event.usage.input,
    completionTokens: event.usage.output,
    totalTokens: event.usage.totalTokens,
    ...(event.usage.cacheRead > 0 ? { cachedInputTokens: event.usage.cacheRead } : {}),
    ...(event.usage.cacheWrite > 0 ? { cacheWriteInputTokens: event.usage.cacheWrite } : {}),
    ...(event.usage.reasoning ? { reasoningOutputTokens: event.usage.reasoning } : {}),
  })
}

function sumSorbetStepUsages(stepUsages: TokenUsage[]): TokenUsage | null {
  if (stepUsages.length === 0) {
    return null
  }
  const total: TokenUsage = {
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
  }
  for (const usage of stepUsages) {
    total.promptTokens += usage.promptTokens
    total.completionTokens += usage.completionTokens
    total.totalTokens += usage.totalTokens
    if (usage.cachedInputTokens) {
      total.cachedInputTokens = (total.cachedInputTokens ?? 0) + usage.cachedInputTokens
    }
    if (usage.cacheWriteInputTokens) {
      total.cacheWriteInputTokens = (total.cacheWriteInputTokens ?? 0) + usage.cacheWriteInputTokens
    }
    if (usage.reasoningOutputTokens) {
      total.reasoningOutputTokens = (total.reasoningOutputTokens ?? 0) + usage.reasoningOutputTokens
    }
  }
  return total
}

/**
 * Credentials must invalidate the cached Sorbet session when they rotate, but
 * the fingerprint is kept in process memory only and never persists the secret
 * itself. The hash mixes in the credential reference so two stores returning
 * the same key material still reopen independently.
 */
function fingerprintSorbetCredential(apiKey: string | null, credentialRef: string | null): string | null {
  if (!apiKey && !credentialRef) {
    return null
  }
  return createHash('sha256')
    .update(credentialRef ?? '')
    .update('\0')
    .update(apiKey ?? '')
    .digest('hex')
}

async function createSorbetToolResources(input: {
  chatSessionId: string
  workspaceId?: string | null
  workspaceRoot: string
  logger?: RuntimeLogger
}): Promise<SorbetToolResources> {
  const mcpTools = await createSorbetMcpTools(
    getRegisteredMcpServers({ chatSessionId: input.chatSessionId }),
    input.logger,
  )
  const environment = new NodeExecutionEnv({
    cwd: input.workspaceRoot,
    shellEnv: {
      ...process.env,
      CRADLE_CHAT_SESSION_ID: input.chatSessionId,
      ...(input.workspaceId ? { CRADLE_WORKSPACE_ID: input.workspaceId } : {}),
    },
  })
  const commandsRootDir = path.join(
    resolveSorbetRuntimeContext().dataDir,
    'sorbet-commands',
    encodeURIComponent(input.chatSessionId),
  )
  const outputDirectory = path.join(commandsRootDir, 'output')
  await mkdir(outputDirectory, { recursive: true })
  const commandTasks = new CommandTasks({
    outputDirectory,
    store: new FileCommandStore(path.join(commandsRootDir, 'commands.json')),
  })
  // Reparented records from a previous process owner settle as `unknown`;
  // Sorbet never re-executes them, which matches Cradle's crash semantics.
  await commandTasks.recover()
  const tools: DiscoverableTool[] = [
    createReadTool(environment),
    createWriteTool(environment),
    createEditTool(environment),
    createBashTool(environment, commandTasks),
    ...mcpTools.tools,
  ]
  return {
    tools,
    close: async () => {
      // Host shutdown retires managed work: Sorbet owns cancellation of
      // still-running background commands rather than leaking orphaned
      // processes into the workspace.
      await commandTasks.close().catch((error) => {
        input.logger?.warn('failed to close Sorbet command tasks', {
          error: error instanceof Error ? error.message : String(error),
        })
      })
      const results = await Promise.allSettled([
        mcpTools.close(),
        environment.cleanup(),
      ])
      const failure = results.find((result): result is PromiseRejectedResult => result.status === 'rejected')
      if (failure) {
        throw failure.reason
      }
    },
  }
}

async function openSorbetSession(input: Parameters<SorbetSessionFactory>[0]): Promise<SorbetSessionEntry> {
  const runtimeContext = resolveSorbetRuntimeContext()
  const unitFilePath = resolveSorbetUnitFilePath(runtimeContext.sessionsRootDir, input.chatSessionId)
  const store = new JsonlUnitStore({
    filePath: unitFilePath,
    unitId: input.chatSessionId,
  })
  const unit = await UnitRuntime.open({
    store,
    preloadRoot: true,
    resume: 'manual',
  })
  let session: SorbetSession
  try {
    const { SorbetSession: DurableSorbetSession } = await import('@sorbetai/durable/pi')
    session = await DurableSorbetSession.open({
      sessionId: input.chatSessionId,
      unit,
      models: input.modelRuntime.models,
      model: input.modelRuntime.model,
      thinkingLevel: input.thinkingLevel,
      // Explicit guardrail per the recovery contract: bounded committed resumes,
      // then the run parks for a human decision instead of looping forever.
      resumeAttemptLimit: 3,
      toolPermissionPolicy: {
        fallback: { access: 'allow', approval: 'not-required' },
        tools: {},
        rules: [],
      },
      tools: input.tools,
      contextSources: [{
        sourceId: 'cradle.system',
        kind: 'instructions',
        lifecycle: 'session',
        channel: 'system',
        content: input.systemPrompt,
        provenance: {
          origin: 'host',
          label: 'System instructions',
        },
      }],
    })
  }
  catch (error) {
    await unit.close().catch(() => {})
    throw error
  }

  return {
    fingerprint: input.fingerprint,
    session,
    close: async () => {
      // The session must release its run/model resources before the unit drains
      // its commit line; closing them concurrently can race journal finalization.
      // Both closes still run even when the session close fails.
      let sessionError: unknown
      try {
        await session.close()
      }
      catch (error) {
        sessionError = error
      }
      try {
        await unit.close()
      }
      catch (error) {
        if (sessionError) {
          throw new AggregateError([sessionError, error], 'failed to close Sorbet session and unit')
        }
        throw error
      }
      if (sessionError) {
        throw sessionError
      }
    },
  }
}

function resolveSorbetApiKey(
  configApiKey: string | null,
  credentialRef: string | null,
  provider: string,
  deps: ProviderContext,
): string | null {
  if (credentialRef) {
    return deps.readSecret(credentialRef)
  }
  if (configApiKey) {
    return configApiKey
  }
  const envVar = provider === 'anthropic' ? 'ANTHROPIC_API_KEY' : 'OPENAI_API_KEY'
  return process.env[envVar] ?? null
}
