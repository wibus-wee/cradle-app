import type { UIMessage } from 'ai'

import type {
  ProviderThreadTurn,
  RuntimeCrewAgentItem,
  RuntimeCrewCallItem,
  RuntimeCrewUiSlotState,
  RuntimeProgressItem,
} from '../../chat-runtime/runtime-provider-types'
import type { GetApiV1SessionsBySessionIdAgentsByAgentIdTurnsResponses } from './protocol/rest/types.gen'
import { buildKimiToolInput, buildKimiToolOutput } from './tools/mapper'
import type { KimiTask } from './websocket/client'

export type KimiTurnsData = Extract<
  GetApiV1SessionsBySessionIdAgentsByAgentIdTurnsResponses[200],
  { code: 0 }
>['data']

export type KimiTranscriptTurn = KimiTurnsData['turns'][number]
type KimiTurnItem = KimiTranscriptTurn['items'][number]
type KimiToolCallTurnItem = Extract<KimiTurnItem, { type: 'tool_call' }>

export interface KimiTranscriptTurnProjection {
  turns: ProviderThreadTurn[]
  messages: UIMessage[]
  nextCursor: string | null
}

export function projectKimiTranscriptTurns(data: KimiTurnsData): KimiTranscriptTurnProjection {
  return {
    turns: data.turns.map(projectKimiTranscriptTurn),
    messages: data.turns.flatMap(projectKimiTranscriptMessages),
    nextCursor: data.has_more ? String(data.turns.at(-1)?.ordinal ?? '') || null : null,
  }
}

export function readKimiTranscriptTurnSequence(turnId: string): number | null {
  const normalized = turnId.startsWith('t') ? turnId.slice(1) : turnId
  const sequence = Number(normalized)
  return Number.isFinite(sequence) ? sequence : null
}

export function projectKimiTaskCrewState(
  tasks: KimiTask[],
  threadId: string,
  updatedAt: number,
  agentMetadataById: ReadonlyMap<string, { model?: string, thinking?: string }> = new Map(),
): RuntimeCrewUiSlotState | null {
  const subagentTasks = tasks.filter(task => task.kind === 'subagent')
  const calls = subagentTasks.map(task => projectKimiCrewCall(task, threadId, agentMetadataById))
  const agents = subagentTasks
    .filter(task => task.child_agent_id)
    .map(task => projectKimiCrewAgent(task.child_agent_id!, task))
  if (agents.length === 0 && calls.length === 0) {
    return null
  }
  return {
    kind: 'crew',
    slotId: 'kimi:crew',
    threadId,
    activeCount: calls.filter(call => call.status === 'running').length,
    completedCount: calls.filter(call => call.status === 'completed').length,
    failedCount: calls.filter(call => call.status === 'failed').length,
    recentItems: calls.map(call => ({
      id: call.id,
      type: 'subagent',
      label: call.prompt ?? call.tool,
      status: call.status,
      startedAt: call.startedAt,
      completedAt: call.completedAt,
    })),
    agents: dedupeKimiCrewAgents(agents),
    collaborationModeCount: 0,
    collaborationModes: [],
    calls,
    updatedAt,
  }
}

export function projectKimiTaskProgressItems(tasks: KimiTask[]): RuntimeProgressItem[] {
  return tasks.map(task => ({
    id: task.task_id,
    label: task.description ?? task.command ?? task.result_summary ?? `${task.kind} task`,
    status: task.status === 'running'
        ? 'inProgress'
      : task.outcome === 'completed'
        ? 'completed'
        : task.status === 'ended'
          ? 'completed'
          : 'pending',
    sourceStatus: task.outcome ?? task.status,
    action: task.status === 'running' ? { id: 'cancel', label: 'Cancel task' } : null,
  }))
}

function projectKimiTranscriptTurn(turn: KimiTranscriptTurn): ProviderThreadTurn {
  return {
    id: turn.turn_id,
    status: turn.status === 'running'
      ? 'running'
      : turn.outcome === 'completed'
        ? 'completed'
        : turn.outcome === 'interrupted'
          ? 'cancelled'
          : 'failed',
    startedAt: parseTimestamp(typeof turn.started_at === 'string' ? turn.started_at : undefined),
    completedAt: parseTimestamp(typeof turn.ended_at === 'string' ? turn.ended_at : undefined),
    durationMs: turn.duration_ms ?? null,
    itemsView: 'full',
    items: [turn],
  }
}

function projectKimiTranscriptMessages(turn: KimiTranscriptTurn): UIMessage[] {
  const userParts: UIMessage['parts'] = []
  const assistantParts: UIMessage['parts'] = []
  for (const item of turn.items) {
    switch (item.type) {
      case 'user_message':
        userParts.push({ type: 'text', text: item.text })
        break
      case 'assistant_message':
        assistantParts.push({ type: 'text', text: item.text })
        break
      case 'reasoning':
        assistantParts.push({ type: 'reasoning', text: item.text })
        break
      case 'tool_call':
        assistantParts.push(projectKimiTranscriptToolItem(item))
        break
      case 'notification':
        assistantParts.push({ type: 'text', text: item.title })
        break
    }
  }
  return [
    ...(userParts.length > 0
      ? [{ id: `${turn.turn_id}:user`, role: 'user' as const, parts: userParts }]
      : []),
    ...(assistantParts.length > 0
      ? [{ id: `${turn.turn_id}:assistant`, role: 'assistant' as const, parts: assistantParts }]
      : []),
  ]
}

function projectKimiTranscriptToolItem(item: KimiToolCallTurnItem): UIMessage['parts'][number] {
  const input = buildKimiToolInput(item.name, item.input ?? item.input_text)
  if (item.status === 'ended' && (item.outcome === 'failed' || item.error)) {
    return {
      type: 'dynamic-tool',
      toolCallId: item.item_id,
      toolName: item.name,
      state: 'output-error',
      input,
      errorText: item.error ?? 'Kimi tool call failed.',
    }
  }
  if (item.status === 'running' && item.output === undefined) {
    return {
      type: 'dynamic-tool',
      toolCallId: item.item_id,
      toolName: item.name,
      state: 'input-available',
      input,
    }
  }
  return {
    type: 'dynamic-tool',
    toolCallId: item.item_id,
    toolName: item.name,
    state: 'output-available',
    input,
    output: buildKimiToolOutput(item.name, item.input ?? item.input_text, item.output),
  }
}

function projectKimiCrewCall(
  task: KimiTask,
  senderThreadId: string,
  agentMetadataById: ReadonlyMap<string, { model?: string, thinking?: string }>,
): RuntimeCrewCallItem {
  const metadata = task.child_agent_id ? agentMetadataById.get(task.child_agent_id) : undefined
  return {
    id: task.task_id,
    tool: 'subagent',
    status: mapKimiTaskStatus(task),
    senderThreadId,
    receiverThreadIds: task.child_agent_id ? [task.child_agent_id] : [],
    prompt: task.description ?? task.result_summary ?? null,
    model: metadata?.model ?? task.model ?? null,
    reasoningEffort: metadata?.thinking ?? task.thinking ?? null,
    agents: task.child_agent_id ? [projectKimiCrewAgent(task.child_agent_id, task)] : [],
    retry: null,
    startedAt: parseTimestamp(typeof task.started_at === 'string' ? task.started_at : undefined),
    completedAt: parseTimestamp(typeof task.ended_at === 'string' ? task.ended_at : undefined),
  }
}

function projectKimiCrewAgent(agentId: string, task: KimiTask | null): RuntimeCrewAgentItem {
  return {
    threadId: agentId,
    status: task ? mapKimiTaskStatus(task) : 'running',
    message: task?.description ?? task?.result_summary ?? null,
    name: null,
    preview: task?.description ?? task?.result_summary ?? null,
    modelProvider: null,
    agentNickname: null,
    agentRole: null,
  }
}

function dedupeKimiCrewAgents(agents: RuntimeCrewAgentItem[]): RuntimeCrewAgentItem[] {
  const seen = new Set<string>()
  return agents.filter((agent) => {
    if (seen.has(agent.threadId)) {
      return false
    }
    seen.add(agent.threadId)
    return true
  })
}

function mapKimiTaskStatus(task: KimiTask): RuntimeCrewCallItem['status'] {
  if (task.status === 'running') {
    return 'running'
  }
  return task.outcome === 'completed' ? 'completed' : 'failed'
}

function parseTimestamp(value: string | undefined): number | null {
  if (!value) {
    return null
  }
  const timestamp = Date.parse(value)
  return Number.isFinite(timestamp) ? timestamp : null
}
