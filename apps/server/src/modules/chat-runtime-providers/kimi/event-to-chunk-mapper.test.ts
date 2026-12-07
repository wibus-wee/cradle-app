import { describe, expect, it } from 'vitest'

import { KimiEventToChunkMapper } from './event-to-chunk-mapper'
import type { KimiWebSocketEvent } from './websocket/client'

function itemFrame(overrides: Record<string, unknown>, item: Record<string, unknown>): KimiWebSocketEvent {
  return {
    type: 'item',
    session_id: 'session-1',
    agent_id: 'main',
    turn_id: 'turn-1',
    item: item as never,
    ...overrides,
  } as KimiWebSocketEvent
}

function itemDelta(itemId: string, field: 'text' | 'input_text' | 'output', delta: string): KimiWebSocketEvent {
  return {
    type: 'item_delta',
    session_id: 'session-1',
    agent_id: 'main',
    turn_id: 'turn-1',
    item_id: itemId,
    field,
    delta,
  }
}

describe('kimi event to chunk mapper', () => {
  it('streams assistant text through item frames and deltas', () => {
    const mapper = new KimiEventToChunkMapper()
    const opened = mapper.map(itemFrame({}, { type: 'assistant_message', item_id: 'item-1', status: 'running', created_at: '', text: '' }))
    expect(opened).toEqual([])

    const first = mapper.map(itemDelta('item-1', 'text', 'Hello'))
    expect(first.map(chunk => chunk.type)).toEqual(['text-start', 'text-delta'])

    const second = mapper.map(itemDelta('item-1', 'text', ' world'))
    expect(second).toMatchObject([{ type: 'text-delta', delta: ' world' }])

    const closed = mapper.map({
      type: 'item_updated',
      session_id: 'session-1',
      agent_id: 'main',
      item_id: 'item-1',
      set: { status: 'ended' },
    })
    expect(closed.map(chunk => chunk.type)).toEqual(['text-end'])
  })

  it('streams reasoning items as reasoning blocks', () => {
    const mapper = new KimiEventToChunkMapper()
    mapper.map(itemFrame({}, { type: 'reasoning', item_id: 'think-1', status: 'running', created_at: '', started_at: '', text: '' }))
    const first = mapper.map(itemDelta('think-1', 'text', 'thinking'))
    expect(first.map(chunk => chunk.type)).toEqual(['reasoning-start', 'reasoning-delta'])
  })

  it('projects tool call lifecycle from item frames and updates', () => {
    const mapper = new KimiEventToChunkMapper()
    const opened = mapper.map(itemFrame({}, {
      type: 'tool_call',
      item_id: 'call-1',
      status: 'running',
      created_at: '',
      started_at: '',
      name: 'shell',
      input: { command: 'pwd' },
    }))
    expect(opened.map(chunk => chunk.type)).toEqual(['tool-input-start', 'tool-input-available'])

    const inputDelta = mapper.map(itemDelta('call-1', 'input_text', '{"command":"pwd"}'))
    expect(inputDelta).toMatchObject([{ type: 'tool-input-delta', toolCallId: 'call-1' }])

    const finished = mapper.map({
      type: 'item_updated',
      session_id: 'session-1',
      agent_id: 'main',
      item_id: 'call-1',
      set: { status: 'ended', outcome: 'completed', output: '/tmp' },
    })
    expect(finished.map(chunk => chunk.type)).toEqual(['tool-output-available'])
  })

  it('projects failed tool calls as output errors', () => {
    const mapper = new KimiEventToChunkMapper()
    mapper.map(itemFrame({}, {
      type: 'tool_call',
      item_id: 'call-2',
      status: 'running',
      created_at: '',
      started_at: '',
      name: 'shell',
      input: {},
    }))
    const finished = mapper.map({
      type: 'item_updated',
      session_id: 'session-1',
      agent_id: 'main',
      item_id: 'call-2',
      set: { status: 'ended', outcome: 'failed', error: 'boom' },
    })
    expect(finished).toMatchObject([{ type: 'tool-output-error', errorText: 'boom' }])
  })

  it('finishes the turn when an ended turn frame arrives', () => {
    const mapper = new KimiEventToChunkMapper()
    mapper.map(itemFrame({}, { type: 'assistant_message', item_id: 'item-9', status: 'running', created_at: '', text: '' }))
    mapper.map(itemDelta('item-9', 'text', 'partial'))
    const finish = mapper.map({
      type: 'turn',
      session_id: 'session-1',
      agent_id: 'main',
      turn: {
        turn_id: 'turn-1',
        turn_number: 1,
        ordinal: 1,
        status: 'ended',
        outcome: 'completed',
        steps: [],
      } as never,
    })
    expect(finish.map(chunk => chunk.type)).toEqual(['text-end', 'data-runtime-event', 'finish'])
    expect(finish[1]).toMatchObject({
      type: 'data-runtime-event',
      data: { kind: 'kimi.turn.ended', reason: 'completed' },
    })
  })

  it('maps interrupt reasons onto the finish metadata', () => {
    const mapper = new KimiEventToChunkMapper()
    const finish = mapper.map({
      type: 'turn',
      session_id: 'session-1',
      agent_id: 'main',
      turn: {
        turn_id: 'turn-2',
        turn_number: 2,
        ordinal: 2,
        status: 'ended',
        outcome: 'interrupted',
        end_reason: 'max_steps',
        steps: [],
      } as never,
    })
    expect(finish).toMatchObject([
      {
        type: 'data-runtime-event',
        data: {
          kind: 'kimi.turn.ended',
          reason: 'failed',
          interruptReason: 'max_steps',
        },
      },
      { type: 'finish', finishReason: 'error' },
    ])
  })

  it('keeps user cancellations as clean stop finishes', () => {
    const mapper = new KimiEventToChunkMapper()
    const finish = mapper.map({
      type: 'turn',
      session_id: 'session-1',
      agent_id: 'main',
      turn: {
        turn_id: 'turn-3',
        turn_number: 3,
        ordinal: 3,
        status: 'ended',
        outcome: 'interrupted',
        end_reason: 'user_cancelled',
        steps: [],
      } as never,
    })
    expect(finish).toMatchObject([
      {
        type: 'data-runtime-event',
        data: { kind: 'kimi.turn.ended', reason: 'cancelled', interruptReason: 'user_cancelled' },
      },
      { type: 'finish', finishReason: 'stop' },
    ])
  })

  it('projects warnings from notice frames', () => {
    const mapper = new KimiEventToChunkMapper()
    expect(mapper.map({
      type: 'notice',
      session_id: 'session-1',
      agent_id: 'main',
      level: 'warning',
      title: 'config drift',
      detail: 'model missing',
    })).toMatchObject([{
      type: 'data-runtime-warning',
      data: { message: 'config drift' },
    }])
    expect(mapper.map({
      type: 'notice',
      session_id: 'session-1',
      agent_id: 'main',
      level: 'info',
      title: 'noise',
    })).toEqual([])
  })

  it('reconciles transcript turns without duplicating streamed content', () => {
    const mapper = new KimiEventToChunkMapper()
    mapper.map(itemFrame({}, { type: 'assistant_message', item_id: 'item-live', status: 'running', created_at: '', text: '' }))
    mapper.map(itemDelta('item-live', 'text', 'Hello'))

    const reconciled = mapper.reconcileTranscriptTurn({
      turn_id: 'turn-1',
      turn_number: 1,
      ordinal: 1,
      status: 'ended',
      outcome: 'completed',
      items: [{
        type: 'assistant_message',
        item_id: 'item-live',
        status: 'ended',
        created_at: '',
        text: 'Hello world',
      }],
    } as never)
    expect(reconciled).toMatchObject([
      { type: 'text-delta', delta: ' world' },
      { type: 'text-end' },
    ])
  })
})
