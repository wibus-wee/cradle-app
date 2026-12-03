import type { DockviewApi, DockviewGroupPanel } from 'dockview-react'

import type { SplitDirection } from '../model/split-direction'
import type { SplitPaneParams } from './split-pane-content'
import { SPLIT_PANE_COMPONENT } from './split-pane-content'

/**
 * Add a pane's panel to a live dockview. The pane must already exist in the
 * store — the panel component resolves its route from there.
 */
export function addSplitPanel(
  api: DockviewApi,
  paneId: string,
  direction: SplitDirection | 'within',
  referenceGroup?: DockviewGroupPanel,
): boolean {
  const existing = api.getPanel(paneId)
  if (existing) {
    existing.api.setActive()
    return false
  }

  const params: SplitPaneParams = { paneId }
  api.addPanel({
    id: paneId,
    component: SPLIT_PANE_COMPONENT,
    title: paneId,
    params,
    position: referenceGroup ? { direction, referenceGroup } : { direction },
  })
  return true
}
