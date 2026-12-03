import type { DockviewGroupPanel } from 'dockview-react'

import type { SurfaceRoute } from '~/navigation/surface-identity'
import { surfaceIdForRoute } from '~/navigation/surface-identity'
import { useSurfaceStore } from '~/navigation/surface-store'

import { clearSplitDropHover } from './dnd/split-drop-hover'
import type { SplitDropPoint } from './dnd/split-drop-target'
import { resolveSplitDropTarget } from './dnd/split-drop-target'
import type { SplitDirection } from './model/split-direction'
import { getSplitDockviewApi } from './runtime/split-dockview-registry'
import { animateSplitLayout, captureSplitLayout } from './runtime/split-layout-motion'
import { addSplitPanel } from './runtime/split-panels'
import {
  isSplitWorkspace,
  readSplitPaneByRoute,
  readSplitWorkspace,
  useSplitWorkspaceStore,
} from './store/split-workspace-store'

/**
 * Imperative entry points into the split view, for callers outside the split
 * component tree: the surface bar, sidebar drag sources and global keyboard
 * commands.
 */

/**
 * Open `route` as a split pane inside a surface. Registers the pane in the
 * store first (so the panel component can resolve its route), then adds the
 * dockview panel. Returns `false` when the route is already on screen or the
 * surface has no live dock.
 */
export function openRouteInSplit(
  surfaceId: string,
  input: { route: SurfaceRoute, direction: SplitDirection | 'within', referenceGroup?: DockviewGroupPanel },
): boolean {
  const store = useSplitWorkspaceStore.getState()
  const api = getSplitDockviewApi(surfaceId)
  if (!api) {
    return false
  }

  // Existing top-level tabs become the first group's tabs on the first split.
  // The window keeps a single tab row rather than adding pane-local headers.
  const workspace = readSplitWorkspace(surfaceId)
  if (input.direction !== 'within' && workspace && Object.keys(workspace.panes).length === 1) {
    const primaryGroup = api.getPanel(workspace.primaryPaneId)?.group
    for (const surface of useSurfaceStore.getState().surfaces) {
      if (surface.id === surfaceId || surface.kind === 'settings' || surfaceIdForRoute(surface.route) === surfaceIdForRoute(input.route)) { continue }
      const id = store.registerPane(surfaceId, surface.route)
      if (id) { addSplitPanel(api, id, 'within', primaryGroup) }
    }
    api.getPanel(workspace.primaryPaneId)?.api.setActive()
  }

  const paneId = store.registerPane(surfaceId, input.route)
  if (!paneId) {
    // Already open — surface it instead of stacking a duplicate.
    const existingPane = readSplitPaneByRoute(surfaceId, input.route)
    if (existingPane) {
      api.getPanel(existingPane.id)?.api.setActive()
    }
    return false
  }

  const before = captureSplitLayout(api)
  const added = addSplitPanel(api, paneId, input.direction, input.referenceGroup ?? api.activeGroup)
  if (!added) {
    store.forgetPane(surfaceId, paneId)
    return false
  }
  animateSplitLayout(api, before)
  return true
}

/**
 * Resolve the surface under the pointer and split the dragged route into it.
 * Returns `false` when the release did not land on a splittable surface, so
 * the caller can fall back to its own drop behaviour (reorder, tear-off).
 */
export function dropSurfaceRouteAtPoint(point: SplitDropPoint): boolean {
  clearSplitDropHover()

  const target = resolveSplitDropTarget(point)
  if (!target) {
    return false
  }
  return openRouteInSplit(target.surfaceId, {
    route: point.route,
    direction: target.direction,
    referenceGroup: target.referenceGroup,
  })
}

export function focusSplitPane(surfaceId: string, paneId: string): void {
  getSplitDockviewApi(surfaceId)?.getPanel(paneId)?.api.setActive()
  useSplitWorkspaceStore.getState().focusPane(surfaceId, paneId)
}

/** Replace the route rendered by one secondary pane while preserving its layout slot. */
export function replaceSplitPaneRoute(
  surfaceId: string,
  paneId: string,
  route: SurfaceRoute,
): boolean {
  const workspace = readSplitWorkspace(surfaceId)
  if (!workspace || paneId === workspace.primaryPaneId || !workspace.panes[paneId]) {
    return false
  }
  useSplitWorkspaceStore.getState().updatePaneRoute(surfaceId, paneId, route)
  return true
}

/** Close a specific secondary pane through Dockview so layout and store stay in sync. */
export function closeSplitPaneById(surfaceId: string, paneId: string): boolean {
  const workspace = readSplitWorkspace(surfaceId)
  if (!workspace || paneId === workspace.primaryPaneId || !workspace.panes[paneId]) {
    return false
  }
  const api = getSplitDockviewApi(surfaceId)
  const panel = api?.getPanel(paneId)
  if (!api || !panel) {
    return false
  }
  const before = captureSplitLayout(api)
  api.removePanel(panel)
  useSurfaceStore.getState().closeSurface(surfaceIdForRoute(workspace.panes[paneId].route))
  animateSplitLayout(api, before)
  return true
}

/**
 * VS Code-style Cmd+W: close the focused pane before the whole tab. Returns
 * `false` when the surface is down to its primary pane, the caller's signal to
 * close the surface itself.
 */
export function closeFocusedSplitPane(surfaceId: string): boolean {
  const workspace = readSplitWorkspace(surfaceId)
  if (!workspace || !isSplitWorkspace(workspace) || workspace.focusedPaneId === workspace.primaryPaneId) {
    return false
  }
  return closeSplitPaneById(surfaceId, workspace.focusedPaneId)
}
