import type { Api, Credential, CredentialInfo, CredentialStore, Model, Models, Provider } from '@earendil-works/pi-ai'
import { createModels, createProvider } from '@earendil-works/pi-ai'
import { anthropicMessagesApi } from '@earendil-works/pi-ai/api/anthropic-messages.lazy'
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy'
import { openAIResponsesApi } from '@earendil-works/pi-ai/api/openai-responses.lazy'

import type { ChatThinkingEffort } from '../../chat-runtime/runtime-provider-types'
import { lookupModelRaw } from '../../model-registry/model-info-registry'
import * as ModelRegistry from '../../model-registry/service'
import { readTrustedUniversalConfig } from '../../provider-contracts/provider-base'
import type { SorbetProviderConfig } from './config'
import type { SorbetThinkingLevel } from './types'

type RegistryModel = Awaited<ReturnType<typeof lookupModelRaw>>

const EXTENDED_REASONING_MODEL_RE = /(?:^|[\s/:_-])(?:gpt-5(?:\.\d+)?|o1|o3|o4|claude-(?:opus|sonnet)-4|gemini-2\.5-pro|grok-4|deepseek-r1)(?:$|[\s:._-])/
const DEFAULT_BASE_URLS: Record<string, string> = {
  anthropic: 'https://api.anthropic.com',
  openai: 'https://api.openai.com/v1',
}

export interface SorbetModelRuntime {
  model: Model<Api>
  models: Models
}

export function inferSorbetProviderFromKind(providerKind: string): string {
  switch (providerKind) {
    case 'anthropic': return 'anthropic'
    case 'openai-compatible': return 'openai'
    default: return 'openai'
  }
}

export function inferSorbetApiFromProvider(provider: string): Api {
  return provider === 'anthropic' ? 'anthropic-messages' : 'openai-completions'
}

export function resolveSorbetConnection(input: {
  config: Pick<SorbetProviderConfig, 'baseUrl' | 'provider' | 'api'>
  profileProviderKind: string
  rawConfigJson: string
}): {
  api: Api
  baseUrl: string
  provider: string
} {
  const provider = input.config.provider ?? inferSorbetProviderFromKind(input.profileProviderKind)
  const universalConfig = readTrustedUniversalConfig(input.rawConfigJson)
  const explicitBaseUrl = input.config.baseUrl?.trim()
  const endpointBaseUrl = provider === 'anthropic'
    ? universalConfig.anthropicBaseUrl
    : universalConfig.openaiBaseUrl

  return {
    api: (input.config.api as Api | null) ?? inferSorbetApiFromProvider(provider),
    baseUrl: explicitBaseUrl || endpointBaseUrl || DEFAULT_BASE_URLS[provider] || DEFAULT_BASE_URLS.openai,
    provider,
  }
}

export async function resolveSorbetRuntimeRegistryModel(modelId: string): Promise<RegistryModel | null> {
  const [registryModel, mappedRegistryModel] = await Promise.all([
    lookupModelRaw(modelId),
    resolveMappedRegistryModel(modelId),
  ])
  return mappedRegistryModel ?? registryModel
}

export function selectSorbetThinkingLevel(
  modelId: string,
  requested: SorbetThinkingLevel,
  registryModel: RegistryModel,
): SorbetThinkingLevel | undefined {
  if (registryModel?.reasoning !== true) {
    return undefined
  }
  if (requested === 'off') {
    return 'off'
  }
  if (requested === 'minimal') {
    return supportsExtendedThinking(modelId, registryModel.family) ? 'minimal' : 'low'
  }
  if (requested === 'xhigh' || requested === 'max') {
    return supportsExtendedThinking(modelId, registryModel.family) ? requested : 'high'
  }
  return requested
}

export function projectSorbetThinkingEffort(
  effort: ChatThinkingEffort | null | undefined,
  fallback: SorbetThinkingLevel,
): SorbetThinkingLevel {
  if (!effort) {
    return fallback
  }
  switch (effort) {
    case 'none':
      return 'off'
    case 'minimal':
      return 'minimal'
    case 'low':
      return 'low'
    case 'medium':
      return 'medium'
    case 'high':
      return 'high'
    case 'xhigh':
      return 'xhigh'
    case 'max':
    case 'ultra':
      return 'max'
  }
}

export function createSorbetModelRuntime(input: {
  api: Api
  apiKey: string | null
  baseUrl: string
  config: Pick<SorbetProviderConfig, 'headers' | 'compat'>
  modelId: string
  provider: string
  registryModel: RegistryModel
}): SorbetModelRuntime {
  const providerId = `cradle-${input.provider}`
  const api = input.api
  const registryModel = input.registryModel
  const inputModalities = registryModel?.modalities?.input?.filter(
    (modality): modality is 'text' | 'image' => modality === 'text' || modality === 'image',
  )

  const model: Model<Api> = {
    id: input.modelId,
    name: registryModel?.name ?? input.modelId,
    api,
    provider: providerId,
    baseUrl: input.baseUrl,
    input: inputModalities && inputModalities.length > 0 ? inputModalities : ['text'],
    cost: {
      input: registryModel?.cost?.input ?? 0,
      output: registryModel?.cost?.output ?? 0,
      cacheRead: registryModel?.cost?.cache_read ?? 0,
      cacheWrite: registryModel?.cost?.cache_write ?? 0,
    },
    reasoning: registryModel?.reasoning ?? false,
    contextWindow: registryModel?.limit?.context ?? 128_000,
    maxTokens: registryModel?.limit?.output ?? 8_192,
    ...(Object.keys(input.config.headers ?? {}).length > 0 ? { headers: input.config.headers } : {}),
    ...(Object.keys(input.config.compat ?? {}).length > 0 ? { compat: input.config.compat as never } : {}),
  }

  const credentials = new Map<string, Credential>()
  if (input.apiKey) {
    credentials.set(providerId, { type: 'api_key', key: input.apiKey })
  }
  const credentialStore = createStaticCredentialStore(credentials)
  const models = createModels({ credentials: credentialStore })
  models.setProvider(createCradleProvider({
    api,
    model,
    providerId,
    providerName: input.provider,
  }))

  return { model, models }
}

function createCradleProvider(input: {
  api: Api
  model: Model<Api>
  providerId: string
  providerName: string
}): Provider<Api> {
  return createProvider({
    id: input.providerId,
    name: input.providerName,
    baseUrl: input.model.baseUrl,
    auth: {
      apiKey: {
        name: `${input.providerName} API key`,
        resolve: async ({ credential }) => {
          if (credential?.type !== 'api_key' || !credential.key) {
            return undefined
          }
          return {
            auth: { apiKey: credential.key },
            source: 'cradle-credential',
          }
        },
      },
    },
    models: [input.model],
    api: apiFactory(input.api),
  })
}

function apiFactory(api: Api) {
  switch (api) {
    case 'anthropic-messages':
      return anthropicMessagesApi()
    case 'openai-responses':
      return openAIResponsesApi()
    default:
      return openAICompletionsApi()
  }
}

function createStaticCredentialStore(initial: ReadonlyMap<string, Credential>): CredentialStore {
  const credentials = new Map(initial)
  return {
    async read(providerId) {
      return credentials.get(providerId)
    },
    async list() {
      return Array.from(credentials.entries(), ([providerId, credential]): CredentialInfo => ({
        providerId,
        type: credential.type,
      }))
    },
    async modify(providerId, fn) {
      const next = await fn(credentials.get(providerId))
      if (next) {
        credentials.set(providerId, next)
      }
      return next
    },
    async delete(providerId) {
      credentials.delete(providerId)
    },
  }
}

async function resolveMappedRegistryModel(modelId: string): Promise<RegistryModel | null> {
  const mapping = ModelRegistry.getMapping(modelId)
  if (!mapping) {
    return null
  }
  if (mapping.model) {
    return mapping.model
  }
  if (!mapping.registryModelId) {
    return null
  }
  return lookupModelRaw(mapping.registryModelId)
}

function supportsExtendedThinking(modelId: string, family?: string): boolean {
  return EXTENDED_REASONING_MODEL_RE.test(`${modelId} ${family ?? ''}`.toLowerCase())
}
