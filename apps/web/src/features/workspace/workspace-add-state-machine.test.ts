import { describe, expect, it } from 'vitest'

import type { PostWorkspacesInspectDirectoryResponse } from '~/api-gen/types.gen'
import {
  normalizeRepoKey,
  parseRepoKey,
  repoDisplayNameFromKey,
  repoOriginDisplayLabel,
  workspaceRepoKey,
} from '~/lib/repo-identity'

import type { Workspace } from './types'
import {
  initialWorkspaceAddFlowState,
  isWorkspaceAddFlowBusy,
  resolveWorkspaceProjectState,
  transitionWorkspaceAddFlow,
  workspaceProjectPromptFromState,
} from './workspace-add-state-machine'

function makeWorkspace(
  id: string,
  nodeId: string,
  originUrl: string,
): Workspace {
  return {
    id,
    name: 'cradle-app',
    locator: { nodeId, path: nodeId === 'local' ? '/home/user/cradle-app' : '/Users/user/cradle-app' },
    gitIdentity: { originUrl },
    identifier: id,
    availability: nodeId === 'local' ? 'available' : 'remote',
    multiFolder: false,
    pinned: 0,
    createdAt: 0,
    updatedAt: 0,
  }
}

function inspect(overrides: Partial<PostWorkspacesInspectDirectoryResponse> = {}) {
  return {
    path: '/tmp/cradle-app',
    cradleWorkspaceDetected: false,
    config: null,
    configValid: false,
    configError: null,
    featureFlagEnabled: false,
    alreadyImported: false,
    existingWorkspaceId: null,
    gitIdentity: { originUrl: 'https://github.com/wibus/cradle-app.git' },
    recommendedAction: 'single-folder',
    ...overrides,
  } satisfies PostWorkspacesInspectDirectoryResponse
}

function inspectDirectory(
  inspection = inspect(),
  workspaces: readonly Workspace[] = [],
) {
  let state = transitionWorkspaceAddFlow(initialWorkspaceAddFlowState, { type: 'picker-opened' })
  state = transitionWorkspaceAddFlow(state, { type: 'directory-selected', path: inspection.path })
  return transitionWorkspaceAddFlow(state, { type: 'inspection-succeeded', inspection, workspaces })
}

describe('workspace project identity', () => {
  it('keeps a new Git repository separate until an origin match exists', () => {
    expect(resolveWorkspaceProjectState(inspect(), [])).toEqual({ kind: 'new-project' })
  })

  it('recognizes local and remote mounts with equivalent origins as one project', () => {
    const local = makeWorkspace('local-copy', 'local', 'git@github.com:wibus/cradle-app.git')
    const remote = makeWorkspace('remote-copy', 'node-mac', 'https://github.com/Wibus/cradle-app')
    const state = inspectDirectory(inspect(), [local, remote])

    expect(state).toEqual({
      kind: 'existing-project',
      path: '/tmp/cradle-app',
      originUrl: 'https://github.com/wibus/cradle-app.git',
      workspaces: [local, remote],
    })
    expect(state.kind === 'existing-project' && state.workspaces.map(workspace => workspace.id))
      .toEqual(['local-copy', 'remote-copy'])
  })

  it('matches sanitized single-label SSH aliases as the same project', () => {
    const existing = makeWorkspace('internal-copy', 'local', 'code:team/app.git')

    expect(resolveWorkspaceProjectState(
      inspect({ gitIdentity: { originUrl: 'code:team/app.git' } }),
      [existing],
    )).toMatchObject({ kind: 'existing-project', workspaces: [existing] })
  })

  it('does not match a single-label SSH alias across Nodes with unknown host identities', () => {
    const remote = makeWorkspace('remote-copy', 'node-mac', 'git@code:team/app.git')

    expect(resolveWorkspaceProjectState(
      inspect({ gitIdentity: { originUrl: 'code:team/app.git' } }),
      [remote],
    )).toEqual({ kind: 'new-project' })
  })

  it('scopes alias keys by Node while keeping them parseable for same-Node grouping', () => {
    const localAliasKey = workspaceRepoKey({ originUrl: 'code:team/app.git', nodeId: 'local' })!
    const remoteAliasKey = workspaceRepoKey({ originUrl: 'git@code:team/app.git', nodeId: 'node-mac' })!

    expect(localAliasKey).not.toBe(remoteAliasKey)
    expect(workspaceRepoKey({ originUrl: 'git@code:team/app.git', nodeId: 'local' })).toBe(localAliasKey)
    expect(workspaceRepoKey({ originUrl: 'SSH://git@code/team/app.git', nodeId: 'local' })).toBe(localAliasKey)
    expect(parseRepoKey(localAliasKey)).toEqual({ host: 'code', owner: 'team', repo: 'app' })
    expect(repoDisplayNameFromKey(localAliasKey)).toBe('app')
  })

  it('keeps absolute and home-relative SCP origins distinct without breaking GitHub equivalents', () => {
    const absolute = normalizeRepoKey('git@code.example.com:/team/app.git')
    const homeRelative = normalizeRepoKey('git@code.example.com:team/app.git')

    expect(absolute).not.toBe(homeRelative)
    expect(normalizeRepoKey('git@github.com:wibus/cradle-app.git'))
      .toBe(normalizeRepoKey('https://github.com/wibus/cradle-app.git'))
  })

  it('preserves path case for non-GitHub origins and folds GitHub path case', () => {
    expect(normalizeRepoKey('https://Git.Example.com/Team/App.git')).toBe('git.example.com/Team/App')
    expect(normalizeRepoKey('https://git.example.com/Team/App.git'))
      .not
      .toBe(normalizeRepoKey('https://git.example.com/team/app.git'))
    expect(normalizeRepoKey('git@github.com:Wibus/Cradle-App.git'))
      .toBe(normalizeRepoKey('https://github.com/wibus/cradle-app.git'))
    const upperExplicitPortOrigin = 'ssh://git@github.com:22/Team/App.git'
    const lowerExplicitPortOrigin = 'ssh://git@github.com:22/team/app.git'
    expect(normalizeRepoKey(upperExplicitPortOrigin)).toBe('github.com:22/team/app')
    expect(workspaceRepoKey({ originUrl: upperExplicitPortOrigin, nodeId: 'local' }))
      .toBe(workspaceRepoKey({ originUrl: lowerExplicitPortOrigin, nodeId: 'node-mac' }))
    expect(workspaceRepoKey({ originUrl: upperExplicitPortOrigin, nodeId: 'local' }))
      .not
      .toBe(workspaceRepoKey({ originUrl: 'ssh://git@github.com:2222/team/app.git', nodeId: 'node-mac' }))
  })

  it('prefers an exact mounted workspace over origin-level matching', () => {
    const existing = makeWorkspace('mounted-copy', 'local', 'https://github.com/wibus/cradle-app')
    expect(inspectDirectory(inspect({ existingWorkspaceId: existing.id }), [existing]))
      .toEqual({ kind: 'already-mounted', path: '/tmp/cradle-app', workspaceId: existing.id })
  })

  it('does not infer cross-machine identity from a repository-root fallback', () => {
    const pathOnly = makeWorkspace('path-only', 'node-mac', '')
    pathOnly.gitIdentity = { repoRoot: '/home/user/cradle-app' }
    expect(resolveWorkspaceProjectState(inspect({ gitIdentity: { repoRoot: '/home/user/cradle-app' } }), [pathOnly]))
      .toEqual({ kind: 'new-project' })
  })

  it('formats repository origins without exposing URL credentials', () => {
    expect(repoOriginDisplayLabel('https://user:token@github.com/wibus/cradle-app.git'))
      .toBe('github.com/wibus/cradle-app')
    expect(repoOriginDisplayLabel('git@github.com:wibus/cradle-app.git'))
      .toBe('github.com/wibus/cradle-app')
    expect(normalizeRepoKey('https://user:token@github.com/wibus/cradle-app.git'))
      .toBe(normalizeRepoKey('git@github.com:wibus/cradle-app.git'))
    expect(repoOriginDisplayLabel('file:///Users/dev/cradle-app')).toBeNull()
    expect(repoOriginDisplayLabel('/Users/dev/cradle-app')).toBeNull()
  })
})

describe('workspace add state machine', () => {
  it('rejects duplicate picker events while a selection is already in progress', () => {
    const choosing = transitionWorkspaceAddFlow(initialWorkspaceAddFlowState, { type: 'picker-opened' })
    expect(transitionWorkspaceAddFlow(choosing, { type: 'picker-opened' })).toBe(choosing)
  })

  it('moves through inspect, add-location, and success as distinct operation states', () => {
    const remote = makeWorkspace('remote-copy', 'node-mac', 'https://github.com/wibus/cradle-app')
    let state = inspectDirectory(inspect(), [remote])
    expect(state.kind).toBe('existing-project')
    expect(isWorkspaceAddFlowBusy(state)).toBe(false)

    state = transitionWorkspaceAddFlow(state, { type: 'add-project-location' })
    expect(state).toMatchObject({ kind: 'creating', operation: 'add-project-location' })
    expect(workspaceProjectPromptFromState(state)).toMatchObject({ kind: 'existing-project', workspaces: [remote] })
    expect(isWorkspaceAddFlowBusy(state)).toBe(true)

    state = transitionWorkspaceAddFlow(state, { type: 'operation-succeeded' })
    expect(state).toEqual(initialWorkspaceAddFlowState)
  })

  it('restores the project decision after a failed location add', () => {
    const existing = inspectDirectory(inspect(), [makeWorkspace('remote-copy', 'node-mac', 'https://github.com/wibus/cradle-app')])
    const creating = transitionWorkspaceAddFlow(existing, { type: 'add-project-location' })
    expect(transitionWorkspaceAddFlow(creating, { type: 'operation-failed' })).toEqual(existing)
  })

  it('imports a new project and restores Cradle Workspace recognition after failure', () => {
    const newProject = inspectDirectory(inspect(), [])
    const importing = transitionWorkspaceAddFlow(newProject, { type: 'import-new-project' })
    expect(importing).toMatchObject({ kind: 'creating', operation: 'import-new-project' })
    expect(transitionWorkspaceAddFlow(importing, { type: 'operation-succeeded' }))
      .toEqual(initialWorkspaceAddFlowState)

    const cradleWorkspace = inspectDirectory(inspect({ cradleWorkspaceDetected: true }))
    const opening = transitionWorkspaceAddFlow(cradleWorkspace, { type: 'open-cradle-workspace' })
    expect(transitionWorkspaceAddFlow(opening, { type: 'operation-failed' })).toEqual(cradleWorkspace)
  })

  it('only opens the exact already-mounted workspace selected by inspection', () => {
    const mounted = inspectDirectory(inspect({ existingWorkspaceId: 'workspace-id' }))
    expect(transitionWorkspaceAddFlow(mounted, { type: 'open-existing-workspace', workspaceId: 'other-id' }))
      .toBe(mounted)
    expect(transitionWorkspaceAddFlow(mounted, { type: 'open-existing-workspace', workspaceId: 'workspace-id' }))
      .toEqual(initialWorkspaceAddFlowState)
  })

  it('models remote creation separately without merging it into a project identity', () => {
    const creating = transitionWorkspaceAddFlow(initialWorkspaceAddFlowState, {
      type: 'create-workspace',
      nodeId: 'node-mac',
    })
    expect(creating).toEqual({ kind: 'creating', operation: 'create-remote-workspace', resume: null })
    expect(transitionWorkspaceAddFlow(creating, { type: 'operation-failed' }))
      .toEqual(initialWorkspaceAddFlowState)
  })

  it('rejects events that are illegal for the current state', () => {
    const idle = initialWorkspaceAddFlowState
    expect(transitionWorkspaceAddFlow(idle, { type: 'add-project-location' })).toBe(idle)
    const choosing = transitionWorkspaceAddFlow(idle, { type: 'picker-opened' })
    expect(transitionWorkspaceAddFlow(choosing, { type: 'operation-succeeded' })).toBe(choosing)
    const inspecting = transitionWorkspaceAddFlow(choosing, { type: 'directory-selected', path: '/tmp/repo' })
    expect(transitionWorkspaceAddFlow(inspecting, { type: 'open-cradle-workspace' })).toBe(inspecting)
  })
})
