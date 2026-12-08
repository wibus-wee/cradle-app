import { describe, expect, it } from 'vitest'

import { classifySorbetToolKind, createSorbetToolInputPayload, createSorbetToolResultPayload } from './mapper'

describe('sorbet tool mapper', () => {
  it.each([
    ['bash', 'terminal'],
    ['read', 'file-read'],
    ['write', 'file-diff'],
    ['edit', 'file-diff'],
    ['mcp__fixture__echo', 'mcp'],
    ['unknown', 'generic'],
  ] as const)('classifies %s as %s', (apiName, kind) => {
    expect(classifySorbetToolKind(apiName)).toBe(kind)
  })

  it('creates stable input and result envelopes', () => {
    expect(createSorbetToolInputPayload('bash', { command: 'pwd' })).toEqual({
      type: 'cradle.builtin-tool-call.input.v1',
      identifier: 'sorbet',
      apiName: 'bash',
      kind: 'terminal',
      args: { command: 'pwd' },
    })
    expect(createSorbetToolResultPayload({
      apiName: 'bash',
      args: { command: 'pwd' },
      result: { content: [{ type: 'text', text: '/' }] },
    })).toEqual({
      type: 'cradle.builtin-tool-call.result.v1',
      identifier: 'sorbet',
      apiName: 'bash',
      kind: 'terminal',
      args: { command: 'pwd' },
      result: { content: [{ type: 'text', text: '/' }] },
    })
  })
})
