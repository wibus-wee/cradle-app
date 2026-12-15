import { describe, expect, it } from 'vitest'

import { resolveAgentFormRuntimeKind } from './agent-detail'

describe('agent detail runtime default', () => {
  it('submits the catalog default when the form mounted before the runtime catalog resolved', () => {
    // Mount order: the create form stores an empty runtimeKind, the catalog resolves later.
    expect(resolveAgentFormRuntimeKind('', 'sorbet')).toBe('sorbet')
    expect(resolveAgentFormRuntimeKind(undefined, 'sorbet')).toBe('sorbet')
  })

  it('keeps an explicitly selected runtime kind', () => {
    expect(resolveAgentFormRuntimeKind('codex', 'sorbet')).toBe('codex')
  })
})
