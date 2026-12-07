import type { FileUIPart } from 'ai'

import type { ChatContextPart } from '~/features/chat/context/chat-context-parts'
import type { ComposerPastedText } from '~/features/chat/pasted-text/pasted-text'

/**
 * A composer's draft payload. The same shape is used for the visible composer,
 * the per-surface in-memory mirror, and the server LWW draft row — drafts are
 * user-facing data, so attachments stay inside the persisted payload.
 */
export interface ComposerDraft {
  text: string
  contextParts: ChatContextPart[]
  files: FileUIPart[]
  pastedTexts: ComposerPastedText[]
}

export const EMPTY_COMPOSER_DRAFT: ComposerDraft = {
  text: '',
  contextParts: [],
  files: [],
  pastedTexts: [],
}

/** True when the draft holds user content worth persisting or restoring. */
export function hasComposerDraftContent(draft: ComposerDraft): boolean {
  return (
    draft.text.trim() !== ''
    || draft.contextParts.length > 0
    || draft.files.length > 0
    || draft.pastedTexts.length > 0
  )
}

/**
 * Structural fingerprint used to detect echo publications and dedupe repeated
 * persistence intents. Drafts are produced through a small set of construction
 * sites with stable key order, so JSON stringification is sufficient here.
 */
export function composerDraftFingerprint(draft: ComposerDraft): string {
  return JSON.stringify(draft)
}
