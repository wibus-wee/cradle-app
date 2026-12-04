import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useCallback, useReducer, useRef } from 'react'
import { useTranslation } from 'react-i18next'

import {
  deleteWorkspacesByWorkspaceIdMutation,
  getSessionsByIdWorkQueryKey,
  getWorksByIdQueryKey,
  getWorkspacesOptions,
  getWorkspacesQueryKey,
  getWorksQueryKey,
  patchWorkspacesByWorkspaceIdMutation,
  postWorkspacesFromDirectoryMutation,
  postWorkspacesInspectDirectoryMutation,
  postWorkspacesMutation,
} from '~/api-gen/@tanstack/react-query.gen'
import type { PostWorkspacesData } from '~/api-gen/types.gen'
import { useDirectoryPicker } from '~/features/filesystem/directory-picker-provider'
import {
  classifyProductAnalyticsFailure,
  trackProductTaskFinished,
  trackProductTaskStarted,
} from '~/features/product-analytics/client'
import {
  dropSessionProjection,
  refreshSessionLists,
} from '~/features/session/api/session-projection'
import { useAppPreferencesQuery, useUpdateAppPreferencesMutation } from '~/features/settings/use-app-preferences'

import type { WorkspaceAddFlowEvent } from './workspace-add-state-machine'
import {
  initialWorkspaceAddFlowState,
  isWorkspaceAddFlowBusy,
  resolveWorkspaceProjectState,
  transitionWorkspaceAddFlow,
  workspaceProjectPromptFromState,
  workspaceRecognitionFromState,
} from './workspace-add-state-machine'

export const WORKSPACES_QUERY_KEY = getWorkspacesQueryKey()

const DEFAULT_FEATURE_FLAGS = {
  multiWorkspacePoc: false,
  localAuthForDangerousActions: false,
  continueBlockedCodexGoals: false,
  blockCodexAppServerLogInserts: false,
  codexCliCompatibleIdentity: false,
  nativeProviderSkillProjection: false,
  turnCheckpoints: false,
  threadHandoffs: false,
}

export type CreateWorkspaceInput = PostWorkspacesData['body']

export function useWorkspaces() {
  const { data: workspaces = [], isPending: loading, isSuccess: ready } = useQuery({
    ...getWorkspacesOptions(),
  })

  return { workspaces, loading, ready }
}

export function useAddWorkspace() {
  const { t } = useTranslation('workspace')
  const queryClient = useQueryClient()
  const [flowState, dispatchReducerEvent] = useReducer(transitionWorkspaceAddFlow, initialWorkspaceAddFlowState)
  const flowStateRef = useRef(flowState)
  const dispatchFlowEvent = useCallback((event: WorkspaceAddFlowEvent) => {
    const currentState = flowStateRef.current
    const nextState = transitionWorkspaceAddFlow(currentState, event)
    if (nextState === currentState) {
      return false
    }
    flowStateRef.current = nextState
    dispatchReducerEvent(event)
    return true
  }, [dispatchReducerEvent])
  const adding = isWorkspaceAddFlowBusy(flowState)
  const recognition = workspaceRecognitionFromState(flowState)
  const projectPrompt = workspaceProjectPromptFromState(flowState)
  const { selectDirectory } = useDirectoryPicker()
  const invalidateWorkspaces = () => queryClient.invalidateQueries({ queryKey: WORKSPACES_QUERY_KEY })
  const inspectDirectory = useMutation({
    ...postWorkspacesInspectDirectoryMutation(),
  })
  const addFromDirectory = useMutation({
    ...postWorkspacesFromDirectoryMutation(),
    onSuccess: invalidateWorkspaces,
  })
  const createWorkspace = useMutation({
    ...postWorkspacesMutation(),
    onSuccess: invalidateWorkspaces,
  })
  const { mutateAsync: savePreferences } = useUpdateAppPreferencesMutation()
  const { data: appPrefs } = useAppPreferencesQuery()

  const addFromPicker = useCallback(async () => {
    if (!dispatchFlowEvent({ type: 'picker-opened' })) {
      return
    }
    let dirPath: string | null
    try {
      dirPath = await selectDirectory({ title: t('workspace.dialog.addProject'), description: t('workspace.dialog.addProjectDescription') })
    }
    catch (error) {
      dispatchFlowEvent({ type: 'directory-selection-failed' })
      throw error
    }
    if (!dirPath) {
      dispatchFlowEvent({ type: 'directory-selection-cancelled' })
      return
    }

    if (!dispatchFlowEvent({ type: 'directory-selected', path: dirPath })) {
      return
    }
    const { currentWorkspaces, inspection } = await (async () => {
      try {
        const currentWorkspaces = await queryClient.fetchQuery(getWorkspacesOptions())
        const inspection = await inspectDirectory.mutateAsync({ body: { path: dirPath } })
        return { currentWorkspaces, inspection }
      }
      catch (error) {
        dispatchFlowEvent({ type: 'inspection-failed' })
        throw error
      }
    })()

    if (!dispatchFlowEvent({ type: 'inspection-succeeded', inspection, workspaces: currentWorkspaces })) {
      return
    }
    const projectState = resolveWorkspaceProjectState(inspection, currentWorkspaces)
    if (inspection.cradleWorkspaceDetected || projectState.kind !== 'new-project') {
      return
    }

    if (!dispatchFlowEvent({ type: 'import-new-project' })) {
      return
    }
    const analyticsTask = trackProductTaskStarted({
      feature_domain: 'workspace',
      task_kind: 'workspace_add',
      task_variant: 'local',
    })
    try {
      await addFromDirectory.mutateAsync({ body: { path: dirPath } })
      trackProductTaskFinished(analyticsTask, 'success')
      dispatchFlowEvent({ type: 'operation-succeeded' })
    }
    catch (error) {
      dispatchFlowEvent({ type: 'operation-failed' })
      trackProductTaskFinished(
        analyticsTask,
        'failed',
        classifyProductAnalyticsFailure(error),
      )
      throw error
    }
  }, [addFromDirectory, dispatchFlowEvent, inspectDirectory, queryClient, selectDirectory, t])

  const dismissRecognition = useCallback(() => {
    dispatchFlowEvent({ type: 'dismiss' })
  }, [dispatchFlowEvent])

  const dismissProjectPrompt = useCallback(() => {
    dispatchFlowEvent({ type: 'dismiss' })
  }, [dispatchFlowEvent])

  const addAsWorkspaceLocation = useCallback(async () => {
    const state = flowStateRef.current
    if (state.kind !== 'existing-project') {
      return
    }
    const { path } = state
    if (!dispatchFlowEvent({ type: 'add-project-location' })) {
      return
    }
    const analyticsTask = trackProductTaskStarted({
      feature_domain: 'workspace',
      task_kind: 'workspace_add',
      task_variant: 'local',
    })
    try {
      await addFromDirectory.mutateAsync({ body: { path } })
      trackProductTaskFinished(analyticsTask, 'success')
      dispatchFlowEvent({ type: 'operation-succeeded' })
    }
    catch (error) {
      dispatchFlowEvent({ type: 'operation-failed' })
      trackProductTaskFinished(
        analyticsTask,
        'failed',
        classifyProductAnalyticsFailure(error),
      )
      throw error
    }
  }, [addFromDirectory, dispatchFlowEvent])

  const openMountedWorkspace = useCallback((workspaceId: string) => {
    const state = flowStateRef.current
    if (state.kind !== 'already-mounted' || state.workspaceId !== workspaceId) {
      return false
    }
    return dispatchFlowEvent({ type: 'open-existing-workspace', workspaceId })
  }, [dispatchFlowEvent])

  // Open the recognized directory as a Cradle (multi-folder) workspace. Enables
  // the experimental feature flag on explicit user consent when it is off, then
  // imports the directory — addFromDirectory routes to the multi-folder import
  // once the flag is on.
  const openAsCradleWorkspace = useCallback(async () => {
    const state = flowStateRef.current
    if (state.kind !== 'cradle-workspace') {
      return
    }
    const { path, inspection } = state
    if (!dispatchFlowEvent({ type: 'open-cradle-workspace' })) {
      return
    }
    const analyticsTask = trackProductTaskStarted({
      feature_domain: 'workspace',
      task_kind: 'workspace_add',
      task_variant: 'local',
    })
    try {
      if (!inspection.featureFlagEnabled) {
        await savePreferences({
          featureFlags: {
            ...DEFAULT_FEATURE_FLAGS,
            ...appPrefs?.featureFlags,
            multiWorkspacePoc: true,
          },
        })
      }
      await addFromDirectory.mutateAsync({ body: { path } })
      trackProductTaskFinished(analyticsTask, 'success')
      dispatchFlowEvent({ type: 'operation-succeeded' })
    }
    catch (error) {
      dispatchFlowEvent({ type: 'operation-failed' })
      trackProductTaskFinished(
        analyticsTask,
        'failed',
        classifyProductAnalyticsFailure(error),
      )
      throw error
    }
  }, [addFromDirectory, appPrefs, dispatchFlowEvent, savePreferences])

  // Always-import-as-single-folder: use the plain create endpoint so the result
  // is deterministic regardless of the experimental flag (from-directory would
  // route to multi-folder when the flag is on).
  const addAsSingleFolder = useCallback(async () => {
    const state = flowStateRef.current
    if (state.kind !== 'cradle-workspace') {
      return
    }
    const { path } = state
    if (!dispatchFlowEvent({ type: 'add-single-folder' })) {
      return
    }
    const analyticsTask = trackProductTaskStarted({
      feature_domain: 'workspace',
      task_kind: 'workspace_add',
      task_variant: 'local',
    })
    try {
      const name = path.split('/').filter(Boolean).pop() ?? path
      await createWorkspace.mutateAsync({ body: { name, locator: { nodeId: 'local', path } } })
      trackProductTaskFinished(analyticsTask, 'success')
      dispatchFlowEvent({ type: 'operation-succeeded' })
    }
    catch (error) {
      dispatchFlowEvent({ type: 'operation-failed' })
      trackProductTaskFinished(
        analyticsTask,
        'failed',
        classifyProductAnalyticsFailure(error),
      )
      throw error
    }
  }, [createWorkspace, dispatchFlowEvent])

  const createFromLocator = useCallback(async (input: CreateWorkspaceInput) => {
    if (!dispatchFlowEvent({ type: 'create-workspace', nodeId: input.locator.nodeId })) {
      return
    }
    const taskVariant = input.locator.nodeId === 'local' ? 'local' : 'remote'
    const analyticsTask = trackProductTaskStarted({
      feature_domain: 'workspace',
      task_kind: 'workspace_add',
      task_variant: taskVariant,
    })
    try {
      await createWorkspace.mutateAsync({ body: input })
      trackProductTaskFinished(analyticsTask, 'success')
      dispatchFlowEvent({ type: 'operation-succeeded' })
    }
    catch (error) {
      dispatchFlowEvent({ type: 'operation-failed' })
      trackProductTaskFinished(
        analyticsTask,
        'failed',
        classifyProductAnalyticsFailure(error),
      )
      throw error
    }
  }, [createWorkspace, dispatchFlowEvent])

  return {
    addFromPicker,
    createFromLocator,
    adding,
    recognition,
    dismissRecognition,
    projectPrompt,
    dismissProjectPrompt,
    addAsWorkspaceLocation,
    openMountedWorkspace,
    openAsCradleWorkspace,
    addAsSingleFolder,
  }
}

export function useDeleteWorkspace() {
  const queryClient = useQueryClient()

  const { mutateAsync: remove } = useMutation({
    ...deleteWorkspacesByWorkspaceIdMutation(),
    onSuccess: async (result) => {
      for (const sessionId of result.removedSessionIds) {
        dropSessionProjection(queryClient, sessionId)
        queryClient.removeQueries({ queryKey: getSessionsByIdWorkQueryKey({ path: { id: sessionId } }) })
      }
      for (const workId of result.removedWorkIds) {
        queryClient.removeQueries({ queryKey: getWorksByIdQueryKey({ path: { id: workId } }) })
      }
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: WORKSPACES_QUERY_KEY }),
        refreshSessionLists(queryClient),
        queryClient.invalidateQueries({ queryKey: getWorksQueryKey() }),
      ])
    },
  })

  return { remove }
}

export function useToggleWorkspacePin() {
  const queryClient = useQueryClient()

  const { mutate: togglePin } = useMutation({
    ...patchWorkspacesByWorkspaceIdMutation(),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: WORKSPACES_QUERY_KEY }),
  })

  return { togglePin }
}
