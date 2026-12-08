import { describe, expect, it } from 'vitest'

import {
  projectSorbetThinkingEffort,
  resolveSorbetConnection,
  selectSorbetThinkingLevel,
} from './model-registry-bridge'

describe('resolveSorbetConnection', () => {
  it('projects the OpenAI endpoint from a Universal provider target', () => {
    expect(resolveSorbetConnection({
      config: { baseUrl: null, provider: null, api: null },
      profileProviderKind: 'universal',
      rawConfigJson: JSON.stringify({
        openaiBaseUrl: 'http://127.0.0.1:1234/v1',
        anthropicBaseUrl: 'http://127.0.0.1:1234',
      }),
    })).toEqual({
      api: 'openai-completions',
      baseUrl: 'http://127.0.0.1:1234/v1',
      provider: 'openai',
    })
  })

  it('uses the endpoint for an explicitly selected provider', () => {
    expect(resolveSorbetConnection({
      config: { baseUrl: null, provider: 'anthropic', api: null },
      profileProviderKind: 'universal',
      rawConfigJson: JSON.stringify({
        openaiBaseUrl: 'https://openai.example.test/v1',
        anthropicBaseUrl: 'https://anthropic.example.test/v1',
      }),
    })).toEqual({
      api: 'anthropic-messages',
      baseUrl: 'https://anthropic.example.test/v1',
      provider: 'anthropic',
    })
  })

  it('keeps an explicit baseUrl ahead of Universal endpoint fields', () => {
    expect(resolveSorbetConnection({
      config: { baseUrl: 'https://explicit.example.test/v1', provider: null, api: null },
      profileProviderKind: 'universal',
      rawConfigJson: JSON.stringify({
        openaiBaseUrl: 'https://openai.example.test/v1',
      }),
    }).baseUrl).toBe('https://explicit.example.test/v1')
  })
})

describe('projectSorbetThinkingEffort', () => {
  it('projects canonical thinking effort into Sorbet thinking levels', () => {
    expect(projectSorbetThinkingEffort('none', 'medium')).toBe('off')
    expect(projectSorbetThinkingEffort('ultra', 'medium')).toBe('max')
    expect(projectSorbetThinkingEffort('high', 'medium')).toBe('high')
    expect(projectSorbetThinkingEffort(null, 'medium')).toBe('medium')
  })
})

describe('selectSorbetThinkingLevel', () => {
  const reasoningModel = {
    reasoning: true,
    family: 'gpt-5',
  } as never

  it('returns no explicit level for non-reasoning models', () => {
    expect(selectSorbetThinkingLevel('gpt-test', 'high', { reasoning: false } as never)).toBeUndefined()
  })

  it('preserves off and max levels for reasoning models', () => {
    expect(selectSorbetThinkingLevel('gpt-5', 'off', reasoningModel)).toBe('off')
    expect(selectSorbetThinkingLevel('gpt-5', 'max', reasoningModel)).toBe('max')
  })

  it('clamps extended-only levels on ordinary reasoning models', () => {
    expect(selectSorbetThinkingLevel('ordinary-reasoning', 'minimal', { reasoning: true, family: 'ordinary' } as never)).toBe('low')
    expect(selectSorbetThinkingLevel('ordinary-reasoning', 'xhigh', { reasoning: true, family: 'ordinary' } as never)).toBe('high')
  })
})
