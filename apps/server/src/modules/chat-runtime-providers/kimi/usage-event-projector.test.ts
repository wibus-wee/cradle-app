import { describe, expect, it } from 'vitest'

import { createKimiUsageEventId, KimiUsageEventProjector } from './usage-event-projector'
import type { KimiWebSocketEvent } from './websocket/client'

function turnEvent(usage: { input_other: number, output: number, input_cache_read: number, input_cache_creation: number } | undefined, turnId = 'turn-1'): KimiWebSocketEvent {
  return {
    type: 'turn',
    session_id: 'session-1',
    agent_id: 'main',
    turn: {
      turn_id: turnId,
      turn_number: 1,
      ordinal: 1,
      status: 'ended',
      outcome: 'completed',
      ended_at: '2026-07-29T00:01:02.000Z',
      steps: [],
      usage,
    } as never,
  }
}

describe('kimi usage event projector', () => {
  it('projects turn usage with cache subsets and timestamp', () => {
    const projector = new KimiUsageEventProjector('session-1', 'kimi-k2.5')
    const event = projector.project(turnEvent({
      input_other: 30,
      output: 30,
      input_cache_read: 80,
      input_cache_creation: 10,
    }))

    expect(event).toEqual({
      id: createKimiUsageEventId('main', 'turn-1'),
      providerThreadId: 'main',
      providerTurnId: 'turn-1',
      modelId: 'kimi-k2.5',
      occurredAt: Math.floor(Date.parse('2026-07-29T00:01:02.000Z') / 1000),
      usage: {
        promptTokens: 120,
        completionTokens: 30,
        totalTokens: 150,
        cachedInputTokens: 80,
        cacheWriteInputTokens: 10,
      },
      providerTotal: {
        promptTokens: 120,
        completionTokens: 30,
        totalTokens: 150,
        cachedInputTokens: 80,
        cacheWriteInputTokens: 10,
      },
    })
  })

  it('emits each turn only once', () => {
    const projector = new KimiUsageEventProjector('session-1', 'kimi-k2.5')
    projector.project(turnEvent({ input_other: 1, output: 1, input_cache_read: 0, input_cache_creation: 0 }))
    expect(projector.project(turnEvent({ input_other: 1, output: 1, input_cache_read: 0, input_cache_creation: 0 }))).toBeNull()
  })

  it('picks up the model from agent frames', () => {
    const projector = new KimiUsageEventProjector('session-1', null)
    projector.project({
      type: 'agent',
      session_id: 'session-1',
      agent_id: 'main',
      agent: {
        agent_id: 'main',
        session_id: 'session-1',
        status: 'running',
        model: 'kimi-k2.6',
      },
    })
    const event = projector.project(turnEvent({ input_other: 1, output: 1, input_cache_read: 0, input_cache_creation: 0 }))
    expect(event?.modelId).toBe('kimi-k2.6')
  })

  it('skips turns without usage or a resolved model', () => {
    const projector = new KimiUsageEventProjector('session-1', null)
    expect(projector.project(turnEvent({ input_other: 1, output: 1, input_cache_read: 0, input_cache_creation: 0 }))).toBeNull()
    const withModel = new KimiUsageEventProjector('session-1', 'kimi-k2.5')
    expect(withModel.project(turnEvent(undefined, 'turn-2'))).toBeNull()
  })
})
