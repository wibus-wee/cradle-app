import type { PostWorkspacesInspectDirectoryResponse } from '~/api-gen/types.gen'
import type { Workspace } from '~/features/workspace/types'
import { LOCAL_WORKSPACE_NODE_ID } from '~/features/workspace/types'
import { workspaceRepoKey } from '~/lib/repo-identity'

export type WorkspaceProjectState
  = | { kind: 'new-project' }
    | { kind: 'existing-project', originUrl: string, workspaces: Workspace[] }
    | { kind: 'already-mounted', workspaceId: string }

export type WorkspaceProjectPrompt
  = | { kind: 'already-mounted', path: string, workspaceId: string }
    | { kind: 'existing-project', path: string, originUrl: string, workspaces: Workspace[] }

export type WorkspaceRecognition = {
  path: string
  inspection: PostWorkspacesInspectDirectoryResponse
}

type WorkspaceAddDecisionState
  = | { kind: 'new-project', path: string }
    | WorkspaceProjectPrompt
    | { kind: 'cradle-workspace', path: string, inspection: PostWorkspacesInspectDirectoryResponse }

type WorkspaceAddResumeState = Exclude<WorkspaceAddDecisionState, { kind: 'new-project' }>

export type WorkspaceAddOperation
  = | 'import-new-project'
    | 'add-project-location'
    | 'open-cradle-workspace'
    | 'add-single-folder'
    | 'create-local-workspace'
    | 'create-remote-workspace'

export type WorkspaceAddFlowState
  = | { kind: 'idle' }
    | { kind: 'choosing-directory' }
    | { kind: 'inspecting', path: string }
    | WorkspaceAddDecisionState
    | { kind: 'creating', operation: WorkspaceAddOperation, resume: WorkspaceAddResumeState | null }

export type WorkspaceAddFlowEvent
  = | { type: 'picker-opened' }
    | { type: 'directory-selected', path: string }
    | { type: 'directory-selection-cancelled' }
    | { type: 'directory-selection-failed' }
    | { type: 'inspection-succeeded', inspection: PostWorkspacesInspectDirectoryResponse, workspaces: readonly Workspace[] }
    | { type: 'inspection-failed' }
    | { type: 'import-new-project' }
    | { type: 'add-project-location' }
    | { type: 'open-cradle-workspace' }
    | { type: 'add-single-folder' }
    | { type: 'create-workspace', nodeId: string }
    | { type: 'open-existing-workspace', workspaceId: string }
    | { type: 'operation-succeeded' }
    | { type: 'operation-failed' }
    | { type: 'dismiss' }

export const initialWorkspaceAddFlowState: WorkspaceAddFlowState = { kind: 'idle' }

export function resolveWorkspaceProjectState(
  inspection: PostWorkspacesInspectDirectoryResponse,
  workspaces: readonly Workspace[],
): WorkspaceProjectState {
  if (inspection.existingWorkspaceId) {
    return { kind: 'already-mounted', workspaceId: inspection.existingWorkspaceId }
  }

  const originUrl = inspection.gitIdentity.originUrl
  const repoKey = workspaceRepoKey({ originUrl, nodeId: LOCAL_WORKSPACE_NODE_ID })
  if (!repoKey || !originUrl) {
    return { kind: 'new-project' }
  }

  const replicas = workspaces.filter(
    workspace => workspaceRepoKey({
      ...workspace.gitIdentity,
      nodeId: workspace.locator.nodeId,
    }) === repoKey,
  )
  return replicas.length > 0
    ? { kind: 'existing-project', originUrl, workspaces: [...replicas] }
    : { kind: 'new-project' }
}

export function transitionWorkspaceAddFlow(
  state: WorkspaceAddFlowState,
  event: WorkspaceAddFlowEvent,
): WorkspaceAddFlowState {
  switch (event.type) {
    case 'picker-opened':
      return state.kind === 'idle' ? { kind: 'choosing-directory' } : state

    case 'directory-selected':
      return state.kind === 'choosing-directory'
        ? { kind: 'inspecting', path: event.path }
        : state

    case 'directory-selection-cancelled':
    case 'directory-selection-failed':
      return state.kind === 'choosing-directory' ? initialWorkspaceAddFlowState : state

    case 'inspection-succeeded': {
      if (state.kind !== 'inspecting') {
        return state
      }
      const { inspection, workspaces } = event
      const projectState = resolveWorkspaceProjectState(inspection, workspaces)
      if (projectState.kind === 'already-mounted') {
        return { kind: 'already-mounted', path: inspection.path, workspaceId: projectState.workspaceId }
      }
      if (inspection.cradleWorkspaceDetected) {
        return { kind: 'cradle-workspace', path: inspection.path, inspection }
      }
      return projectState.kind === 'existing-project'
        ? { kind: 'existing-project', path: inspection.path, originUrl: projectState.originUrl, workspaces: projectState.workspaces }
        : { kind: 'new-project', path: inspection.path }
    }

    case 'inspection-failed':
      return state.kind === 'inspecting' ? initialWorkspaceAddFlowState : state

    case 'import-new-project':
      return state.kind === 'new-project'
        ? { kind: 'creating', operation: 'import-new-project', resume: null }
        : state

    case 'add-project-location':
      return state.kind === 'existing-project'
        ? { kind: 'creating', operation: 'add-project-location', resume: state }
        : state

    case 'open-cradle-workspace':
    case 'add-single-folder':
      return state.kind === 'cradle-workspace'
        ? { kind: 'creating', operation: event.type, resume: state }
        : state

    case 'create-workspace':
      return state.kind === 'idle'
        ? {
            kind: 'creating',
            operation: event.nodeId === 'local' ? 'create-local-workspace' : 'create-remote-workspace',
            resume: null,
          }
        : state

    case 'open-existing-workspace':
      return state.kind === 'already-mounted' && state.workspaceId === event.workspaceId
        ? initialWorkspaceAddFlowState
        : state

    case 'operation-succeeded':
      return state.kind === 'creating' ? initialWorkspaceAddFlowState : state

    case 'operation-failed':
      return state.kind === 'creating' ? state.resume ?? initialWorkspaceAddFlowState : state

    case 'dismiss':
      return state.kind === 'existing-project'
        || state.kind === 'already-mounted'
        || state.kind === 'cradle-workspace'
        ? initialWorkspaceAddFlowState
        : state
  }
}

export function workspaceProjectPromptFromState(
  state: WorkspaceAddFlowState,
): WorkspaceProjectPrompt | null {
  const decisionState = state.kind === 'creating' ? state.resume : state
  return decisionState?.kind === 'existing-project' || decisionState?.kind === 'already-mounted'
    ? decisionState
    : null
}

export function workspaceRecognitionFromState(
  state: WorkspaceAddFlowState,
): WorkspaceRecognition | null {
  const decisionState = state.kind === 'creating' ? state.resume : state
  return decisionState?.kind === 'cradle-workspace'
    ? { path: decisionState.path, inspection: decisionState.inspection }
    : null
}

export function isWorkspaceAddFlowBusy(state: WorkspaceAddFlowState): boolean {
  return state.kind === 'choosing-directory' || state.kind === 'inspecting' || state.kind === 'creating'
}
