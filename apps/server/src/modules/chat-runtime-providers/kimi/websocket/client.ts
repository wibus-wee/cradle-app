import { randomUUID } from 'node:crypto'

import WebSocket from 'ws'

export interface KimiAgentUsage {
  input_other: number
  output: number
  input_cache_read: number
  input_cache_creation: number
}

export interface KimiTurnError {
  code: string
  message: string
  name?: string
  provider_error_code?: string
  request_id?: string
  retryable?: boolean
  status_code?: number
}

export interface KimiTurnRetry {
  attempt: number
  delay_ms?: number
  error?: { message: string, name: string, status_code?: number }
  max_attempts?: number
  next_attempt_at?: string
}

export interface KimiTurnStep {
  index: number
  outcome?: 'completed' | 'interrupted' | 'failed'
  started_at: unknown
  ended_at?: unknown
  finish_reason?: string
  usage?: KimiAgentUsage
}

export type KimiTurnEndReason = 'user_cancelled' | 'aborted' | 'max_steps' | 'error' | 'filtered' | 'blocked'

export interface KimiTurn {
  turn_id: string
  turn_number: number
  ordinal: number
  kind?: 'agent' | 'system'
  status: 'running' | 'ended'
  outcome?: 'completed' | 'interrupted' | 'failed'
  end_reason?: KimiTurnEndReason
  error?: KimiTurnError
  retry?: KimiTurnRetry
  continuation?: 'turn' | 'background' | 'none'
  duration_ms?: number
  started_at?: unknown
  ended_at?: unknown
  steps: KimiTurnStep[]
  usage?: KimiAgentUsage
}

export type KimiItemStatus = 'running' | 'ended'
export type KimiItemOutcome = 'completed' | 'interrupted' | 'failed'

export interface KimiItemAttachment {
  kind: 'image' | 'video' | 'audio' | 'file'
  ordinal: number
  file_id?: string
  media_type?: string
  name?: string
  size?: number
  url?: string
}

export interface KimiItemDebug {
  finish_reason?: string
  timing?: {
    client_blocked_ms?: number
    client_consume_ms?: number
    first_token_ms?: number
    request_build_ms?: number
    server_decode_ms?: number
    server_first_token_ms?: number
    stream_ms?: number
  }
  usage?: KimiAgentUsage
}

interface KimiItemBase {
  item_id: string
  status: KimiItemStatus
  created_at: unknown
  outcome?: KimiItemOutcome
  step_index?: number
  debug?: KimiItemDebug
}

export interface KimiUserMessageItem extends KimiItemBase {
  type: 'user_message'
  text: string
  attachments: KimiItemAttachment[]
  prompt_ids: string[]
  placement: unknown
  origin: unknown
  metadata?: Record<string, unknown>
  skills?: unknown[]
}

export interface KimiAssistantMessageItem extends KimiItemBase {
  type: 'assistant_message'
  text: string
}

export interface KimiReasoningItem extends KimiItemBase {
  type: 'reasoning'
  text: string
  started_at: unknown
  duration_ms?: number
}

export interface KimiToolCallItem extends KimiItemBase {
  type: 'tool_call'
  name: string
  started_at: unknown
  input?: unknown
  input_text?: string
  output?: string
  error?: string
  stage?: 'input' | 'awaiting_approval' | 'executing'
  interaction_id?: string
  task_id?: string
  display?: unknown
  fields?: Record<string, unknown>
  media?: unknown[]
  note?: string
  ended_at?: unknown
  agent_refs?: unknown[]
}

export interface KimiNotificationItem extends KimiItemBase {
  type: 'notification'
  notification_id: string
  notification_type?: string
  title: string
  body: string
  severity: unknown
  source?: unknown
  answer?: unknown
  output?: unknown
  agent_id?: string
  task_id?: string
}

export interface KimiSystemItem extends KimiItemBase {
  type: 'system'
  kind: string
  [key: string]: unknown
}

export type KimiTurnItem
  = | KimiUserMessageItem
    | KimiAssistantMessageItem
    | KimiReasoningItem
    | KimiToolCallItem
    | KimiNotificationItem
    | KimiSystemItem

export interface KimiInteractionRequestApproval {
  action: string
  expires_at: unknown
  tool_input_display?: unknown
  tool_name: string
}

export interface KimiInteractionQuestion {
  allow_other?: boolean
  body?: string
  header?: string
  id: string
  multi_select?: boolean
  options: Array<{ description?: string, id: string, label: string }>
  other_description?: string
  other_label?: string
  question: string
}

export interface KimiInteractionRequestQuestion {
  questions: KimiInteractionQuestion[]
}

export interface KimiApprovalInteraction {
  type: 'interaction'
  interaction_id: string
  kind: 'approval'
  status: 'pending' | 'ended'
  request: KimiInteractionRequestApproval
  response?: {
    decision: 'approved' | 'rejected' | 'cancelled'
    feedback?: string
    scope?: 'session'
    selected_label?: string
  }
  outcome?: 'approved' | 'rejected' | 'cancelled' | 'answered' | 'dismissed'
  agent_id: string
  session_id: string
  tool_call_id?: string
  ended_at?: unknown
  event_created_at?: unknown
}

export interface KimiQuestionInteraction {
  type: 'interaction'
  interaction_id: string
  kind: 'question'
  status: 'pending' | 'ended'
  request: KimiInteractionRequestQuestion
  response?: {
    answers?: Record<string, string | true>
    method?: 'enter' | 'space' | 'number_key' | 'click'
  }
  outcome?: 'approved' | 'rejected' | 'cancelled' | 'answered' | 'dismissed'
  agent_id: string
  session_id: string
  tool_call_id?: string
  ended_at?: unknown
  event_created_at?: unknown
}

export type KimiInteraction = KimiApprovalInteraction | KimiQuestionInteraction

export interface KimiTask {
  task_id: string
  kind: 'shell' | 'subagent' | 'other'
  status: 'running' | 'ended'
  detached: boolean
  child_agent_id?: string
  command?: string
  description?: string
  ended_at?: unknown
  error?: string
  model?: string
  outcome?: 'completed' | 'failed' | 'timed_out' | 'killed' | 'lost'
  parent_tool_call_id?: string
  phase?: 'working' | 'suspended'
  result_summary?: string
  started_at?: unknown
  state_reason?: string
  swarm_index?: number
  thinking?: string
}

export interface KimiAgentState {
  agent_id: string
  session_id: string
  status: 'idle' | 'running' | 'ended'
  compacting?: boolean
  missing_model?: string
  model?: string
  permission_mode?: 'manual' | 'yolo' | 'auto'
  plan_mode?: boolean
  profile_revision?: number
  swarm_mode?: boolean
  thinking?: string
  tower_mode?: boolean
}

export interface KimiGoalState {
  objective: string
  status: 'active' | 'paused' | 'blocked' | 'complete'
  turns_used: number
  tokens_used: number
  wall_clock_ms: number
  completion_criterion?: string
}

export type KimiWebSocketEvent
  = | { type: 'agent', session_id: string, agent_id: string, agent: KimiAgentState }
    | { type: 'context', session_id: string, agent_id: string, context_tokens: number, max_context_tokens?: number }
    | { type: 'goal', session_id: string, agent_id: string, goal?: KimiGoalState }
    | { type: 'todo', session_id: string, agent_id: string, items: Array<{ title: string, status: 'pending' | 'in_progress' | 'done' }> }
    | { type: 'turns', session_id: string, agent_id: string, turns: KimiTurn[], has_more: boolean }
    | { type: 'turn', session_id: string, agent_id: string, turn: KimiTurn }
    | { type: 'turn_updated', session_id: string, agent_id: string, turn_id: string, step?: KimiTurnStep, retry?: KimiTurnRetry | null }
    | { type: 'turns_removed', session_id: string, agent_id: string, turn_ids: string[] }
    | { type: 'turns_failed', session_id: string, agent_id: string, code: number, msg?: string }
    | { type: 'item', session_id: string, agent_id: string, turn_id: string, item: KimiTurnItem }
    | { type: 'item_delta', session_id: string, agent_id: string, turn_id: string, item_id: string, field: 'text' | 'input_text' | 'output', delta: string }
    | { type: 'item_updated', session_id: string, agent_id: string, turn_id?: string, item_id: string, set: Record<string, unknown> }
    | { type: 'item_removed', session_id: string, agent_id: string, turn_id?: string, item_id: string }
    | { type: 'interaction', session_id: string, interaction: KimiInteraction }
    | { type: 'task', session_id: string, agent_id: string, task: KimiTask }
    | { type: 'task_list', session_id: string, agent_id: string, tasks: KimiTask[] }
    | { type: 'task_output', session_id: string, agent_id: string, task_id: string, chunk: string, offset: number }
    | { type: 'notice', session_id: string, agent_id: string, level: 'info' | 'warning' | 'error', title: string, code?: string, detail?: string }
    | { type: 'session_event', change?: string, session?: unknown, warnings?: Array<{ domain?: string, message: string }>, [key: string]: unknown }
    | { type: 'subscription.ready', session_id: string }
    | { type: 'disconnected', error: string }

export interface KimiWebSocketClient {
  subscribe: (sessionId: string, listener: (event: KimiWebSocketEvent) => void) => () => void
  stopTask: (sessionId: string, taskId: string) => void
  close: () => Promise<void>
}

interface KimiWireFrame {
  type: string
  request_id?: string
  session_id?: string
  agent_id?: string
  code?: number
  msg?: string
  [key: string]: unknown
}

export async function createKimiWebSocketClient(input: {
  baseUrl: string
  bearerToken: string
}): Promise<KimiWebSocketClient> {
  const MAX_RECONNECT_ATTEMPTS = 3
  const url = new URL('/api/v1/ws', input.baseUrl)
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
  const listeners = new Map<string, Set<(event: KimiWebSocketEvent) => void>>()
  const pendingSubscribeRequests = new Map<string, string>()
  let socket: WebSocket | null = null
  let closed = false
  let reconnecting: Promise<void> | null = null

  const send = (frame: object) => {
    if (socket?.readyState === WebSocket.OPEN) { socket.send(JSON.stringify(frame)) }
  }
  const dispatch = (sessionId: string, event: KimiWebSocketEvent) => {
    for (const listener of listeners.get(sessionId) ?? []) { listener(event) }
  }
  const sendSubscription = (sessionId: string) => {
    const requestId = randomUUID()
    pendingSubscribeRequests.set(requestId, sessionId)
    send({ type: 'subscribe', request_id: requestId, session_id: sessionId })
  }

  const connect = async (): Promise<void> => {
    const nextSocket = new WebSocket(url, { headers: { authorization: `Bearer ${input.bearerToken}` } })
    await new Promise<void>((resolve, reject) => {
      nextSocket.once('open', resolve)
      nextSocket.once('error', reject)
    })
    socket = nextSocket
    for (const sessionId of listeners.keys()) {
      sendSubscription(sessionId)
    }
    nextSocket.on('message', (raw) => {
      const frame = JSON.parse(raw.toString()) as KimiWireFrame
      if (frame.type === 'ping') {
        send({ type: 'pong' })
        return
      }
      if (frame.type === 'response') {
        const sessionId = frame.request_id ? pendingSubscribeRequests.get(frame.request_id) : undefined
        if (sessionId) {
          pendingSubscribeRequests.delete(frame.request_id!)
          dispatch(sessionId, { type: 'subscription.ready', session_id: sessionId })
        }
        return
      }
      const sessionId = typeof frame.session_id === 'string' ? frame.session_id : ''
      if (!sessionId) { return }
      dispatch(sessionId, projectWireFrame(frame, sessionId))
    })
    nextSocket.on('close', () => {
      if (!closed && socket === nextSocket) { void reconnect() }
    })
  }

  const reconnect = async (): Promise<void> => {
    if (reconnecting) { return await reconnecting }
    reconnecting = (async () => {
      for (let attempt = 1; attempt <= MAX_RECONNECT_ATTEMPTS; attempt += 1) {
        if (closed) { break }
        try { await connect(); return }
        catch {
          if (attempt < MAX_RECONNECT_ATTEMPTS) { await new Promise(resolve => setTimeout(resolve, 250)) }
        }
      }
      if (!closed) {
        for (const sessionId of listeners.keys()) {
          dispatch(sessionId, { type: 'disconnected', error: 'Kimi WebSocket reconnect failed after 3 attempts.' })
        }
      }
    })().finally(() => { reconnecting = null })
    return await reconnecting
  }

  await connect()

  return {
    subscribe(sessionId, listener) {
      const sessionListeners = listeners.get(sessionId) ?? new Set()
      const firstListener = sessionListeners.size === 0
      sessionListeners.add(listener)
      listeners.set(sessionId, sessionListeners)
      if (firstListener) {
        sendSubscription(sessionId)
      }
      return () => {
        sessionListeners.delete(listener)
        if (sessionListeners.size !== 0) { return }
        listeners.delete(sessionId)
        send({ type: 'unsubscribe', request_id: randomUUID(), session_id: sessionId })
      }
    },
    async close() {
      closed = true
      if (!socket || socket.readyState === WebSocket.CLOSED) { return }
      const activeSocket = socket
      await new Promise<void>((resolve) => {
        activeSocket.once('close', () => resolve())
        activeSocket.close()
      })
    },
    stopTask(sessionId, taskId) {
      send({ type: 'task.stop', request_id: randomUUID(), session_id: sessionId, task_id: taskId })
    },
  }
}

function projectWireFrame(frame: KimiWireFrame, sessionId: string): KimiWebSocketEvent {
  const agentId = typeof frame.agent_id === 'string' ? frame.agent_id : 'main'
  switch (frame.type) {
    case 'agent':
      return { type: 'agent', session_id: sessionId, agent_id: agentId, agent: frame as unknown as KimiAgentState }
    case 'context':
      return {
        type: 'context',
        session_id: sessionId,
        agent_id: agentId,
        context_tokens: frame.context_tokens as number,
        max_context_tokens: frame.max_context_tokens as number | undefined,
      }
    case 'goal':
      return { type: 'goal', session_id: sessionId, agent_id: agentId, goal: frame.goal as KimiGoalState | undefined }
    case 'todo':
      return { type: 'todo', session_id: sessionId, agent_id: agentId, items: (frame.items as never[]) ?? [] }
    case 'turns':
      return { type: 'turns', session_id: sessionId, agent_id: agentId, turns: (frame.turns as KimiTurn[]) ?? [], has_more: frame.has_more === true }
    case 'turn':
      return { type: 'turn', session_id: sessionId, agent_id: agentId, turn: frame.turn as KimiTurn }
    case 'turn_updated':
      return {
        type: 'turn_updated',
        session_id: sessionId,
        agent_id: agentId,
        turn_id: frame.turn_id as string,
        step: frame.step as KimiTurnStep | undefined,
        retry: frame.retry === undefined ? undefined : frame.retry as KimiTurnRetry | null,
      }
    case 'turns_removed':
      return { type: 'turns_removed', session_id: sessionId, agent_id: agentId, turn_ids: (frame.turn_ids as string[]) ?? [] }
    case 'turns_failed':
      return { type: 'turns_failed', session_id: sessionId, agent_id: agentId, code: frame.code ?? -1, msg: frame.msg }
    case 'item':
      return { type: 'item', session_id: sessionId, agent_id: agentId, turn_id: frame.turn_id as string, item: frame.item as KimiTurnItem }
    case 'item.delta':
      return {
        type: 'item_delta',
        session_id: sessionId,
        agent_id: agentId,
        turn_id: frame.turn_id as string,
        item_id: frame.item_id as string,
        field: frame.field as 'text' | 'input_text' | 'output',
        delta: frame.delta as string,
      }
    case 'item_updated':
      return { type: 'item_updated', session_id: sessionId, agent_id: agentId, turn_id: frame.turn_id as string | undefined, item_id: frame.item_id as string, set: (frame.set as Record<string, unknown>) ?? {} }
    case 'item_removed':
      return { type: 'item_removed', session_id: sessionId, agent_id: agentId, turn_id: frame.turn_id as string | undefined, item_id: frame.item_id as string }
    case 'interaction':
      return { type: 'interaction', session_id: sessionId, interaction: frame as unknown as KimiInteraction }
    case 'task':
      return { type: 'task', session_id: sessionId, agent_id: agentId, task: frame as unknown as KimiTask }
    case 'task.list':
      return { type: 'task_list', session_id: sessionId, agent_id: agentId, tasks: (frame.tasks as KimiTask[]) ?? [] }
    case 'task.output':
      return {
        type: 'task_output',
        session_id: sessionId,
        agent_id: agentId,
        task_id: frame.task_id as string,
        chunk: frame.chunk as string,
        offset: frame.offset as number,
      }
    case 'notice':
      return {
        type: 'notice',
        session_id: sessionId,
        agent_id: agentId,
        level: (frame.level as 'info' | 'warning' | 'error') ?? 'info',
        title: frame.title as string,
        code: frame.code as string | undefined,
        detail: frame.detail as string | undefined,
      }
    case 'session_event':
      return { ...frame, type: 'session_event' } as KimiWebSocketEvent
    default:
      return { ...frame, type: 'session_event' } as KimiWebSocketEvent
  }
}
