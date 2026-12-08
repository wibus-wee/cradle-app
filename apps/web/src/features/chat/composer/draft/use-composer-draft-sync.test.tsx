// @vitest-environment jsdom
import { act, cleanup, render, waitFor } from '@testing-library/react'
import { useEffect } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { ComposerDraft } from './composer-draft'
import type { ComposerDraftServerState } from './composer-draft-server'

const serverMocks = vi.hoisted(() => ({
  deleteServerComposerDraft: vi.fn(),
  readServerComposerDraft: vi.fn(),
  writeServerComposerDraft: vi.fn(),
}))

vi.mock('./composer-draft-server', () => serverMocks)

const SURFACE_ID = 'surface-1'
const LOCAL_DRAFT: ComposerDraft = {
  text: 'Local draft',
  contextParts: [],
  files: [],
  pastedTexts: [],
}
const EMPTY_DRAFT: ComposerDraft = {
  text: '',
  contextParts: [],
  files: [],
  pastedTexts: [],
}

let useComposerDraftSync: (typeof import('./use-composer-draft-sync'))['useComposerDraftSync']
let lifecycle: typeof import('./composer-draft-lifecycle')

type DraftSync = ReturnType<typeof useComposerDraftSync>

let latestSync: DraftSync | null = null

function captureLatestSync(sync: DraftSync): void {
  latestSync = sync
}

function serverDraftState(
  overrides: Partial<ComposerDraftServerState> = {},
): ComposerDraftServerState {
  return {
    surfaceId: SURFACE_ID,
    draft: null,
    revision: 0,
    updatedAt: null,
    deletedAt: null,
    ...overrides,
  }
}

function Probe({ onSync, surfaceId }: { onSync: (sync: DraftSync) => void, surfaceId: string }) {
  const sync = useComposerDraftSync(surfaceId)

  useEffect(() => {
    onSync(sync)
  }, [onSync, sync])

  return null
}

describe('useComposerDraftSync', () => {
  beforeEach(async () => {
    vi.useRealTimers()
    vi.clearAllMocks()
    localStorage.clear()
    latestSync = null
    vi.resetModules()
    ;({ useComposerDraftSync } = await import('./use-composer-draft-sync'))
    lifecycle = await import('./composer-draft-lifecycle')
    serverMocks.readServerComposerDraft.mockResolvedValue(serverDraftState())
    serverMocks.writeServerComposerDraft.mockResolvedValue(serverDraftState({ revision: 1 }))
    serverMocks.deleteServerComposerDraft.mockResolvedValue(
      serverDraftState({ revision: 1, deletedAt: 124 }),
    )
  })

  afterEach(() => {
    cleanup()
    vi.useRealTimers()
  })

  async function seedMirrorAndUnmount(draft: ComposerDraft): Promise<void> {
    const view = render(<Probe onSync={captureLatestSync} surfaceId={SURFACE_ID} />)
    act(() => {
      latestSync?.handleDraftPartsChange(draft.text, draft.contextParts, draft.files, draft.pastedTexts)
      lifecycle.flushComposerDraft(SURFACE_ID)
    })
    view.unmount()
    await lifecycle.flushComposerDraftServerQueue(SURFACE_ID)
    serverMocks.writeServerComposerDraft.mockClear()
  }

  it('restores the mirrored draft synchronously on remount', async () => {
    await seedMirrorAndUnmount(LOCAL_DRAFT)

    render(<Probe onSync={captureLatestSync} surfaceId={SURFACE_ID} />)

    expect(latestSync?.replaceDraft).toEqual(LOCAL_DRAFT)
  })

  it('uploads the mirrored draft when the server has no draft row', async () => {
    await seedMirrorAndUnmount(LOCAL_DRAFT)

    render(<Probe onSync={captureLatestSync} surfaceId={SURFACE_ID} />)

    await waitFor(() => {
      expect(serverMocks.writeServerComposerDraft).toHaveBeenCalledWith(SURFACE_ID, LOCAL_DRAFT)
    })
  })

  it('waits for inherited writes before reconciling the server read on remount', async () => {
    let finishWrite: (state: ComposerDraftServerState) => void = () => {}
    serverMocks.writeServerComposerDraft.mockImplementation(
      () => new Promise<ComposerDraftServerState>((resolve) => {
        finishWrite = resolve
      }),
    )

    const first = render(<Probe onSync={captureLatestSync} surfaceId={SURFACE_ID} />)
    act(() => {
      latestSync?.handleDraftPartsChange(LOCAL_DRAFT.text, LOCAL_DRAFT.contextParts, LOCAL_DRAFT.files, LOCAL_DRAFT.pastedTexts)
      lifecycle.flushComposerDraft(SURFACE_ID)
    })
    await waitFor(() => {
      expect(serverMocks.writeServerComposerDraft).toHaveBeenCalled()
    })
    first.unmount()

    serverMocks.readServerComposerDraft.mockClear()
    render(<Probe onSync={captureLatestSync} surfaceId={SURFACE_ID} />)
    await act(async () => {
      await Promise.resolve()
    })
    expect(serverMocks.readServerComposerDraft).not.toHaveBeenCalled()

    await act(async () => {
      finishWrite(serverDraftState({ draft: LOCAL_DRAFT, revision: 1 }))
      await Promise.resolve()
    })
    await waitFor(() => {
      expect(serverMocks.readServerComposerDraft).toHaveBeenCalled()
    })
  })

  it('applies a server draft even when the mirror is empty', async () => {
    const serverDraft = { ...LOCAL_DRAFT, text: 'Server draft' }
    serverMocks.readServerComposerDraft.mockResolvedValue(serverDraftState({
      draft: serverDraft,
      revision: 2,
    }))

    render(<Probe onSync={captureLatestSync} surfaceId={SURFACE_ID} />)

    await waitFor(() => {
      expect(latestSync?.replaceDraft).toEqual(serverDraft)
    })
    expect(lifecycle.peekComposerDraft(SURFACE_ID)?.text).toBe('Server draft')
  })

  it('does not rewrite the server when the composer echoes an applied server draft', async () => {
    const serverDraft = { ...LOCAL_DRAFT, text: 'Server draft' }
    serverMocks.readServerComposerDraft.mockResolvedValue(serverDraftState({
      draft: serverDraft,
      revision: 2,
    }))

    render(<Probe onSync={captureLatestSync} surfaceId={SURFACE_ID} />)
    await waitFor(() => {
      expect(latestSync?.replaceDraft).toEqual(serverDraft)
    })

    act(() => {
      latestSync?.handleDraftPartsChange(
        serverDraft.text,
        serverDraft.contextParts,
        serverDraft.files,
        serverDraft.pastedTexts,
      )
      lifecycle.flushComposerDraft(SURFACE_ID)
    })
    await lifecycle.flushComposerDraftServerQueue(SURFACE_ID)

    expect(serverMocks.writeServerComposerDraft).not.toHaveBeenCalled()
  })

  it('keeps local edits newer than the server read', async () => {
    let resolveRead: (state: ComposerDraftServerState) => void = () => {}
    serverMocks.readServerComposerDraft.mockImplementation(
      () => new Promise<ComposerDraftServerState>((resolve) => {
        resolveRead = resolve
      }),
    )

    render(<Probe onSync={captureLatestSync} surfaceId={SURFACE_ID} />)
    await waitFor(() => {
      expect(serverMocks.readServerComposerDraft).toHaveBeenCalled()
    })

    act(() => {
      latestSync?.handleDraftPartsChange('Typed during read', [], [], [])
    })

    await act(async () => {
      resolveRead(serverDraftState({ draft: { ...LOCAL_DRAFT, text: 'Stale server' }, revision: 3 }))
      await Promise.resolve()
    })

    expect(latestSync?.replaceDraft?.text).not.toBe('Stale server')
    expect(lifecycle.peekComposerDraft(SURFACE_ID)?.text).toBe('Typed during read')
  })

  it('applies a server tombstone over the mirror', async () => {
    await seedMirrorAndUnmount(LOCAL_DRAFT)
    serverMocks.readServerComposerDraft.mockResolvedValue(serverDraftState({
      revision: 2,
      deletedAt: 123,
    }))

    render(<Probe onSync={captureLatestSync} surfaceId={SURFACE_ID} />)

    await waitFor(() => {
      expect(lifecycle.peekComposerDraft(SURFACE_ID)).toBeNull()
    })
    expect(latestSync?.replaceDraft).toEqual(EMPTY_DRAFT)
  })

  it('debounces non-empty writes and tombstones empty drafts', async () => {
    vi.useFakeTimers()
    render(<Probe onSync={captureLatestSync} surfaceId={SURFACE_ID} />)

    act(() => {
      latestSync?.handleDraftPartsChange('Hello', [], [], [])
    })

    expect(serverMocks.writeServerComposerDraft).not.toHaveBeenCalled()

    await act(async () => {
      await vi.advanceTimersByTimeAsync(300)
    })

    const draft = { text: 'Hello', contextParts: [], files: [], pastedTexts: [] }
    expect(serverMocks.writeServerComposerDraft).toHaveBeenCalledWith(SURFACE_ID, draft)

    act(() => {
      latestSync?.handleDraftPartsChange('', [], [], [])
    })
    await act(async () => {
      await lifecycle.flushComposerDraftServerQueue(SURFACE_ID)
    })

    expect(serverMocks.deleteServerComposerDraft).toHaveBeenCalledWith(SURFACE_ID)
    expect(lifecycle.peekComposerDraft(SURFACE_ID)).toBeNull()
  })

  it('keeps the draft when the composer unmounts with a pending debounce', async () => {
    vi.useFakeTimers()
    const view = render(<Probe onSync={captureLatestSync} surfaceId={SURFACE_ID} />)

    act(() => {
      latestSync?.handleDraftPartsChange('Unsent draft', [], [], [])
    })

    view.unmount()
    await lifecycle.flushComposerDraftServerQueue(SURFACE_ID)

    expect(serverMocks.writeServerComposerDraft).toHaveBeenCalledTimes(1)
    expect(serverMocks.deleteServerComposerDraft).not.toHaveBeenCalled()
    expect(lifecycle.peekComposerDraft(SURFACE_ID)?.text).toBe('Unsent draft')
  })

  it('defers the tombstone until a pending submission is accepted', async () => {
    vi.useFakeTimers()
    render(<Probe onSync={captureLatestSync} surfaceId={SURFACE_ID} />)

    act(() => {
      latestSync?.handleDraftPartsChange('Send me', [], [], [])
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300)
    })
    expect(serverMocks.writeServerComposerDraft).toHaveBeenCalledTimes(1)

    const token = latestSync?.beginDraftSubmit() ?? null
    act(() => {
      latestSync?.handleDraftPartsChange('', [], [], [])
    })
    expect(serverMocks.deleteServerComposerDraft).not.toHaveBeenCalled()
    expect(lifecycle.peekComposerDraft(SURFACE_ID)?.text).toBe('Send me')

    act(() => {
      latestSync?.settleDraftSubmit(token, true)
    })
    await lifecycle.flushComposerDraftServerQueue(SURFACE_ID)
    expect(serverMocks.deleteServerComposerDraft).toHaveBeenCalledTimes(1)
  })

  it('keeps the persisted draft when a pending submission is rejected', async () => {
    vi.useFakeTimers()
    render(<Probe onSync={captureLatestSync} surfaceId={SURFACE_ID} />)

    act(() => {
      latestSync?.handleDraftPartsChange('Send me', [], [], [])
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300)
    })

    const token = latestSync?.beginDraftSubmit() ?? null
    act(() => {
      latestSync?.handleDraftPartsChange('', [], [], [])
    })
    act(() => {
      latestSync?.settleDraftSubmit(token, false)
    })
    await lifecycle.flushComposerDraftServerQueue(SURFACE_ID)

    expect(serverMocks.deleteServerComposerDraft).not.toHaveBeenCalled()
    expect(lifecycle.peekComposerDraft(SURFACE_ID)?.text).toBe('Send me')
  })
})
