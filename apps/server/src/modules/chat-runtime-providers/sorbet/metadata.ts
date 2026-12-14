import type {
  ChatRuntimeCapabilities,
  ChatRuntimeMetadata,
} from '../../chat-runtime/runtime-provider-types'
import type { RuntimeDefaultActorDescriptor } from '../../provider-contracts/runtime-compatibility'
import type { RuntimeKind } from '../../provider-contracts/types'

export const SORBET_RUNTIME_KIND: RuntimeKind = 'sorbet'

export const SORBET_RUNTIME_CAPABILITIES = {
  steer: 'native',
  supportsShellExecution: false,
  supportsLastTurnRollback: false,
  supportsRuntimeSettings: false,
  supportsUiSlotStates: false,
  supportsDynamicCapabilities: false,
  supportsTitleGeneration: false,
  sessionModelSwitch: 'in-session',
} satisfies ChatRuntimeCapabilities

export const SORBET_RUNTIME_METADATA = {
  capabilities: SORBET_RUNTIME_CAPABILITIES,
  label: 'Sorbet',
  description: 'Durable multi-surface AI agent runtime',
  providerKinds: ['openai-compatible', 'anthropic', 'universal'],
  iconKey: 'sorbet',
  surfaces: ['chat', 'jarvis'],
  sortOrder: 10,
} satisfies ChatRuntimeMetadata

export const SORBET_RUNTIME_ACTOR = {
  kind: 'system',
  id: 'jarvis',
  issueLabel: 'AI',
} satisfies RuntimeDefaultActorDescriptor
