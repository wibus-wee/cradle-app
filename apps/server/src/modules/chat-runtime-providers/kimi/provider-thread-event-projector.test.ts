import { describe, expect, it } from 'vitest'

import { getKimiEventAgentId, KimiProviderThreadEventProjector } from './provider-thread-event-projector'
import type { KimiWebSocketEvent } from './websocket/client'

function childItemDelta(agentId: string, delta: string): KimiWebSocketEvent {
  return {
    type: 'item_delta',
    session_id: 'session-1',
    agent_id: agentId,
    turn_id: 'turn-1',
    item_id: 'item-1',
    field: 'text',
    delta,
  }
}

function childItemFrame(agentId: string): KimiWebSocketEvent {
  return {
    type: 'item',
    session_id: 'session-1',
    agent_id: agentId,
    turn_id: 'turn-1',
    item: { type: 'assistant_message', item_id: 'item-1', status: 'running', created_at: '', text: '' } as never,
  }
}

describe('kimi provider thread event projector', () => {
  it('projects child-agent item streams with isolated mapper state', () => {
    const projector = new KimiProviderThreadEventProjector()
    projector.project(childItemFrame('agent-2'))
    const text = projector.project(childItemDelta('agent-2', 'Child'))

    expect(text).toMatchObject({
      providerThreadId: 'agent-2',
      providerTurnId: 'turn-1',
    })
    expect(text?.chunks.map(chunk => chunk.type)).toEqual(['text-start', 'text-delta'])
  })

  it('does not project main-agent events as provider threads', () => {
    const projector = new KimiProviderThreadEventProjector()
    expect(projector.project(childItemDelta('main', 'Main'))).toBeNull()
  })

  it('reads the agent id from the event envelope', () => {
    expect(getKimiEventAgentId(childItemDelta('agent-envelope', 'x'))).toBe('agent-envelope')
  })

  it('projects child turn endings as provider thread events', () => {
    const projector = new KimiProviderThreadEventProjector()
    const finish = projector.project({
      type: 'turn',
      session_id: 'session-1',
      agent_id: 'agent-2',
      turn: {
        turn_id: 'turn-1',
        turn_number: 1,
        ordinal: 1,
        status: 'ended',
        outcome: 'completed',
        steps: [],
      } as never,
    })
    expect(finish?.chunks.map(chunk => chunk.type)).toEqual(['data-runtime-event', 'finish'])
  })
})
