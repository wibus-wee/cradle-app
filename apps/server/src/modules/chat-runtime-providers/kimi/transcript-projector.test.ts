import { describe, expect, it } from 'vitest'

import type { KimiTurnsData } from './transcript-projector'
import {
  projectKimiTaskCrewState,
  projectKimiTaskProgressItems,
  projectKimiTranscriptTurns,
} from './transcript-projector'
import type { KimiTask } from './websocket/client'

function turnsData(): KimiTurnsData {
  return {
    has_more: true,
    turns: [{
      turn_id: 't7',
      turn_number: 7,
      ordinal: 7,
      status: 'ended',
      outcome: 'completed',
      duration_ms: 2_000,
      started_at: '2026-07-29T00:00:00.000Z',
      ended_at: '2026-07-29T00:00:02.000Z',
      steps: [],
      items: [
        {
          type: 'user_message',
          item_id: 'user-1',
          status: 'ended',
          created_at: '2026-07-29T00:00:00.000Z',
          text: 'Inspect the SDK changes.',
          attachments: [],
          prompt_ids: ['prompt-1'],
          placement: 'opener',
          origin: { kind: 'user' },
          skills: [],
        },
        {
          type: 'reasoning',
          item_id: 'think-1',
          status: 'ended',
          created_at: '2026-07-29T00:00:00.500Z',
          started_at: '2026-07-29T00:00:00.500Z',
          text: 'I should delegate this.',
        },
        {
          type: 'tool_call',
          item_id: 'tool-1',
          status: 'ended',
          outcome: 'completed',
          created_at: '2026-07-29T00:00:01.000Z',
          started_at: '2026-07-29T00:00:01.000Z',
          name: 'Agent',
          input: { prompt: 'audit' },
          output: 'done',
        },
        {
          type: 'assistant_message',
          item_id: 'assistant-1',
          status: 'ended',
          created_at: '2026-07-29T00:00:01.500Z',
          text: 'The audit is complete.',
        },
      ],
    }],
  } as unknown as KimiTurnsData
}

function shellTask(overrides: Partial<KimiTask> = {}): KimiTask {
  return {
    task_id: 'task-1',
    kind: 'subagent',
    status: 'running',
    detached: false,
    description: 'Audit provider changes',
    child_agent_id: 'sub-1',
    started_at: '2026-07-29T00:00:00.000Z',
    ...overrides,
  }
}

describe('kimi transcript projector', () => {
  it('projects native turns, items, and the paging cursor', () => {
    const result = projectKimiTranscriptTurns(turnsData())

    expect(result.turns).toEqual([expect.objectContaining({
      id: 't7',
      status: 'completed',
      startedAt: Date.parse('2026-07-29T00:00:00.000Z'),
      completedAt: Date.parse('2026-07-29T00:00:02.000Z'),
      durationMs: 2_000,
      itemsView: 'full',
    })])
    expect(result.messages).toEqual([
      {
        id: 't7:user',
        role: 'user',
        parts: [{ type: 'text', text: 'Inspect the SDK changes.' }],
      },
      {
        id: 't7:assistant',
        role: 'assistant',
        parts: [
          { type: 'reasoning', text: 'I should delegate this.' },
          expect.objectContaining({
            type: 'dynamic-tool',
            toolCallId: 'tool-1',
            toolName: 'Agent',
            state: 'output-available',
          }),
          { type: 'text', text: 'The audit is complete.' },
        ],
      },
    ])
    expect(result.nextCursor).toBe('7')
  })

  it('projects subagent tasks into crew state', () => {
    const metadata = new Map([
      ['sub-1', { model: 'kimi-k2.5-fast', thinking: 'high' }],
    ])

    expect(projectKimiTaskCrewState([shellTask()], 'session-1', 123, metadata)).toMatchObject({
      slotId: 'kimi:crew',
      activeCount: 1,
      calls: [{
        id: 'task-1',
        status: 'running',
        receiverThreadIds: ['sub-1'],
        model: 'kimi-k2.5-fast',
        reasoningEffort: 'high',
      }],
      agents: [expect.objectContaining({ threadId: 'sub-1', status: 'running' })],
    })
  })

  it('projects task progress items', () => {
    expect(projectKimiTaskProgressItems([shellTask()])).toEqual([{
      id: 'task-1',
      label: 'Audit provider changes',
      status: 'inProgress',
      sourceStatus: 'running',
      action: { id: 'cancel', label: 'Cancel task' },
    }])
  })

  it('marks ended failed tasks as failed crew calls', () => {
    const tasks = [shellTask({ status: 'ended', outcome: 'failed', error: 'boom', child_agent_id: 'sub-1' })]
    expect(projectKimiTaskCrewState(tasks, 'session-1', 123)).toMatchObject({
      failedCount: 1,
      calls: [{ status: 'failed' }],
    })
  })

  it('omits crew state when no subagent tasks exist', () => {
    expect(projectKimiTaskCrewState([shellTask({ kind: 'shell', child_agent_id: undefined })], 'session-1', 123)).toBeNull()
  })
})
