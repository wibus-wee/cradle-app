import type { ReactNode } from 'react'
import { lazy, Suspense, useEffect, useLayoutEffect, useRef, useState } from 'react'

import { getSkills } from '~/api-gen/sdk.gen'
import { RouteLoadingFallback } from '~/components/ui/route-loading-fallback'
import type { RuntimeKind } from '~/features/agent-runtime/types'
import {
  runtimeComposerUsesAliasMatrixModelSelection,
  useRuntimeCatalog,
} from '~/features/agent-runtime/use-runtime-catalog'
import type { MentionItem } from '~/features/chat'
import type { ThinkingEffort } from '~/features/composer-toolbar'
import { ComposerToolbar, useComposerState } from '~/features/composer-toolbar'
import type { SkillInventoryEntry } from '~/features/skills/types'
import { searchWorkspaceFiles } from '~/features/workspace/use-workspace-files'
import { isTearoffWindow } from '~/lib/electron'

import type { ChatViewProps } from './chat-view'
import { updateRuntimeTurnSettings } from './commands/chat-response-command'
import { searchSessionPluginMentions } from './mentions/plugin-mentions'
import type { SkillMentionItem } from './mentions/skill-mention-panel'
import { useProviderClaudeAgentModelAliases } from './runtime/claude-session-model-matrix-control'
import { runtimeSupportsCodexPluginMentions } from './runtime/codex-app-server-bridge'
import type { SendMessageOptions } from './session/use-chat-session'
import { useSessionProviderModelPersistence } from './session/use-session-binding'

const ChatView = lazy(() => import('./chat-view').then(module => ({ default: module.ChatView })))

export function ChatRuntimeView({
  active = true,
  sessionId,
  sessionProviderTargetId,
  sessionModelId,
  sessionThinkingEffort,
  runtimeKind,
  workspaceId,
  workspacePath = null,
  agentId,
  nodeId = null,
  composerContextBar,
  composerToolbarAddon,
  hideRuntimeToolbar = false,
  placeholder,
  messageTextTransform,
  prepareSend,
  compactInset = false,
}: {
  active?: boolean
  sessionId: string
  sessionProviderTargetId: string | null
  sessionModelId: string | null
  sessionThinkingEffort: SendMessageOptions['thinkingEffort'] | null
  runtimeKind: RuntimeKind | undefined
  workspaceId: string | null
  workspacePath?: string | null
  agentId: string | null
  nodeId?: string | null
  composerContextBar?: ReactNode
  composerToolbarAddon?: ReactNode
  hideRuntimeToolbar?: boolean
  placeholder?: string
  messageTextTransform?: ChatViewProps['messageTextTransform']
  prepareSend?: ChatViewProps['prepareSend']
  compactInset?: boolean
}) {
  const persistSessionProviderModel = useSessionProviderModelPersistence(sessionId)
  const composerResetKey = [
    sessionId,
    agentId ?? '',
    sessionProviderTargetId ?? '',
    sessionModelId ?? '',
    sessionThinkingEffort ?? '',
    runtimeKind ?? '',
    nodeId ?? '',
  ].join(':')
  const { runtimes } = useRuntimeCatalog()
  const runtimeDescriptor = runtimes.find(runtime => runtime.runtimeKind === runtimeKind) ?? null
  const supportsCodexPluginMentions = runtimeSupportsCodexPluginMentions(runtimeDescriptor)
  const composerState = useComposerState({
    context: 'chat',
    workspaceId,
    nodeId,
    boundAgentId: agentId,
    boundProviderTargetId: sessionProviderTargetId ?? undefined,
    boundModelId: sessionModelId,
    boundThinkingEffort: sessionThinkingEffort,
    boundRuntimeKind: runtimeKind,
    resetKey: composerResetKey,
  })
  const [pendingProviderTargetId, setPendingProviderTargetId] = useState<string | null>(null)
  const searchFiles = async (query: string, signal?: AbortSignal): Promise<MentionItem[]> => {
    if (!workspaceId) {
      return []
    }
    return searchWorkspaceFiles({ workspaceId, query, limit: 30, signal })
  }
  const searchSkills = async (_query: string, signal?: AbortSignal): Promise<SkillMentionItem[]> => {
    const { data } = await getSkills({
      query: {
        workspaceId: workspaceId ?? undefined,
        agentId: agentId ?? undefined,
      },
      signal,
    })
    const activeSkills: SkillMentionItem[] = []
    for (const skill of (data ?? []) as SkillInventoryEntry[]) {
      if (!skill.active) {
        continue
      }
      activeSkills.push({
        name: skill.name,
        description: skill.description,
        scope: skill.scope,
        location: skill.location,
        skillDir: skill.skillDir,
      })
    }
    return activeSkills
  }
  const searchPlugins = (query: string, signal?: AbortSignal) => {
    return searchSessionPluginMentions({
      sessionId,
      supportsCodexPluginMentions,
      providerTargetId: composerState.selection.profileId,
      modelId: composerState.selection.modelId,
      query,
      signal,
    })
  }

  const sendOverridesRef = useRef({
    providerTargetId: undefined as string | undefined,
    modelId: undefined as string | null | undefined,
    thinkingEffort: undefined as SendMessageOptions['thinkingEffort'],
  })
  useLayoutEffect(() => {
    sendOverridesRef.current = {
      providerTargetId: composerState.selection.profileId ?? undefined,
      modelId: composerState.selection.modelId ?? undefined,
      thinkingEffort: composerState.selection.thinkingEffort ?? undefined,
    }
  }, [composerState.selection.modelId, composerState.selection.profileId, composerState.selection.runtimeKind, composerState.selection.thinkingEffort])

  const {
    modelsByProfileId,
    selection,
    successfulProfileIds,
  } = composerState
  const selectedProfileId = selection.profileId
  const selectedModelId = selection.modelId

  useEffect(() => {
    if (!pendingProviderTargetId) {
      return
    }
    if (selectedProfileId !== pendingProviderTargetId) {
      setPendingProviderTargetId(null)
      return
    }
    if (selectedModelId) {
      setPendingProviderTargetId(null)
      void persistSessionProviderModel({
        providerTargetId: pendingProviderTargetId,
        modelId: selectedModelId,
      })
      return
    }
    const nextModels = modelsByProfileId[pendingProviderTargetId] ?? []
    if (nextModels.length === 0) {
      if (successfulProfileIds.has(pendingProviderTargetId)) {
        // Inventory loaded empty — clear pending; do not invent a model id.
        setPendingProviderTargetId(null)
      }
    }
    // When inventory is present, the selection resolver chooses models[0]
    // and this effect persists it on the next render.
  }, [
    modelsByProfileId,
    pendingProviderTargetId,
    persistSessionProviderModel,
    selectedModelId,
    selectedProfileId,
    successfulProfileIds,
    runtimeKind,
  ])

  const sessionComposerState = ({
    ...composerState,
    setProfileId: (id: string) => {
      composerState.setProfileId(id)
      composerState.requestProfileModels(id)
      setPendingProviderTargetId(id)
      void persistSessionProviderModel({ providerTargetId: id, modelId: null })
    },
    setModelId: (id: string | null, profileId?: string | null) => {
      composerState.setModelId(id, profileId)
      setPendingProviderTargetId(null)
      if (runtimeKind === 'codex') {
        void updateRuntimeTurnSettings({
          sessionId,
          settings: { model: id },
        }).catch(() => {})
      }
      const resolvedProfileId = profileId ?? composerState.selection.profileId
      void (resolvedProfileId
        ? persistSessionProviderModel({ providerTargetId: resolvedProfileId, modelId: id })
        : persistSessionProviderModel({ modelId: id }))
    },
    setThinkingEffort: (effort: ThinkingEffort) => {
      composerState.setThinkingEffort(effort)
      if (runtimeKind === 'codex') {
        void updateRuntimeTurnSettings({
          sessionId,
          settings: { effort },
        }).catch(() => {})
      }
      void persistSessionProviderModel({ thinkingEffort: effort })
    },
  })

  const selectedProviderKind = sessionComposerState.effectiveProfile?.providerKind
  const selectedApiProviderKind = selectedProviderKind && selectedProviderKind !== 'cli-tool'
    ? selectedProviderKind
    : null
  const usesAliasMatrixModelSelection = runtimeComposerUsesAliasMatrixModelSelection(sessionComposerState.runtimeComposer)

  const claudeModelAliasesSlot = useProviderClaudeAgentModelAliases({
    active,
    enabled: usesAliasMatrixModelSelection,
    providerTargetId: sessionComposerState.selection.profileId,
    providerKind: selectedApiProviderKind,
  })
  const claudeModelAliases = claudeModelAliasesSlot
    ? { slot: claudeModelAliasesSlot }
    : null

  const composerToolbar = hideRuntimeToolbar
    ? null
    : (
        <ComposerToolbar context="chat" state={sessionComposerState} claudeModelAliases={claudeModelAliases} />
      )
  const composerToolbarAddons = (
    <>
      {composerToolbarAddon}
    </>
  )

  return (
    <Suspense fallback={isTearoffWindow ? <RouteLoadingFallback /> : null}>
      <ChatView
        active={active}
        sessionId={sessionId}
        runtimeKind={runtimeKind}
        workspaceId={workspaceId}
        workspacePath={workspacePath}
        nodeId={nodeId}
        searchFiles={searchFiles}
        searchPlugins={searchPlugins}
        searchSkills={searchSkills}
        composerToolbar={composerToolbar}
        composerToolbarAddon={composerToolbarAddons}
        composerContextBar={composerContextBar}
        hideRuntimeToolbar={hideRuntimeToolbar}
        sendOverridesRef={sendOverridesRef}
        composerModel={sessionComposerState.effectiveModel}
        composerDecoration={sessionComposerState.selection.thinkingEffort === 'ultra' ? 'ultra' : null}
        placeholder={placeholder}
        messageTextTransform={messageTextTransform}
        prepareSend={prepareSend}
        compactInset={compactInset}
      />
    </Suspense>
  )
}
