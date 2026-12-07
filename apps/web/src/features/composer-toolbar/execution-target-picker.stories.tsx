import type { Meta, StoryObj } from '@storybook/react-vite'
import { fn } from 'storybook/test'

import { providerExtensionFixtures } from '~/features/agent-management/provider-extensions/fixtures'
import type { ModelDescriptor } from '~/features/agent-runtime/types'

import type { ExecutionTargetPickerViewProps } from './execution-target-picker'
import { ExecutionTargetPickerView } from './execution-target-picker'
import type { ThinkingOption } from './provider-model-menu'
import type { ThinkingEffort } from './types'

const models: ModelDescriptor[] = [
  {
    id: 'claude-sonnet-5.5',
    label: 'Claude Sonnet 5.5',
    providerKind: 'anthropic',
    capabilities: {
      contextWindow: 200000,
      inputModalities: ['text', 'image'],
      reasoning: true,
      reasoningEfforts: ['low', 'medium', 'high'],
      toolCall: true,
      registryMatch: 'exact',
    },
  },
  {
    id: 'claude-opus-5.5',
    label: 'Claude Opus 5.5',
    providerKind: 'anthropic',
    capabilities: {
      contextWindow: 200000,
      inputModalities: ['text', 'image'],
      reasoning: true,
      reasoningEfforts: ['low', 'medium', 'high'],
      toolCall: true,
      registryMatch: 'exact',
    },
  },
]

const thinkingOptions: Array<ThinkingOption<ThinkingEffort>> = [
  { value: 'low', label: 'Low', description: 'Light reasoning' },
  { value: 'medium', label: 'Medium', description: 'Balanced reasoning' },
  { value: 'high', label: 'High', description: 'Deep reasoning' },
]

const baseArgs: ExecutionTargetPickerViewProps = {
  context: 'new-chat',
  selection: {
    agentId: null,
    acpAgentId: null,
    acpDraftSessionId: null,
    profileId: 'provider-openrouter',
    modelId: 'claude-sonnet-5.5',
    thinkingEffort: 'high',
    runtimeKind: 'claude-agent',
    targetMode: 'provider',
  },
  runtimeOptions: [
    { value: 'claude-agent', label: 'Claude Agent', description: 'Anthropic-native runtime' },
    { value: 'codex', label: 'Codex', description: 'OpenAI-compatible runtime' },
  ],
  agents: [],
  acpAgents: [],
  profiles: [
    {
      id: 'provider-openrouter',
      name: 'OpenRouter API',
      providerKind: 'openai-compatible',
      effectiveProviderKinds: ['openai-compatible', 'anthropic'],
      enabled: true,
      iconSlug: 'openrouter',
    },
    {
      id: 'provider-anthropic',
      name: 'Anthropic direct',
      providerKind: 'anthropic',
      effectiveProviderKinds: ['anthropic'],
      enabled: true,
      iconSlug: 'anthropic',
    },
  ],
  models,
  extensions: [],
  loadingProfileIds: new Set(),
  isLoadingModels: false,
  getThinkingOptionsForModel: () => thinkingOptions,
  requestProfileModels: fn(),
  onRuntimeChange: fn(),
  onSelectAgent: fn(),
  onSelectAcpAgent: fn(),
  onSelectProfile: fn(),
  onSelectModel: fn(),
  onSelectThinking: fn(),
}

const meta = {
  title: 'Composer/ExecutionTargetPickerView',
  component: ExecutionTargetPickerView,
  decorators: [
    Story => (
      <div className="flex min-h-screen items-end bg-background p-8 pb-16 text-foreground">
        <div className="w-[720px] rounded-2xl bg-card p-3 shadow-[var(--shadow-inset-ring)]">
          <Story />
        </div>
      </div>
    ),
  ],
  args: baseArgs,
} satisfies Meta<typeof ExecutionTargetPickerView>

export default meta
type Story = StoryObj<typeof meta>

export const NativeRoute: Story = {}

export const ExtensionEnabled: Story = {
  args: {
    extensions: [providerExtensionFixtures.enabled],
  },
}

export const ExtensionError: Story = {
  args: {
    extensions: [providerExtensionFixtures.error],
  },
}

export const HiddenBoundModel: Story = {
  args: {
    models: models.filter(model => model.id !== 'claude-sonnet-5.5'),
    profiles: [
      {
        ...baseArgs.profiles[0],
        enabledModelsJson: JSON.stringify(['claude-opus-5.5']),
      },
      baseArgs.profiles[1],
    ],
  },
}
