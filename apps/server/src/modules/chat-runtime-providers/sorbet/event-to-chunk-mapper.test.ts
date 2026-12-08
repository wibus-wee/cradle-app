import type { RunLiveEvent } from '@sorbetai/runtime'
import { describe, expect, it } from 'vitest'

import { assertValidProviderChunkSequence } from '../kit/testing/chunk-contract'
import { readBuiltinToolCallInputPayload, readBuiltinToolCallResultPayload } from '../tools/tool-call-payload'
import {
  closeSorbetBridgeState,
  createSorbetBridgeState,
  mapSorbetLiveEventToChunks,
} from './event-to-chunk-mapper'

function messageUpdate(
  assistantMessageEvent: Extract<RunLiveEvent, { type: 'message_update' }>['assistantMessageEvent'],
): RunLiveEvent {
  return {
    type: 'message_update',
    message: { role: 'assistant', content: [] } as never,
    assistantMessageEvent,
  }
}

describe('sorbet chunk mapper', () => {
  it('projects assistant text and reasoning into a valid provider chunk sequence', () => {
    const state = createSorbetBridgeState()

    const chunks = [
      ...mapSorbetLiveEventToChunks(messageUpdate({
        type: 'thinking_delta',
        contentIndex: 0,
        delta: 'Planning',
        partial: {} as never,
      }), state),
      ...mapSorbetLiveEventToChunks(messageUpdate({
        type: 'text_delta',
        contentIndex: 0,
        delta: 'Done',
        partial: {} as never,
      }), state),
      ...closeSorbetBridgeState(state),
    ]

    expect(chunks.map(chunk => chunk.type)).toEqual([
      'reasoning-start',
      'reasoning-delta',
      'reasoning-end',
      'text-start',
      'text-delta',
      'text-end',
    ])
    assertValidProviderChunkSequence(chunks)
  })

  it('projects builtin tools into the stable Cradle tool envelope', () => {
    const state = createSorbetBridgeState()

    const chunks = [
      ...mapSorbetLiveEventToChunks({
        type: 'tool_execution_start',
        toolCallId: 'call-1',
        toolName: 'read',
        args: { path: 'README.md' },
      }, state),
      ...mapSorbetLiveEventToChunks({
        type: 'tool_execution_end',
        toolCallId: 'call-1',
        toolName: 'read',
        result: {
          content: [{ type: 'text', text: 'file contents' }],
          details: {},
        },
        isError: false,
      }, state),
    ]

    assertValidProviderChunkSequence(chunks)
    const inputChunk = chunks.find(chunk => chunk.type === 'tool-input-available')
    const outputChunk = chunks.find(chunk => chunk.type === 'tool-output-available')
    expect(inputChunk && 'input' in inputChunk ? readBuiltinToolCallInputPayload(inputChunk.input) : null).toEqual(
      expect.objectContaining({
        identifier: 'sorbet',
        apiName: 'read',
        kind: 'file-read',
        args: { path: 'README.md' },
      }),
    )
    expect(outputChunk && 'output' in outputChunk ? readBuiltinToolCallResultPayload(outputChunk.output) : null).toEqual(
      expect.objectContaining({
        identifier: 'sorbet',
        apiName: 'read',
        kind: 'file-read',
        args: { path: 'README.md' },
      }),
    )
  })

  it('classifies bridged MCP tools as MCP tool calls', () => {
    const state = createSorbetBridgeState()

    const chunks = mapSorbetLiveEventToChunks({
      type: 'tool_execution_start',
      toolCallId: 'call-mcp',
      toolName: 'mcp__fixture__echo',
      args: { value: 'hello' },
    }, state)

    const inputChunk = chunks.find(chunk => chunk.type === 'tool-input-available')
    expect(inputChunk && 'input' in inputChunk ? readBuiltinToolCallInputPayload(inputChunk.input) : null).toEqual(
      expect.objectContaining({
        apiName: 'mcp__fixture__echo',
        kind: 'mcp',
      }),
    )
  })
})
