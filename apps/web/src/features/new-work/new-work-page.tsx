import { useQueryClient } from '@tanstack/react-query'
import { useSearch } from '@tanstack/react-router'
import type { FileUIPart } from 'ai'
import { useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { getWorksQueryKey } from '~/api-gen/@tanstack/react-query.gen'
import { postWorks } from '~/api-gen/sdk.gen'
import type { PostWorksData } from '~/api-gen/types.gen'
import { useRegisterLayoutSlots } from '~/components/layout/use-layout-slots'
import { toastManager } from '~/components/ui/toast'
import type { DraftChatComposerSubmitOptions } from '~/features/chat/composer/containers/draft-chat-composer-container'
import { DraftChatComposerWithState } from '~/features/chat/composer/containers/draft-chat-composer-container'
import type { ChatContextPart } from '~/features/chat/context/chat-context-parts'
import { useComposerState } from '~/features/composer-toolbar'
import { useGitBranches } from '~/features/git/shared/use-git'
import { reconcileIssueExecutionAssociation } from '~/features/kanban/use-issue-execution-association'
import { trackProductTaskFinished, trackProductTaskStarted } from '~/features/product-analytics/client'
import { refreshSessionLists } from '~/features/session/api/session-projection'
import { isLocalWorkspace, isWorkEligibleWorkspace } from '~/features/workspace/types'
import { useAddWorkspace, useWorkspaces, WORKSPACES_QUERY_KEY } from '~/features/workspace/use-workspace'
import { WorkspaceProjectTransitionDialogView } from '~/features/workspace/workspace-project-transition-dialog-view'
import { WorkspaceRecognitionDialogView } from '~/features/workspace/workspace-recognition-dialog-view'
import { apiErrorMessage } from '~/lib/api-error'
import { openWork, openWorkspaceDetail, openWorkspaceDiffs } from '~/navigation/navigation-commands'
import { useSurfaceActive } from '~/navigation/surface-activity-context'

import { NewWorkBaseBranchControlView } from './new-work-base-branch-control-view'
import type { NewWorkFailureKind } from './new-work-error-view'
import { NewWorkPageView } from './new-work-page-view'
import { NewWorkWorkspaceSelectorView } from './new-work-workspace-selector-view'

function isDirtySourceError(error: unknown): boolean {
  return !!error
    && typeof error === 'object'
    && 'code' in error
    && (error as { code?: unknown }).code === 'work_source_dirty'
}

export function NewWorkPage() {
  const { t } = useTranslation('work')
  const { t: tWorkspace } = useTranslation('workspace')
  const active = useSurfaceActive()
  const search = useSearch({ from: '/work/new' })
  const queryClient = useQueryClient()
  const { workspaces, loading } = useWorkspaces()
  const {
    addFromPicker,
    adding,
    recognition,
    dismissRecognition,
    projectPrompt,
    dismissProjectPrompt,
    addAsWorkspaceLocation,
    openMountedWorkspace,
    openAsCradleWorkspace,
    addAsSingleFolder,
  } = useAddWorkspace()
  const localWorkspaces = useMemo(
    () => workspaces.filter(isWorkEligibleWorkspace),
    [workspaces],
  )
  const [selectedWorkspaceId, setSelectedWorkspaceId] = useState<string | null>(() => {
    if (search.workspaceId) {
      return search.workspaceId
    }
    try {
      return localStorage.getItem('cradle:lastWorkspaceId')
    }
    catch {
      return null
    }
  })
  const [error, setError] = useState<unknown>(null)
  const selectedWorkspace = localWorkspaces.find(workspace => workspace.id === selectedWorkspaceId) ?? null
  const nodeId = selectedWorkspace && !isLocalWorkspace(selectedWorkspace)
    ? selectedWorkspace.locator.nodeId
    : null
  const selectedLocalWorkspaceId = selectedWorkspace && isLocalWorkspace(selectedWorkspace)
    ? selectedWorkspace.id
    : null
  const { data: branches, isLoading: branchesLoading } = useGitBranches(selectedLocalWorkspaceId)
  const [selectedBaseBranch, setSelectedBaseBranch] = useState<string | null>(null)
  const composerState = useComposerState({
    context: 'new-chat',
    workspaceId: selectedWorkspace?.id ?? null,
    nodeId,
    enableAgents: !nodeId,
  })

  useEffect(() => {
    if (selectedWorkspaceId && !localWorkspaces.some(workspace => workspace.id === selectedWorkspaceId)) {
      setSelectedWorkspaceId(localWorkspaces[0]?.id ?? null)
    }
  }, [localWorkspaces, selectedWorkspaceId])

  useEffect(() => {
    setSelectedBaseBranch(null)
  }, [selectedWorkspaceId])

  useEffect(() => {
    try {
      if (selectedWorkspaceId) {
        localStorage.setItem('cradle:lastWorkspaceId', selectedWorkspaceId)
      }
    }
    catch {}
  }, [selectedWorkspaceId])

  useRegisterLayoutSlots('new-work', useMemo(() => ({
    asideWorkspaceId: selectedWorkspace?.id ?? null,
    hasAside: !!selectedWorkspace,
    hasBrowserPanel: !!selectedWorkspace,
  }), [selectedWorkspace]))

  const createWork = async (
    text: string,
    files: FileUIPart[],
    contextParts: ChatContextPart[],
    options: DraftChatComposerSubmitOptions,
    baseBranch?: string | null,
  ) => {
    if (!selectedWorkspace) {
      setError(new Error(t('new.workspaceRequired')))
      return false
    }
    if (
      !options.agentId
      && !options.providerTargetId
      && options.providerBinding !== 'runtime-owned'
    ) {
      return false
    }

    const goal = text.trim()
    const title = goal.slice(0, 80)
      || options.agentName
      || options.providerTargetName
      || t('surface.work')
    const body: PostWorksData['body'] = {
      workspaceId: selectedWorkspace.id,
      title,
      goal,
      linkedIssueId: search.issueId,
      runtimeKind: options.runtimeKind,
      runtimeSettings: options.runtimeSettings,
      thinkingEffort: options.thinkingEffort,
      ...(baseBranch ? { baseBranch } : {}),
      ...(options.agentId
        ? { agentId: options.agentId }
        : {
            providerTargetId: options.providerTargetId,
            modelId: options.modelId ?? null,
          }),
    }

    setError(null)
    const analyticsTask = trackProductTaskStarted({
      feature_domain: 'work',
      task_kind: 'work_create',
      task_variant: search.issueId ? 'issue' : 'new_work',
    })
    let result: Awaited<ReturnType<typeof postWorks>>
    try {
      result = await postWorks({ body })
    }
    catch (requestError) {
      trackProductTaskFinished(analyticsTask, 'failed')
      throw requestError
    }
    if (result.error || !result.data) {
      trackProductTaskFinished(analyticsTask, 'failed')
      setError(result.error ?? new Error(t('new.createFailed')))
      return false
    }

    const detail = result.data
    trackProductTaskFinished(analyticsTask, 'success')
    // Create-with-link attached the Issue association on the server;
    // reconcile participant + Issue projections through the shared path.
    if (detail.primaryThread.linkedIssueId) {
      void reconcileIssueExecutionAssociation(queryClient, {
        participantKind: 'session',
        participantId: detail.primaryThread.id,
        previousIssueId: null,
        nextIssueId: detail.primaryThread.linkedIssueId,
      })
    }
    void Promise.all([
      queryClient.invalidateQueries({ queryKey: getWorksQueryKey() }),
      refreshSessionLists(queryClient),
      queryClient.invalidateQueries({ queryKey: WORKSPACES_QUERY_KEY }),
    ])
    openWork(detail.work.id, { replace: true })
    return true
  }

  const handleSend = async (
    text: string,
    files: FileUIPart[],
    contextParts: ChatContextPart[],
    options: DraftChatComposerSubmitOptions,
  ) => {
    try {
      return await createWork(text, files, contextParts, options, selectedBaseBranch)
    }
    catch (requestError) {
      setError(requestError)
      return false
    }
  }

  const handleAddWorkspaceLocation = async () => {
    try {
      await addAsWorkspaceLocation()
    }
    catch (requestError) {
      toastManager.add({
        type: 'error',
        title: tWorkspace('workspace.toast.projectLocationAddFailed'),
        description: apiErrorMessage(requestError),
      })
    }
  }

  const handleOpenAsCradleWorkspace = async () => {
    try {
      await openAsCradleWorkspace()
    }
    catch (requestError) {
      toastManager.add({
        type: 'error',
        title: tWorkspace('workspace.toast.recognitionOpenFailed'),
        description: apiErrorMessage(requestError),
      })
    }
  }

  const handleAddAsSingleFolder = async () => {
    try {
      await addAsSingleFolder()
    }
    catch (requestError) {
      toastManager.add({
        type: 'error',
        title: tWorkspace('workspace.toast.recognitionSingleFailed'),
        description: apiErrorMessage(requestError),
      })
    }
  }

  const dirty = isDirtySourceError(error)
  const failureKind: NewWorkFailureKind | null = error === null
    ? null
    : dirty
      ? 'dirty-source'
      : 'generic'
  const workspaceSelector = (
    <div className="flex min-w-0 items-center gap-1.5">
      <NewWorkWorkspaceSelectorView
        workspaces={localWorkspaces}
        selectedWorkspaceId={selectedWorkspaceId}
        adding={adding}
        onSelectWorkspace={setSelectedWorkspaceId}
        onAddWorkspace={() => void addFromPicker()}
      />
      {selectedWorkspace && isLocalWorkspace(selectedWorkspace)
        ? (
            <NewWorkBaseBranchControlView
              currentBranch={selectedWorkspace.gitIdentity?.branch ?? null}
              selectedBranch={selectedBaseBranch}
              branches={[
                ...(branches?.local ?? []).map(branch => ({
                  name: branch.name,
                  scope: 'local' as const,
                })),
                ...(branches?.remote ?? []).map(branch => ({
                  name: branch.name,
                  scope: 'remote' as const,
                })),
              ]}
              loading={branchesLoading}
              onSelectBranch={setSelectedBaseBranch}
            />
          )
        : null}
    </div>
  )
  const composer = (
    <DraftChatComposerWithState
      composerState={composerState}
      workspaceId={selectedWorkspace?.id ?? null}
      active={active}
      contextBar={workspaceSelector}
      onSend={handleSend}
      sendButtonText={t('new.start')}
      testIdPrefix="new-work"
    />
  )

  return (
    <>
      <NewWorkPageView
        composer={composer}
        workspaceCount={localWorkspaces.length}
        loadingWorkspaces={loading}
        addingWorkspace={adding}
        failureKind={failureKind}
        failureMessage={failureKind === 'generic' ? apiErrorMessage(error) : null}
        canOpenChanges={dirty && selectedWorkspace !== null}
        onOpenChanges={() => {
          if (selectedWorkspace) {
            openWorkspaceDiffs({ workspaceId: selectedWorkspace.id })
          }
        }}
        onAddWorkspace={() => void addFromPicker()}
        onDismissFailure={() => {
          setError(null)
        }}
      />
      <WorkspaceProjectTransitionDialogView
        prompt={projectPrompt}
        busy={adding}
        onOpenChange={(open) => {
          if (!open) {
            dismissProjectPrompt()
          }
        }}
        onAddAsWorkspace={handleAddWorkspaceLocation}
        onOpenExistingWorkspace={(workspaceId) => {
          if (!openMountedWorkspace(workspaceId)) {
            return
          }
          openWorkspaceDetail(workspaceId)
        }}
      />
      <WorkspaceRecognitionDialogView
        recognition={recognition}
        busy={adding}
        onOpenChange={(open) => {
          if (!open) {
            dismissRecognition()
          }
        }}
        onOpenAsCradleWorkspace={handleOpenAsCradleWorkspace}
        onAddAsSingleFolder={handleAddAsSingleFolder}
      />
    </>
  )
}
