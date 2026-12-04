import { beforeEach, describe, expect, it, vi } from 'vitest'

import { useLayoutStore } from './layout'

describe('layout store updates', () => {
  beforeEach(() => {
    useLayoutStore.setState({
      asideOpen: false,
      asideActiveTab: 'files',
      browserPanelRatio: 0.4,
      bottomPanelOpen: true,
    })
  })

  it('does not notify subscribers when the clamped browser panel ratio is unchanged', () => {
    const listener = vi.fn()
    const unsubscribe = useLayoutStore.subscribe(listener)

    useLayoutStore.getState().setBrowserPanelRatio(0.4)

    unsubscribe()
    expect(listener).not.toHaveBeenCalled()
  })

  it('starts with the bottom panel closed while preserving explicit opening', async () => {
    const storageKey = 'cradle:layout:v1'
    const previousStorageValue = localStorage.getItem(storageKey)
    const globalLayoutStore = globalThis as typeof globalThis & {
      __CRADLE_LAYOUT_STORE__?: typeof useLayoutStore
    }
    const previousStore = globalLayoutStore.__CRADLE_LAYOUT_STORE__

    try {
      localStorage.setItem(storageKey, JSON.stringify({ state: { bottomPanelOpen: true }, version: 2 }))
      delete globalLayoutStore.__CRADLE_LAYOUT_STORE__
      vi.resetModules()
      const { useLayoutStore: migratedStore } = await import('./layout')

      expect(migratedStore.getState().bottomPanelOpen).toBe(false)
      migratedStore.getState().toggleBottomPanel()
      expect(migratedStore.getState().bottomPanelOpen).toBe(true)

      localStorage.removeItem(storageKey)
      delete globalLayoutStore.__CRADLE_LAYOUT_STORE__
      vi.resetModules()
      const { useLayoutStore: freshStore } = await import('./layout')

      expect(freshStore.getState().bottomPanelOpen).toBe(false)
    }
    finally {
      if (previousStorageValue === null) {
        localStorage.removeItem(storageKey)
      }
      else {
        localStorage.setItem(storageKey, previousStorageValue)
      }
      if (previousStore) {
        globalLayoutStore.__CRADLE_LAYOUT_STORE__ = previousStore
      }
      else {
        delete globalLayoutStore.__CRADLE_LAYOUT_STORE__
      }
      vi.resetModules()
    }
  })

  it('keeps the layout store instance across module reloads in dev', async () => {
    useLayoutStore.setState({
      asideOpen: true,
      asideActiveTab: 'adjustment',
    })
    const firstStore = useLayoutStore

    vi.resetModules()
    const { useLayoutStore: reloadedStore } = await import('./layout')

    expect(reloadedStore).toBe(firstStore)
    expect(reloadedStore.getState()).toMatchObject({
      asideOpen: true,
      asideActiveTab: 'adjustment',
    })
  })
})
