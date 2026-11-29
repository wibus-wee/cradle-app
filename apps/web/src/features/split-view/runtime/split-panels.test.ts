import type { DockviewApi } from 'dockview-react'
import { createDockview } from 'dockview-react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { addSplitPanel } from './split-panels'

describe('split tab groups', () => {
  let api: DockviewApi
  let element: HTMLDivElement
  beforeEach(() => {
    element = document.createElement('div')
    document.body.append(element)
    api = createDockview(element, {
      createComponent: () => ({ element: document.createElement('div') }),
    })
    api.layout(1000, 600)
  })
  afterEach(() => { api.dispose(); element.remove() })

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
