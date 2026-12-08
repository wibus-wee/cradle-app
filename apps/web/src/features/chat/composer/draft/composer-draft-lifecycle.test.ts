import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { ComposerDraft } from './composer-draft'

const serverMocks = vi.hoisted(() => ({
  deleteServerComposerDraft: vi.fn(),
  readServerComposerDraft: vi.fn(),
  writeServerComposerDraft: vi.fn(),
}))

vi.mock('./composer-draft-server', () => serverMocks)

const SURFACE_ID = 'surface-1'
const DRAFT: ComposerDraft = {
  text: 'Draft text',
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

function serverState(draft: ComposerDraft | null = DRAFT) {
  return {
    surfaceId: SURFACE_ID,
    draft,
    revision: 1,
    updatedAt: 123,
    deletedAt: draft ? null : 124,
  }
}

async function importLifecycle() {
  vi.resetModules()
  return await import('./composer-draft-lifecycle')
}

type Lifecycle = Awaited<ReturnType<typeof importLifecycle>>

function seedDraft(lifecycle: Lifecycle, draft: ComposerDraft = DRAFT): void {
  const editVersion = lifecycle.activateComposerDraftSurface(SURFACE_ID)
  expect(editVersion).toBe(0)
  lifecycle.changeComposerDraft(SURFACE_ID, draft)
  lifecycle.flushComposerDraft(SURFACE_ID)
}

describe('composer draft lifecycle', () => {
  beforeEach(() => {
    vi.useRealTimers()
    vi.resetAllMocks()
    serverMocks.writeServerComposerDraft.mockResolvedValue(serverState())
    serverMocks.deleteServerComposerDraft.mockResolvedValue(serverState(null))
    serverMocks.readServerComposerDraft.mockResolvedValue(serverState(null))
  })

  it('debounces non-empty writes and tombstones empty drafts', async () => {
    vi.useFakeTimers()
    const lifecycle = await importLifecycle()
    lifecycle.activateComposerDraftSurface(SURFACE_ID)

    lifecycle.changeComposerDraft(SURFACE_ID, { ...DRAFT, text: 'Hello' })
    expect(serverMocks.writeServerComposerDraft).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(300)
    expect(serverMocks.writeServerComposerDraft).toHaveBeenCalledTimes(1)
    expect(serverMocks.writeServerComposerDraft).toHaveBeenCalledWith(SURFACE_ID, {
      text: 'Hello',
      contextParts: [],
      files: [],
      pastedTexts: [],
    })

    lifecycle.changeComposerDraft(SURFACE_ID, EMPTY_DRAFT)
    await lifecycle.flushComposerDraftServerQueue(SURFACE_ID)
    expect(serverMocks.deleteServerComposerDraft).toHaveBeenCalledTimes(1)
    expect(serverMocks.deleteServerComposerDraft).toHaveBeenCalledWith(SURFACE_ID)
  })

  it('persists attachments as part of the draft payload', async () => {
    const lifecycle = await importLifecycle()
    lifecycle.activateComposerDraftSurface(SURFACE_ID)

    const filesDraft: ComposerDraft = {
      text: '',
      contextParts: [],
      files: [{ type: 'file', mediaType: 'image/png', url: 'data:image/png;base64,AAA', filename: 'a.png' }],
      pastedTexts: [],
    }
    lifecycle.changeComposerDraft(SURFACE_ID, filesDraft)
    lifecycle.flushComposerDraft(SURFACE_ID)
    await lifecycle.flushComposerDraftServerQueue(SURFACE_ID)

    expect(serverMocks.writeServerComposerDraft).toHaveBeenCalledWith(SURFACE_ID, filesDraft)
    expect(serverMocks.deleteServerComposerDraft).not.toHaveBeenCalled()
    expect(lifecycle.peekComposerDraft(SURFACE_ID)?.files).toHaveLength(1)
  })

  it('serializes server operations and dedupes repeated intents', async () => {
    const lifecycle = await importLifecycle()
    seedDraft(lifecycle)
    await lifecycle.flushComposerDraftServerQueue(SURFACE_ID)
    serverMocks.writeServerComposerDraft.mockClear()

    // Two identical tombstones in a row collapse to one delete call.
    lifecycle.clearComposerDraft(SURFACE_ID)
    lifecycle.clearComposerDraft(SURFACE_ID)
    await lifecycle.flushComposerDraftServerQueue(SURFACE_ID)
    expect(serverMocks.deleteServerComposerDraft).toHaveBeenCalledTimes(1)

    // Rewriting the cleared draft produces exactly one write; repeating the
    // same content is an echo and enqueues nothing.
    lifecycle.changeComposerDraft(SURFACE_ID, DRAFT)
    lifecycle.flushComposerDraft(SURFACE_ID)
    await lifecycle.flushComposerDraftServerQueue(SURFACE_ID)
    expect(serverMocks.writeServerComposerDraft).toHaveBeenCalledTimes(1)
    lifecycle.changeComposerDraft(SURFACE_ID, { ...DRAFT })
    lifecycle.flushComposerDraft(SURFACE_ID)
    await lifecycle.flushComposerDraftServerQueue(SURFACE_ID)
    expect(serverMocks.writeServerComposerDraft).toHaveBeenCalledTimes(1)
  })

  it('drops echo publications that repeat the current mirror', async () => {
    const lifecycle = await importLifecycle()
    seedDraft(lifecycle)
    await lifecycle.flushComposerDraftServerQueue(SURFACE_ID)

    lifecycle.changeComposerDraft(SURFACE_ID, { ...DRAFT })
    lifecycle.flushComposerDraft(SURFACE_ID)
    await lifecycle.flushComposerDraftServerQueue(SURFACE_ID)

    expect(serverMocks.writeServerComposerDraft).toHaveBeenCalledTimes(1)
  })

  it('keeps the draft when the surface unmounts and deactivates', async () => {
    vi.useFakeTimers()
    const lifecycle = await importLifecycle()
    lifecycle.activateComposerDraftSurface(SURFACE_ID)

    lifecycle.changeComposerDraft(SURFACE_ID, { ...DRAFT, text: 'Unsent draft' })
    lifecycle.deactivateComposerDraftSurface(SURFACE_ID)
    await lifecycle.flushComposerDraftServerQueue(SURFACE_ID)

    expect(serverMocks.writeServerComposerDraft).toHaveBeenCalledTimes(1)
    expect(serverMocks.deleteServerComposerDraft).not.toHaveBeenCalled()
    expect(lifecycle.peekComposerDraft(SURFACE_ID)?.text).toBe('Unsent draft')
  })

  it('restores the mirror on remount after deactivation', async () => {
    const lifecycle = await importLifecycle()
    seedDraft(lifecycle, { ...DRAFT, text: 'Survives tab close' })
    lifecycle.deactivateComposerDraftSurface(SURFACE_ID)

    lifecycle.changeComposerDraft(SURFACE_ID, { ...DRAFT, text: 'While unmounted' })
    lifecycle.flushComposerDraft(SURFACE_ID)
    await lifecycle.flushComposerDraftServerQueue(SURFACE_ID)

    expect(lifecycle.peekComposerDraft(SURFACE_ID)?.text).toBe('Survives tab close')
    expect(serverMocks.writeServerComposerDraft).toHaveBeenCalledTimes(1)
  })

  it('keeps the persisted draft while a submission is pending', async () => {
    const lifecycle = await importLifecycle()
    seedDraft(lifecycle)
    await lifecycle.flushComposerDraftServerQueue(SURFACE_ID)

    const token = lifecycle.beginComposerDraftSubmit(SURFACE_ID)
    lifecycle.changeComposerDraft(SURFACE_ID, EMPTY_DRAFT)

    expect(serverMocks.deleteServerComposerDraft).not.toHaveBeenCalled()
    expect(lifecycle.peekComposerDraft(SURFACE_ID)).toEqual(DRAFT)

    lifecycle.settleComposerDraftSubmit(SURFACE_ID, token, false)
    expect(serverMocks.deleteServerComposerDraft).not.toHaveBeenCalled()
  })

  it('persists the restored draft when a fast submission is rejected before its debounce fired', async () => {
    const lifecycle = await importLifecycle()
    lifecycle.activateComposerDraftSurface(SURFACE_ID)
    lifecycle.changeComposerDraft(SURFACE_ID, { ...DRAFT })

    const token = lifecycle.beginComposerDraftSubmit(SURFACE_ID)
    lifecycle.changeComposerDraft(SURFACE_ID, EMPTY_DRAFT)
    lifecycle.settleComposerDraftSubmit(SURFACE_ID, token, false)
    await lifecycle.flushComposerDraftServerQueue(SURFACE_ID)

    expect(serverMocks.writeServerComposerDraft).toHaveBeenCalledWith(SURFACE_ID, DRAFT)
    expect(serverMocks.deleteServerComposerDraft).not.toHaveBeenCalled()
    expect(lifecycle.peekComposerDraft(SURFACE_ID)).toEqual(DRAFT)
  })

  it('commits exactly one tombstone when an accepted submission settles', async () => {
    const lifecycle = await importLifecycle()
    seedDraft(lifecycle)
    await lifecycle.flushComposerDraftServerQueue(SURFACE_ID)

    const token = lifecycle.beginComposerDraftSubmit(SURFACE_ID)
    lifecycle.changeComposerDraft(SURFACE_ID, EMPTY_DRAFT)
    lifecycle.settleComposerDraftSubmit(SURFACE_ID, token, true)

    // The trailing editor empty-change after settlement must not tombstone again.
    lifecycle.changeComposerDraft(SURFACE_ID, EMPTY_DRAFT)
    await lifecycle.flushComposerDraftServerQueue(SURFACE_ID)

    expect(serverMocks.deleteServerComposerDraft).toHaveBeenCalledTimes(1)
    expect(serverMocks.deleteServerComposerDraft).toHaveBeenCalledWith(SURFACE_ID)
    expect(lifecycle.peekComposerDraft(SURFACE_ID)).toBeNull()
  })

  it('does not tombstone a newer draft when a stale submission settles accepted', async () => {
    const lifecycle = await importLifecycle()
    seedDraft(lifecycle)

    const token = lifecycle.beginComposerDraftSubmit(SURFACE_ID)
    lifecycle.changeComposerDraft(SURFACE_ID, EMPTY_DRAFT)
    lifecycle.changeComposerDraft(SURFACE_ID, { ...DRAFT, text: 'Newer draft' })
    lifecycle.settleComposerDraftSubmit(SURFACE_ID, token, true)

    lifecycle.flushComposerDraft(SURFACE_ID)
    await lifecycle.flushComposerDraftServerQueue(SURFACE_ID)

    expect(serverMocks.deleteServerComposerDraft).not.toHaveBeenCalled()
    expect(serverMocks.writeServerComposerDraft).toHaveBeenCalledWith(SURFACE_ID, {
      text: 'Newer draft',
      contextParts: [],
      files: [],
      pastedTexts: [],
    })
    expect(lifecycle.peekComposerDraft(SURFACE_ID)?.text).toBe('Newer draft')
  })

  it('treats a repeated non-empty publication as a newer edit while submission is pending', async () => {
    const lifecycle = await importLifecycle()
    seedDraft(lifecycle)
    await lifecycle.flushComposerDraftServerQueue(SURFACE_ID)
    serverMocks.writeServerComposerDraft.mockClear()

    const token = lifecycle.beginComposerDraftSubmit(SURFACE_ID)
    lifecycle.changeComposerDraft(SURFACE_ID, EMPTY_DRAFT)
    // The mirror still holds the pre-submit draft at this point. Re-entering
    // the same text is nevertheless a newer visible edit, not a restore echo.
    lifecycle.changeComposerDraft(SURFACE_ID, { ...DRAFT })
    lifecycle.settleComposerDraftSubmit(SURFACE_ID, token, true)

    lifecycle.flushComposerDraft(SURFACE_ID)
    await lifecycle.flushComposerDraftServerQueue(SURFACE_ID)

    expect(serverMocks.deleteServerComposerDraft).not.toHaveBeenCalled()
    expect(lifecycle.peekComposerDraft(SURFACE_ID)).toEqual(DRAFT)
  })

  it('ignores superseded or unknown submit tokens', async () => {
    const lifecycle = await importLifecycle()
    seedDraft(lifecycle)

    const first = lifecycle.beginComposerDraftSubmit(SURFACE_ID)
    const second = lifecycle.beginComposerDraftSubmit(SURFACE_ID)

    lifecycle.settleComposerDraftSubmit(SURFACE_ID, first, true)
    expect(serverMocks.deleteServerComposerDraft).not.toHaveBeenCalled()

    lifecycle.settleComposerDraftSubmit(SURFACE_ID, second, true)
    await lifecycle.flushComposerDraftServerQueue(SURFACE_ID)
    expect(serverMocks.deleteServerComposerDraft).toHaveBeenCalledTimes(1)

    lifecycle.settleComposerDraftSubmit(SURFACE_ID, null, true)
    expect(lifecycle.peekComposerDraft(SURFACE_ID)).toBeNull()
  })

  describe('server reconciliation', () => {
    it('applies a server draft when the user has not edited during the read', async () => {
      const lifecycle = await importLifecycle()
      const activationEditVersion = lifecycle.activateComposerDraftSurface(SURFACE_ID)

      const serverDraft = { ...DRAFT, text: 'From server' }
      const decision = lifecycle.reconcileComposerDraftServerRead(
        SURFACE_ID,
        { draft: serverDraft, revision: 3 },
        activationEditVersion,
      )

      expect(decision).toEqual({ kind: 'apply', draft: serverDraft })
      expect(lifecycle.peekComposerDraft(SURFACE_ID)?.text).toBe('From server')

      // Echoing the applied draft back must not produce a write.
      lifecycle.changeComposerDraft(SURFACE_ID, serverDraft)
      lifecycle.flushComposerDraft(SURFACE_ID)
      await lifecycle.flushComposerDraftServerQueue(SURFACE_ID)
      expect(serverMocks.writeServerComposerDraft).not.toHaveBeenCalled()
    })

    it('ignores a server read that was in flight when submission began', async () => {
      const lifecycle = await importLifecycle()
      seedDraft(lifecycle)
      await lifecycle.flushComposerDraftServerQueue(SURFACE_ID)
      lifecycle.deactivateComposerDraftSurface(SURFACE_ID)
      const activationEditVersion = lifecycle.activateComposerDraftSurface(SURFACE_ID)

      lifecycle.beginComposerDraftSubmit(SURFACE_ID)
      const decision = lifecycle.reconcileComposerDraftServerRead(
        SURFACE_ID,
        { draft: { ...DRAFT, text: 'Stale read' }, revision: 9 },
        activationEditVersion,
      )

      expect(decision).toEqual({ kind: 'none' })
      expect(lifecycle.peekComposerDraft(SURFACE_ID)).toEqual(DRAFT)
    })

    it('keeps local edits newer than the server read', async () => {
      const lifecycle = await importLifecycle()
      const activationEditVersion = lifecycle.activateComposerDraftSurface(SURFACE_ID)

      lifecycle.changeComposerDraft(SURFACE_ID, { ...DRAFT, text: 'Typed during read' })
      const decision = lifecycle.reconcileComposerDraftServerRead(
        SURFACE_ID,
        { draft: { ...DRAFT, text: 'Stale server draft' }, revision: 3 },
        activationEditVersion,
      )

      expect(decision).toEqual({ kind: 'none' })
      expect(lifecycle.peekComposerDraft(SURFACE_ID)?.text).toBe('Typed during read')
      lifecycle.flushComposerDraft(SURFACE_ID)
      await lifecycle.flushComposerDraftServerQueue(SURFACE_ID)
      expect(serverMocks.writeServerComposerDraft).toHaveBeenCalledWith(
        SURFACE_ID,
        expect.objectContaining({ text: 'Typed during read' }),
      )
    })

    it('applies a server tombstone over the mirror when nothing was edited', async () => {
      const lifecycle = await importLifecycle()
      seedDraft(lifecycle)
      await lifecycle.flushComposerDraftServerQueue(SURFACE_ID)
      lifecycle.deactivateComposerDraftSurface(SURFACE_ID)

      const activationEditVersion = lifecycle.activateComposerDraftSurface(SURFACE_ID)
      const decision = lifecycle.reconcileComposerDraftServerRead(
        SURFACE_ID,
        { draft: null, revision: 4 },
        activationEditVersion,
      )

      expect(decision).toEqual({ kind: 'apply', draft: EMPTY_DRAFT })
      expect(lifecycle.peekComposerDraft(SURFACE_ID)).toBeNull()
    })

    it('uploads the mirror when the server has never seen the surface', async () => {
      const lifecycle = await importLifecycle()
      seedDraft(lifecycle)
      await lifecycle.flushComposerDraftServerQueue(SURFACE_ID)
      serverMocks.writeServerComposerDraft.mockClear()
      lifecycle.deactivateComposerDraftSurface(SURFACE_ID)

      const activationEditVersion = lifecycle.activateComposerDraftSurface(SURFACE_ID)
      const decision = lifecycle.reconcileComposerDraftServerRead(
        SURFACE_ID,
        { draft: null, revision: 0 },
        activationEditVersion,
      )

      expect(decision).toEqual({ kind: 'none' })
      await lifecycle.flushComposerDraftServerQueue(SURFACE_ID)
      expect(serverMocks.writeServerComposerDraft).toHaveBeenCalledWith(SURFACE_ID, DRAFT)
    })

    it('does nothing when the surface unmounted before the read resolved', async () => {
      const lifecycle = await importLifecycle()
      const activationEditVersion = lifecycle.activateComposerDraftSurface(SURFACE_ID)
      lifecycle.deactivateComposerDraftSurface(SURFACE_ID)

      const decision = lifecycle.reconcileComposerDraftServerRead(
        SURFACE_ID,
        { draft: DRAFT, revision: 2 },
        activationEditVersion,
      )

      expect(decision).toEqual({ kind: 'none' })
    })
  })
})
