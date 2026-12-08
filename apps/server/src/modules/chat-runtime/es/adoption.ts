import { backendRuns } from '@cradle/db'
import type { UIMessage } from 'ai'
import { eq } from 'drizzle-orm'

import { currentUnixSeconds } from '../../../helpers/time'
import { db } from '../../../infra'
import { createChildLogger } from '../../../logging/logger'
import { getRuntimeRegistry } from '../chat-runtime-provider-registry'
import { resolveSessionSystemPrompt } from '../harness/turn-context'
import {
  createFinalMessageProjectionState,
  flushFinalMessageProjection,
  projectFinalMessageChunk,
} from '../run/final-message-projection'
import { insertRuntimeStepUsages, insertRunUsage } from '../run/usage'
import type { RuntimeSession } from '../runtime-provider-types'
import { getSessionRunContext } from '../runtime-session-context'
import { upsertRunStreamCheckpoint } from '../stream/checkpoint-store'
import { commitAdoptedRunTerminal, finalizeInterruptedRun } from './recovery'

const logger = createChildLogger({ module: 'chat-runtime.adoption' })
const CHECKPOINT_CHUNK_INTERVAL = 25

export interface ProviderRunAdoptionResult {
  scannedSessions: number
  adoptedRuns: number
  declinedRuns: number
}

/**
 * Adopt durable provider runs that survived the previous server process. Runs
 * serially and must finish before {@link finalizeInterruptedRun} sweeps what
 * remains: adoption is the reprieve, finalization is the default sentence.
 *
 * Safety invariants:
 * - only runs whose fence is still `streaming` are eligible — user-cancelled
 *   or already-terminal runs are never touched;
 * - parked provider runs are finalized, never force-resumed;
 * - a failed adoption finalizes the run immediately: exactly one resume
 *   attempt per run, ever. This is deliberate over retrying on the next boot —
 *   resume crashes in practice mean corrupted journals or broken provider
 *   state, which are deterministic, and a streaming-forever zombie is worse
 *   than an honestly interrupted turn.
 */
export async function adoptInterruptedProviderRuns(): Promise<ProviderRunAdoptionResult> {
  const result: ProviderRunAdoptionResult = { scannedSessions: 0, adoptedRuns: 0, declinedRuns: 0 }
  const streamingRuns = db()
    .select()
    .from(backendRuns)
    .where(eq(backendRuns.status, 'streaming'))
    .orderBy(backendRuns.startedAt, backendRuns.id)
    .all()
  if (streamingRuns.length === 0) {
    return result
  }

  const scannedSessions = new Set<string>()
  for (const run of streamingRuns) {
    // Re-read per iteration: a previous adoption or finalization in this loop
    // may already have settled the fence.
    const current = db().select().from(backendRuns).where(eq(backendRuns.id, run.id)).get()
    if (!current || current.status !== 'streaming') {
      continue
    }
    try {
      const outcome = await adoptOneRun(current.chatSessionId, current.id, scannedSessions)
      if (outcome === 'adopted') {
        result.adoptedRuns += 1
      }
      else if (outcome === 'declined') {
        result.declinedRuns += 1
      }
    }
    catch (error) {
      result.declinedRuns += 1
      logger.warn('provider run adoption crashed; falling back to interruption finalization', {
        runId: run.id,
        sessionId: run.chatSessionId,
        error: error instanceof Error ? error.message : String(error),
      })
      await finalizeInterruptedRun(run.chatSessionId, run.id).catch(() => {})
    }
  }
  result.scannedSessions = scannedSessions.size
  return result
}

type AdoptionOutcome = 'adopted' | 'declined' | 'skipped'

async function adoptOneRun(
  sessionId: string,
  runId: string,
  scannedSessions: Set<string>,
): Promise<AdoptionOutcome> {
  const context = getSessionRunContext(sessionId)
  if (!context) {
    return 'skipped'
  }
  const runtimeKind = context.session.runtimeKind ?? 'standard'
  const runtime = await getRuntimeRegistry().require(runtimeKind)
  if (!runtime?.recovery || !runtime.scanInterruptedRuns || !runtime.resumeInterruptedRun) {
    return 'skipped'
  }

  const runtimeSession: RuntimeSession = {
    id: sessionId,
    chatSessionId: sessionId,
    providerTargetId: context.profile?.providerTargetId ?? null,
    runtimeKind,
    providerSessionId: sessionId,
    providerStateSnapshot: null,
  }

  scannedSessions.add(sessionId)
  const matches = await runtime.scanInterruptedRuns({
    runtimeSession,
    profile: context.profile,
    workspaceId: context.session.workspaceId,
    workspacePath: context.workspacePath || undefined,
    agentId: context.session.agentId,
    modelId: context.effectiveModelId,
  })

  const match = matches.find(candidate => candidate.runId === runId)
  if (!match) {
    // The provider journal does not know this run (or already settled it):
    // not an adoption case, leave it to the normal interrupted finalization.
    return 'skipped'
  }
  if (match.state === 'parked') {
    // Parking is the provider's explicit refusal to keep retrying; Cradle
    // surfaces it as a failed turn rather than overriding the decision.
    await finalizeInterruptedRun(sessionId, runId)
    return 'declined'
  }

  const systemPrompt = resolveSessionSystemPrompt(context.session)
  const stream = runtime.resumeInterruptedRun({
    runId,
    runtimeSession,
    profile: context.profile,
    workspaceId: context.session.workspaceId,
    workspacePath: context.workspacePath || undefined,
    agentId: context.session.agentId,
    modelId: context.effectiveModelId,
    systemPrompt: systemPrompt ?? undefined,
  })

  const runRow = db().select().from(backendRuns).where(eq(backendRuns.id, runId)).get()
  const messageId = runRow?.messageId ?? null
  const finalMessage: UIMessage = {
    id: messageId ?? `adopted-${runId}`,
    role: 'assistant',
    parts: [],
  }
  const projection = createFinalMessageProjectionState()
  const target = { finalMessage, finalProjection: projection }

  let chunkSeq = 0
  let lastCheckpointAt = 0
  const iterator = stream[Symbol.asyncIterator]()
  try {
    while (true) {
      const next = await iterator.next()
      if (next.done) {
        const result = next.value
        flushFinalMessageProjection(target)
        await finalizeAdoptedRun({
          sessionId,
          runId,
          messageId,
          result,
        })
        return 'adopted'
      }
      chunkSeq += 1
      projectFinalMessageChunk(target, next.value)
      const now = Date.now()
      if (messageId && (chunkSeq % CHECKPOINT_CHUNK_INTERVAL === 0 || now - lastCheckpointAt > 2_000)) {
        lastCheckpointAt = now
        upsertRunStreamCheckpoint({
          runId,
          sessionId,
          messageId,
          messageJson: JSON.stringify(target.finalMessage),
          chunkSeq,
          updatedAt: currentUnixSeconds(),
        })
      }
    }
  }
  catch (error) {
    // Deterministic resume crashes must not loop: one attempt per boot, then
    // the run falls back to interrupted finalization.
    logger.warn('provider run resume failed; finalizing as interrupted', {
      runId,
      sessionId,
      error: error instanceof Error ? error.message : String(error),
    })
    await finalizeInterruptedRun(sessionId, runId)
    return 'declined'
  }
}

async function finalizeAdoptedRun(input: {
  sessionId: string
  runId: string
  messageId: string | null
  result: {
    outcome: 'completed' | 'failed' | 'cancelled'
    errorText?: string | null
    transcriptParts: UIMessage['parts']
    usage?: import('../runtime-provider-types').TokenUsage | null
    stepUsages?: import('../runtime-provider-types').RuntimeStepUsage[]
    provenance: { runtimeKind: string, resumedAttempts: number, recoveredAt: number }
  }
}): Promise<void> {
  const committed = await commitAdoptedRunTerminal(input.sessionId, input.runId, {
    outcome: input.result.outcome,
    errorText: input.result.errorText ?? null,
    transcriptParts: input.result.transcriptParts,
    provenance: input.result.provenance,
  })
  if (!committed) {
    return
  }
  const runRow = db().select().from(backendRuns).where(eq(backendRuns.id, input.runId)).get()
  if (input.result.usage) {
    insertRunUsage({
      runId: input.runId,
      sessionId: input.sessionId,
      messageId: input.messageId ?? runRow?.messageId ?? '',
      providerTargetId: null,
      modelId: input.result.stepUsages?.[0]?.modelId ?? null,
      usage: input.result.usage,
    })
  }
  if (input.result.stepUsages && input.result.stepUsages.length > 0) {
    insertRuntimeStepUsages({
      runId: input.runId,
      sessionId: input.sessionId,
      fallbackModelId: input.result.stepUsages[0]?.modelId ?? 'unknown',
      steps: input.result.stepUsages,
    })
  }
}
