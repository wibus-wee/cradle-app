import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'

import { ClaudeModelMatrixEditor } from '~/features/agent-management/claude-model-matrix-editor'
import { RuntimeSelector } from '~/features/agent-runtime/runtime-selector'
import type { RuntimeKind } from '~/features/agent-runtime/types'
import type { RuntimeCatalogComposer } from '~/features/agent-runtime/use-runtime-catalog'
import {
  runtimeComposerSupportsThinking,
  runtimeComposerUsesAliasMatrixModelSelection,
  runtimeComposerUsesModelSelection,
} from '~/features/agent-runtime/use-runtime-catalog'
import type { ClaudeAgentModelAliasesSlot } from '~/features/chat/runtime/claude-session-model-matrix-control'

import { AcpAgentSelector } from './acp-agent-selector'
import { AcpModelSelector } from './acp-model-selector'
import { AgentSelector } from './agent-selector'
import { ChatAgentIdentity } from './chat-agent-identity'
import { AGENTS_RUNTIME_SELECTOR_VALUE, filterThinkingOptionsForModel } from './constants'
import { ExecutionTargetPicker } from './execution-target-picker-container'
import type { ThinkingOption } from './provider-model-menu'
import { useProviderThinkingOptions } from './provider-model-selector'
import { ThinkingEffortButton } from './thinking-effort-button'
import type { ComposerContext, ThinkingEffort } from './types'
import type { ComposerStateResult } from './use-composer-state'

function includeSelectedThinkingOption(
  options: Array<ThinkingOption<ThinkingEffort>>,
  allOptions: Array<ThinkingOption<ThinkingEffort>>,
  selected: ThinkingEffort,
): Array<ThinkingOption<ThinkingEffort>> {
  if (selected === null || options.some(option => option.value === selected)) {
    return options
  }

  const optionValues = new Set(options.map(option => option.value))
  optionValues.add(selected)
  return allOptions.filter(option => optionValues.has(option.value))
}

function filterThinkingOptionsForRuntimeComposer(
  composer: RuntimeCatalogComposer,
  options: Array<ThinkingOption<ThinkingEffort>>,
): Array<ThinkingOption<ThinkingEffort>> {
  if (typeof composer.thinking !== 'object') {
    return options
  }
  const efforts = new Set(composer.thinking.efforts)
  return options.filter(option => option.value !== null && efforts.has(option.value))
}

interface ComposerToolbarProps {
  context: ComposerContext
  state: ComposerStateResult
  claudeModelAliases?: { slot: ClaudeAgentModelAliasesSlot, providerSettingsLoading?: boolean } | null
}

export function ComposerToolbar({ context, state, claudeModelAliases }: ComposerToolbarProps) {
  const {
    selection,
    setAgentId,
    setAcpAgentId,
    setProfileId,
    setModelId,
    setThinkingEffort,
    setRuntimeKind,
    setTargetMode,
    runtimeOptions,
    agents,
    acpAgents,
    acpModels,
    profiles,
    models,
    loadingProfileIds,
    requestProfileModels,
    isLoadingModels,
  } = state
  const { t } = useTranslation('common')
  const boundChatAgent = context === 'chat' ? state.effectiveAgent : null
  const runtimeSelectorOptions = useMemo(() => {
    if (context !== 'new-chat' || !state.agentSelectionEnabled) {
      return runtimeOptions
    }
    return [
      ...runtimeOptions,
      {
        value: AGENTS_RUNTIME_SELECTOR_VALUE,
        label: t('runtime.agents.label'),
        description: t('runtime.agents.description'),
        iconKey: 'agents',
      },
    ]
  }, [context, runtimeOptions, state.agentSelectionEnabled, t])
  const runtimeSelectorValue = context === 'new-chat'
    && selection.targetMode === 'agent'
    && runtimeComposerUsesModelSelection(state.runtimeComposer)
    ? AGENTS_RUNTIME_SELECTOR_VALUE
    : selection.runtimeKind
  const handleRuntimeChange = (kind: RuntimeKind) => {
    if (kind === AGENTS_RUNTIME_SELECTOR_VALUE) {
      setTargetMode('agent')
      return
    }
    setRuntimeKind(kind)
  }

  const thinkingOptions = useProviderThinkingOptions()
  const usesAliasMatrixModelSelection = runtimeComposerUsesAliasMatrixModelSelection(state.runtimeComposer)
  const supportedThinkingControlOptions = usesAliasMatrixModelSelection
    ? filterThinkingOptionsForRuntimeComposer(state.runtimeComposer, thinkingOptions)
    : filterThinkingOptionsForModel(state.effectiveModel, thinkingOptions)
  const thinkingControlOptions = includeSelectedThinkingOption(
    supportedThinkingControlOptions,
    thinkingOptions,
    selection.thinkingEffort,
  )
  const showThinkingControl = runtimeComposerSupportsThinking(state.runtimeComposer) && thinkingControlOptions.length > 0
  const showClaudeModelAliases = selection.targetMode === 'provider'
    && usesAliasMatrixModelSelection
    && !!claudeModelAliases
  const claudeMatrixContent = showClaudeModelAliases && claudeModelAliases
    ? (
        <ClaudeModelMatrixEditor
          aliases={claudeModelAliases.slot.aliases}
          models={models}
          mainModelId={selection.modelId}
          loading={claudeModelAliases.slot.loading || claudeModelAliases.providerSettingsLoading}
          onChange={claudeModelAliases.slot.onChange}
        />
      )
    : null

  const runtimeControl = (
    <RuntimeSelector
      value={runtimeSelectorValue}
      onChange={handleRuntimeChange}
      readOnly={context === 'chat'}
      options={runtimeSelectorOptions}
      occludeNativeBrowserSurface
      readOnlyPopoverContent={context === 'chat' ? claudeMatrixContent : null}
    />
  )
  const agentIdentity = boundChatAgent ? <ChatAgentIdentity agent={boundChatAgent} /> : null
  const agentSelector = context === 'new-chat' && selection.targetMode === 'agent'
    ? (
        <AgentSelector
          agents={agents}
          selectedAgentId={selection.agentId}
          runtimeOptions={runtimeOptions}
          onSelectAgent={setAgentId}
          occludeNativeBrowserSurface
        />
      )
    : null
  const acpAgentSelector = context === 'new-chat' && selection.targetMode === 'acp-agent'
    ? (
        <AcpAgentSelector
          agents={acpAgents}
          selectedAgentId={selection.acpAgentId}
          onSelectAgent={setAcpAgentId}
          occludeNativeBrowserSurface
        />
      )
    : null
  const acpModelSelector = context === 'new-chat' && selection.targetMode === 'acp-agent'
    ? (
        <AcpModelSelector
          models={acpModels}
          selectedModelId={selection.modelId}
          loading={state.isLoadingModels}
          onSelectModel={id => setModelId(id)}
          occludeNativeBrowserSurface
        />
      )
    : null
  const usesUnifiedExecutionPicker = selection.targetMode === 'provider'
    && runtimeComposerUsesModelSelection(state.runtimeComposer)
  const providerSelector = usesUnifiedExecutionPicker
    ? (
        <ExecutionTargetPicker
          context={context}
          selection={selection}
          runtimeOptions={runtimeSelectorOptions}
          agents={agents}
          acpAgents={acpAgents}
          profiles={profiles}
          models={models}
          loadingProfileIds={loadingProfileIds}
          isLoadingModels={isLoadingModels}
          catalogNodeId={state.catalogNodeId}
          leadingContent={claudeMatrixContent}
          occludeNativeBrowserSurface
          getThinkingOptionsForModel={model => filterThinkingOptionsForModel(model, thinkingOptions)}
          requestProfileModels={requestProfileModels}
          onRuntimeChange={handleRuntimeChange}
          onSelectAgent={setAgentId}
          onSelectAcpAgent={setAcpAgentId}
          onSelectProfile={setProfileId}
          onSelectModel={setModelId}
          onSelectThinking={setThinkingEffort}
        />
      )
    : null
  const thinkingControl = showThinkingControl
    ? (
        <ThinkingEffortButton
          thinkingEffort={selection.thinkingEffort}
          thinkingOptions={thinkingControlOptions}
          onSelect={setThinkingEffort}
          occludeNativeBrowserSurface
        />
      )
    : null
  const targetControl = agentIdentity ?? agentSelector ?? (acpAgentSelector && (
    <>
      {acpAgentSelector}
      {acpModelSelector}
    </>
  )) ?? providerSelector

  return (
    <div className="flex min-w-0 items-center gap-2">
      {usesUnifiedExecutionPicker ? null : runtimeControl}
      {targetControl}
      {thinkingControl}
    </div>
  )
}
