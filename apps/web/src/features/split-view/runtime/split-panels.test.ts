import type { DockviewApi } from 'dockview-react'
import { createDockview } from 'dockview-react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { HOME_SURFACE } from '~/navigation/surface-identity'
import { useSurfaceStore } from '~/navigation/surface-store'

import { openRouteInSplit } from '../split-commands'
import { useSplitWorkspaceStore } from '../store/split-workspace-store'
import { registerSplitDockviewApi } from './split-dockview-registry'
import { addSplitPanel } from './split-panels'

describe('split tab groups', () => {
  let api: DockviewApi
  let element: HTMLDivElement
  let unregister: (() => void) | undefined
  beforeEach(() => {
    element = document.createElement('div')
    document.body.append(element)
    api = createDockview(element, {
      createComponent: () => ({ element: document.createElement('div'), init() {} }),
    })
    api.layout(1000, 600)
  })
  afterEach(() => { unregister?.(); unregister = undefined; api.dispose(); element.remove() })

  it('keeps existing window tabs in the original group on the first split', () => {
    useSurfaceStore.setState({ surfaces: [HOME_SURFACE] })
    useSplitWorkspaceStore.setState({ workspaces: {} })
    const surfaces = useSurfaceStore.getState()
    surfaces.syncSurface({ id: 'usage', kind: 'usage', title: 'Usage', route: { to: '/usage' }, closable: true })
    surfaces.syncSurface({ id: 'automation', kind: 'automation', title: 'Automations', route: { to: '/automation' }, closable: true })
    useSplitWorkspaceStore.getState().ensureWorkspace(HOME_SURFACE.id, HOME_SURFACE.route)
    addSplitPanel(api, HOME_SURFACE.id, 'right')
    unregister = registerSplitDockviewApi(HOME_SURFACE.id, api)

    expect(openRouteInSplit(HOME_SURFACE.id, { route: { to: '/usage' }, direction: 'right' })).toBe(true)

    const workspace = useSplitWorkspaceStore.getState().workspaces[HOME_SURFACE.id]
    const originalGroup = api.getPanel(HOME_SURFACE.id)!.group
    expect(api.groups).toHaveLength(2)
    expect(originalGroup.panels.map(panel => workspace.panes[panel.id].route.to)).toEqual(['/', '/automation'])
    expect(originalGroup.activePanel?.id).toBe(HOME_SURFACE.id)
    expect(workspace.panes[api.activePanel!.id].route.to).toBe('/usage')
    expect(new Set(api.panels.map(panel => panel.id)).size).toBe(3)
  })

  it('selects tabs in one group without changing the other group', () => {
    addSplitPanel(api, 'left', 'right')
    const left = api.getPanel('left')!
    addSplitPanel(api, 'right', 'right', left.group)
    const right = api.getPanel('right')!
    addSplitPanel(api, 'left-second', 'within', left.group)
    expect(api.groups).toHaveLength(2)
    expect(left.group.activePanel?.id).toBe('left-second')
    expect(right.group.activePanel?.id).toBe('right')
    left.api.setActive()
    expect(left.group.activePanel?.id).toBe('left')
    expect(right.group.activePanel?.id).toBe('right')
  })

  it('moves a tab between groups, collapses the empty group, and restores the tab order', () => {
    addSplitPanel(api, 'first', 'right')
    addSplitPanel(api, 'second', 'right', api.activeGroup)
    const first = api.getPanel('first')!
    api.getPanel('second')!.api.moveTo({ group: first.group, position: 'center' })
    expect(api.groups).toHaveLength(1)
    expect(api.groups[0].panels.map(panel => panel.id)).toEqual(['first', 'second'])
    const saved = api.toJSON()
    api.clear()
    api.fromJSON(saved)
    expect(api.groups[0].panels.map(panel => panel.id)).toEqual(['first', 'second'])
    expect(api.activePanel?.id).toBe('second')
  })
})
