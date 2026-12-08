import { z } from 'zod'

import type { SorbetThinkingLevel } from './types'

export const SorbetProviderConfigSchema = z.object({
  /** Upstream provider for Sorbet, for example "openai", "anthropic", or "google". */
  provider: z.string().nullable().default(null),
  /** Model ID to use when the session does not select one explicitly. */
  model: z.string().nullable().default(null),
  /** Base URL override for the upstream provider. */
  baseUrl: z.string().nullable().default(null),
  /** API key, inline or resolved from secretRef/credentialRef. */
  apiKey: z.string().nullable().default(null),
  /** API protocol type, for example "openai-completions" or "anthropic-messages". */
  api: z.string().nullable().default(null),
  /** Custom HTTP headers to pass to the upstream provider. */
  headers: z.record(z.string(), z.string()).default({}),
  /** Provider-specific compatibility options. */
  compat: z.record(z.string(), z.unknown()).default({}),
  /** Default thinking level when a turn does not carry a canonical thinking effort. */
  thinkingLevel: z.enum(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']).default('medium'),
})

export type SorbetProviderConfig = Omit<z.infer<typeof SorbetProviderConfigSchema>, 'thinkingLevel'> & {
  thinkingLevel: SorbetThinkingLevel
}

function readTrustedRecord(raw: string): Record<string, unknown> {
  return JSON.parse(raw) as Record<string, unknown>
}

export function readTrustedSorbetProviderConfig(raw: string): SorbetProviderConfig {
  const config = readTrustedRecord(raw) as Partial<SorbetProviderConfig>
  return {
    provider: config.provider ?? null,
    model: config.model ?? null,
    baseUrl: config.baseUrl ?? null,
    apiKey: config.apiKey ?? null,
    api: config.api ?? null,
    headers: config.headers ?? {},
    compat: config.compat ?? {},
    thinkingLevel: config.thinkingLevel ?? 'medium',
  }
}
