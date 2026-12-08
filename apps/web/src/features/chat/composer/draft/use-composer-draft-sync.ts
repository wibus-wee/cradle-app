import { useCallback, useEffect, useState } from 'react'

import type { ChatContextPart } from '~/features/chat/context/chat-context-parts'
import type { ComposerPastedText } from '~/features/chat/pasted-text/pasted-text'

import type { ComposerDraft } from './composer-draft'
import { EMPTY_COMPOSER_DRAFT } from './composer-draft'
import type { ComposerDraftSubmitToken } from './composer-draft-lifecycle'
import {
  activateComposerDraftSurface,
  beginComposerDraftSubmit,
  changeComposerDraft,
  clearComposerDraft,
  deactivateComposerDraftSurface,
  flushComposerDraftServerQueue,
  peekComposerDraft,
  reconcileComposerDraftServerRead,
  settleComposerDraftSubmit,
} from './composer-draft-lifecycle'
import { readServerComposerDraft } from './composer-draft-server'

interface ReplaceDraftState {
  draft: ComposerDraft | undefined
  key: number
}

/**
 * Syncs a Composer's draft with the per-surface lifecycle owner.
 *
 * On mount the mirror is restored synchronously, then the server LWW row is
 * reconciled through the lifecycle: server drafts apply only when no genuine
 * edit happened during the read, and empty servers adopt the local mirror.
 * The hook owns no persistence logic of its own — every mutation routes into
 * `composer-draft-lifecycle`.
 *
 * When surfaceId is empty, all returned handlers are no-ops.
 */
export function useComposerDraftSync(surfaceId: string) {
  const enabled = surfaceId !== ''

  const [replaceDraftState, setReplaceDraftState] = useState<ReplaceDraftState>(() => {
    const mirrored = enabled ? peekComposerDraft(surfaceId) : null
    return {
      draft: mirrored ?? undefined,
      key: mirrored ? 1 : 0,
    }
  })

  useEffect(() => {
    if (!enabled) {
      setReplaceDraftState(state => ({
        draft: EMPTY_COMPOSER_DRAFT,
        key: state.key + 1,
      }))
      return
    }

    const activationEditVersion = activateComposerDraftSurface(surfaceId)

    // A remount may find a newer mirror than the first render saw (e.g. the
    // previous instance flushed its debounce during unmount).
    const mirrored = peekComposerDraft(surfaceId) ?? EMPTY_COMPOSER_DRAFT
    setReplaceDraftState(state => ({
      draft: mirrored,
      key: state.key + 1,
    }))

    const controller = new AbortController()
    void (async () => {
      try {
        // Never race the initial read against writes inherited from a prior
        // mount; otherwise a stale response can overwrite the newer mirrored
        // draft merely because the write and read reached the server out of order.
        await flushComposerDraftServerQueue(surfaceId)
        if (controller.signal.aborted) {
          return
        }
        const serverDraft = await readServerComposerDraft(surfaceId, controller.signal)
        if (controller.signal.aborted) {
          return
        }
        const decision = reconcileComposerDraftServerRead(
          surfaceId,
          { draft: serverDraft.draft, revision: serverDraft.revision },
          activationEditVersion,
        )
        if (decision.kind !== 'apply' || controller.signal.aborted) {
          return
        }
        setReplaceDraftState(state => ({
          draft: decision.draft,
          key: state.key + 1,
        }))
      }
      catch {
        // Keep the mirrored draft when the server is temporarily unavailable.
      }
    })()

    return () => {
      controller.abort()
      deactivateComposerDraftSurface(surfaceId)
    }
  }, [enabled, surfaceId])

  const readMirroredDraft = useCallback((): ComposerDraft | undefined => {
    if (!enabled) {
      return undefined
    }
    return peekComposerDraft(surfaceId) ?? EMPTY_COMPOSER_DRAFT
  }, [enabled, surfaceId])

  const clearDraft = useCallback(() => {
    if (!enabled) {
      return
    }
    clearComposerDraft(surfaceId)
  }, [enabled, surfaceId])

  const handleDraftPartsChange = useCallback(
    (
      text: string,
      contextParts: ChatContextPart[],
      files: ComposerDraft['files'],
      pastedTexts: ComposerPastedText[],
    ) => {
      if (!enabled) {
        return
      }
      changeComposerDraft(surfaceId, { text, contextParts, files, pastedTexts })
    },
    [enabled, surfaceId],
  )

  const beginDraftSubmit = useCallback((): ComposerDraftSubmitToken | null => {
    if (!enabled) {
      return null
    }
    return beginComposerDraftSubmit(surfaceId)
  }, [enabled, surfaceId])

  const settleDraftSubmit = useCallback(
    (token: ComposerDraftSubmitToken | null, accepted: boolean) => {
      if (!enabled) {
        return
      }
      settleComposerDraftSubmit(surfaceId, token, accepted)
    },
    [enabled, surfaceId],
  )

  return {
    /** Pass into Composer's externalSignals.replaceDraft */
    replaceDraft: replaceDraftState.draft,
    /** Pass into Composer's externalSignals.replaceDraftKey */
    replaceDraftKey: replaceDraftState.key,
    /** Clears the draft and writes a server tombstone. */
    clearDraft,
    /** Reads the lifecycle's current mirror, including edits made after mount. */
    readMirroredDraft,
    /** Wire into Composer's genuine draft publications. */
    handleDraftPartsChange,
    /**
     * Marks a submission start so the optimistic clear does not delete the
     * persisted draft. Returns a token to settle via `settleDraftSubmit`.
     */
    beginDraftSubmit,
    /** Commits exactly one tombstone when the submission is accepted. */
    settleDraftSubmit,
  }
}
