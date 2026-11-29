import type { DockviewApi, DockviewGroupPanel } from 'dockview-react'
import { useSyncExternalStore } from 'react'

export interface SplitTabGroup {
  id: string
  paneIds: string[]
  activePaneId: string | null
  focused: boolean
  /** Viewport x-coordinate, shared with the window tab bar (not a ratio). */
  left: number
  width: number
}

const EMPTY_GROUPS: SplitTabGroup[] = []
const groupSnapshots = new Map<string, SplitTabGroup[]>()
const listeners = new Set<() => void>()
function subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener) } }

export function useSplitTabGroups(surfaceId: string | null): SplitTabGroup[] {
  return useSyncExternalStore(subscribe, () => surfaceId ? groupSnapshots.get(surfaceId) ?? EMPTY_GROUPS : EMPTY_GROUPS, () => EMPTY_GROUPS)
}

/**
 * Transient (never persisted) registry of live `DockviewApi` instances keyed
 * by surface id. Lets code outside the dockview component tree — global
 * keyboard commands, the surface bar's tab-drop path — command a specific
 * split workspace without threading the api through props.
 */
const registry = new Map<string, DockviewApi>()

export function registerSplitDockviewApi(surfaceId: string, api: DockviewApi): () => void {
  registry.set(surfaceId, api)
  const dimensions = new Map<DockviewGroupPanel, () => void>()
  let geometryQueued = false
  let disposed = false
  const scheduleGeometry = () => {
    if (geometryQueued) { return }
    geometryQueued = true
    // A group emits before its siblings have finished laying out. Read their
    // final coordinates together, before paint, without waiting for sash-up.
    queueMicrotask(() => {
      geometryQueued = false
      if (!disposed) { sync() }
    })
  }
  const sync = () => {
    for (const [group, dispose] of dimensions) {
      if (!api.groups.includes(group)) {
        dispose()
        dimensions.delete(group)
      }
    }
    for (const group of api.groups) {
      if (!dimensions.has(group)) {
        const subscription = group.api.onDidDimensionsChange(scheduleGeometry)
        dimensions.set(group, () => subscription.dispose())
      }
    }
    const groups = [...api.groups].sort((a, b) => {
      const left = a.element.getBoundingClientRect()
      const right = b.element.getBoundingClientRect()
      return left.top - right.top || left.left - right.left
    }).map(group => ({
      id: group.id,
      paneIds: group.panels.map(panel => panel.id),
      activePaneId: group.activePanel?.id ?? null,
      focused: api.activeGroup?.id === group.id,
      left: group.element.getBoundingClientRect().left,
      width: group.api.width,
    }))
    if (JSON.stringify(groups) === JSON.stringify(groupSnapshots.get(surfaceId))) { return }
    groupSnapshots.set(surfaceId, groups)
    listeners.forEach(listener => listener())
  }
  const layout = api.onDidLayoutChange(sync)
  const active = api.onDidActivePanelChange(sync)
  const added = api.onDidAddGroup(sync)
  const removed = api.onDidRemoveGroup(sync)
  sync()
  return () => {
    disposed = true
    layout.dispose()
    active.dispose()
    added.dispose()
    removed.dispose()
    dimensions.forEach(dispose => dispose())
    if (registry.get(surfaceId) === api) {
      registry.delete(surfaceId)
      groupSnapshots.delete(surfaceId)
      listeners.forEach(listener => listener())
    }
  }
}

export function getSplitDockviewApi(surfaceId: string): DockviewApi | undefined {
  return registry.get(surfaceId)
}

/**
 * Group under the pointer, for drag sources that are not HTML5 drags (dockview
 * resolves those itself). Falls back to the active group so a release over
 * chrome that belongs to the surface still lands somewhere sensible.
 */
export function findSplitGroupAtPoint(
  surfaceId: string,
  clientX: number,
  clientY: number,
): DockviewGroupPanel | undefined {
  const api = registry.get(surfaceId)
  if (!api) {
    return undefined
  }

  for (const group of api.groups) {
    const rect = group.element.getBoundingClientRect()
    if (
      clientX >= rect.left
      && clientX <= rect.right
      && clientY >= rect.top
      && clientY <= rect.bottom
    ) {
      return group
    }
  }

  return api.activeGroup ?? api.groups[0]
}
