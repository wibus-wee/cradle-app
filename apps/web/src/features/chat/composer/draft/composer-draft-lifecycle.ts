// Per-surface composer draft lifecycle owner.
//
// Drafts belong to the conversation, not to the surface instance: closing a
// surface never deletes a draft. The server LWW row is the only durable copy;
// each surface lifecycle keeps an in-memory mirror for synchronous remount
// restore, the debounce timer, a serialized server write queue, echo
// suppression, and submission settlement. React never composes those pieces
// itself — the Composer goes through `useComposerDraftSync`, and genuine user
// edits enter exclusively through `changeComposerDraft` / `clearComposerDraft`.
import type { ComposerDraft } from './composer-draft'
import {
  composerDraftFingerprint,
  EMPTY_COMPOSER_DRAFT,
  hasComposerDraftContent,
} from './composer-draft'
import {
  deleteServerComposerDraft,
  writeServerComposerDraft,
} from './composer-draft-server'

const DEBOUNCE_MS = 300

/** Opaque handle for one in-flight submission's settlement. */
export interface ComposerDraftSubmitToken {
  readonly version: number
}

export interface ComposerDraftServerSnapshot {
  draft: ComposerDraft | null
  revision: number
}

export type ComposerDraftReconcileDecision
  = | { kind: 'apply', draft: ComposerDraft }
    | { kind: 'none' }

interface DraftSurfaceLifecycle {
  /** Only a mounted composer may open new edit/write paths. */
  mounted: boolean
  /** Bumped by every genuine user edit accepted for persistence. */
  editVersion: number
  /** The machine's belief of what the composer currently shows. */
  latestDraft: ComposerDraft
  debounceTimer: ReturnType<typeof setTimeout> | null
  /** Non-empty draft scheduled by the debounce but not yet persisted. */
  pendingDraft: ComposerDraft | null
  /**
   * Fingerprint of the last enqueued server intent. `null` means the server
   * state is a known tombstone/empty; `undefined` means not yet reconciled.
   */
  persistedFingerprint: string | null | undefined
  /** Per-surface serialized server operations (writes and tombstones). */
  serverQueue: Promise<void>
  /** Pending submission waiting on an explicit settlement. */
  submit: ComposerDraftSubmitToken | null
}

const lifecycles = new Map<string, DraftSurfaceLifecycle>()

function getLifecycle(surfaceId: string, create: true): DraftSurfaceLifecycle
function getLifecycle(surfaceId: string, create?: false): DraftSurfaceLifecycle | null
function getLifecycle(surfaceId: string, create = false): DraftSurfaceLifecycle | null {
  let lifecycle = lifecycles.get(surfaceId)
  if (!lifecycle && create) {
    lifecycle = {
      mounted: false,
      editVersion: 0,
      latestDraft: EMPTY_COMPOSER_DRAFT,
      debounceTimer: null,
      pendingDraft: null,
      persistedFingerprint: undefined,
      serverQueue: Promise.resolve(),
      submit: null,
    }
    lifecycles.set(surfaceId, lifecycle)
  }
  return lifecycle ?? null
}

function cancelPendingWrite(lifecycle: DraftSurfaceLifecycle): void {
  if (lifecycle.debounceTimer) {
    clearTimeout(lifecycle.debounceTimer)
    lifecycle.debounceTimer = null
  }
  lifecycle.pendingDraft = null
}

function enqueueServerOperation(
  lifecycle: DraftSurfaceLifecycle,
  operation: () => Promise<void>,
): void {
  lifecycle.serverQueue = lifecycle.serverQueue
    .catch(() => undefined)
    .then(operation)
    .catch(() => undefined)
}

function enqueueDraftWrite(
  lifecycle: DraftSurfaceLifecycle,
  surfaceId: string,
  draft: ComposerDraft,
  options: { force?: boolean } = {},
): void {
  const fingerprint = composerDraftFingerprint(draft)
  if (!options.force && lifecycle.persistedFingerprint === fingerprint) {
    return
  }
  lifecycle.persistedFingerprint = fingerprint
  enqueueServerOperation(lifecycle, async () => {
    await writeServerComposerDraft(surfaceId, draft)
  })
}

function enqueueDraftDelete(lifecycle: DraftSurfaceLifecycle, surfaceId: string): void {
  if (lifecycle.persistedFingerprint === null) {
    return
  }
  lifecycle.persistedFingerprint = null
  enqueueServerOperation(lifecycle, async () => {
    await deleteServerComposerDraft(surfaceId)
  })
}

/** Records the authoritative draft and enqueues its server projection. */
function persistDraftNow(
  lifecycle: DraftSurfaceLifecycle,
  surfaceId: string,
  draft: ComposerDraft,
): void {
  lifecycle.latestDraft = draft
  if (hasComposerDraftContent(draft)) {
    enqueueDraftWrite(lifecycle, surfaceId, draft)
  }
  else {
    enqueueDraftDelete(lifecycle, surfaceId)
  }
}

/** Pure read of the mirrored draft, for synchronous first-render restore. */
export function peekComposerDraft(surfaceId: string): ComposerDraft | null {
  const lifecycle = getLifecycle(surfaceId, false)
  if (!lifecycle || !hasComposerDraftContent(lifecycle.latestDraft)) {
    return null
  }
  return lifecycle.latestDraft
}

/**
 * Marks the surface mounted and reopens edit paths. Does not reset the mirror:
 * a remount must see exactly the draft the previous instance left behind.
 * Returns the activation edit version — the LWW fence for the server read
 * started alongside activation.
 */
export function activateComposerDraftSurface(surfaceId: string): number {
  const lifecycle = getLifecycle(surfaceId, true)
  lifecycle.mounted = true
  return lifecycle.editVersion
}

/**
 * Unmount transition: flushes any pending debounced write immediately, then
 * closes edit paths. Persistence is unaffected — an unmounted surface's draft
 * stays alive in memory and on the server until a genuine clear or an accepted
 * submission removes it.
 */
export function deactivateComposerDraftSurface(surfaceId: string): void {
  flushComposerDraft(surfaceId)
  const lifecycle = getLifecycle(surfaceId, false)
  if (!lifecycle) {
    return
  }
  lifecycle.mounted = false
}

/**
 * The debounced change path driven by genuine composer draft publications.
 * Publications identical to the current mirror are echoes of a programmatic
 * restore/settlement and are dropped. While a submission is pending, empty
 * publications are attributed to the optimistic submit clear and never reach
 * persistence — settlement decides.
 */
export function changeComposerDraft(surfaceId: string, draft: ComposerDraft): void {
  const lifecycle = getLifecycle(surfaceId, false)
  if (!lifecycle || !lifecycle.mounted) {
    return
  }

  if (lifecycle.submit && !hasComposerDraftContent(draft)) {
    // The optimistic submit clear is transient editor state, not a draft
    // change: the mirror keeps the pre-submit draft so a rejected settlement
    // never loses it. Settlement decides the persisted end state.
    cancelPendingWrite(lifecycle)
    return
  }

  // While a submit is pending the mirror intentionally still holds the
  // pre-submit draft. A non-empty publication in that window is a newer user
  // edit even when it happens to match that snapshot; treating it as an echo
  // would let the stale accepted settlement tombstone the visible draft.
  if (!lifecycle.submit && composerDraftFingerprint(draft) === composerDraftFingerprint(lifecycle.latestDraft)) {
    return
  }

  lifecycle.latestDraft = draft
  lifecycle.editVersion += 1
  cancelPendingWrite(lifecycle)

  if (!hasComposerDraftContent(draft)) {
    persistDraftNow(lifecycle, surfaceId, draft)
    return
  }

  lifecycle.pendingDraft = draft
  lifecycle.debounceTimer = setTimeout(() => {
    lifecycle.debounceTimer = null
    lifecycle.pendingDraft = null
    persistDraftNow(lifecycle, surfaceId, draft)
  }, DEBOUNCE_MS)
}

/** Immediate clear for explicit draft-clear signals (not a submit path). */
export function clearComposerDraft(surfaceId: string): void {
  const lifecycle = getLifecycle(surfaceId, false)
  if (!lifecycle || !lifecycle.mounted) {
    return
  }
  lifecycle.editVersion += 1
  cancelPendingWrite(lifecycle)
  persistDraftNow(lifecycle, surfaceId, EMPTY_COMPOSER_DRAFT)
}

/**
 * Flushes a pending debounced draft immediately. Used by unmount and by tests;
 * unconditional because a pending write is never destructive on its own.
 */
export function flushComposerDraft(surfaceId: string): void {
  const lifecycle = getLifecycle(surfaceId, false)
  if (!lifecycle) {
    return
  }
  const pending = lifecycle.pendingDraft
  cancelPendingWrite(lifecycle)
  if (pending !== null) {
    persistDraftNow(lifecycle, surfaceId, pending)
  }
}

/**
 * Applies the server read result to the surface lifecycle.
 *
 * - A server draft wins only when the user has not edited since activation —
 *   genuine edits are LWW-newer than any value read before they happened.
 * - A server tombstone clears the mirror under the same guard.
 * - When the server holds nothing newer, the local mirror is uploaded so
 *   cross-device drafts converge onto the server row.
 *
 * Returns the draft the composer must display, or `none` when the local state
 * already reflects the newest content.
 */
export function reconcileComposerDraftServerRead(
  surfaceId: string,
  snapshot: ComposerDraftServerSnapshot,
  activationEditVersion: number,
): ComposerDraftReconcileDecision {
  const lifecycle = getLifecycle(surfaceId, false)
  if (!lifecycle || !lifecycle.mounted) {
    return { kind: 'none' }
  }

  const userEditedDuringRead = lifecycle.editVersion !== activationEditVersion
    || lifecycle.pendingDraft !== null

  if (userEditedDuringRead) {
    flushComposerDraft(surfaceId)
    if (hasComposerDraftContent(lifecycle.latestDraft)) {
      enqueueDraftWrite(lifecycle, surfaceId, lifecycle.latestDraft)
    }
    return { kind: 'none' }
  }

  if (snapshot.draft && hasComposerDraftContent(snapshot.draft)) {
    cancelPendingWrite(lifecycle)
    lifecycle.latestDraft = snapshot.draft
    lifecycle.persistedFingerprint = composerDraftFingerprint(snapshot.draft)
    return { kind: 'apply', draft: snapshot.draft }
  }

  if (snapshot.revision > 0) {
    // The server holds an authoritative tombstone: the draft was cleared or
    // submitted elsewhere, so the mirror must not resurrect it.
    cancelPendingWrite(lifecycle)
    lifecycle.latestDraft = EMPTY_COMPOSER_DRAFT
    lifecycle.persistedFingerprint = null
    return { kind: 'apply', draft: EMPTY_COMPOSER_DRAFT }
  }

  // The server has never seen this surface: converge local drafts upwards.
  // Forced, because the local fingerprint only tracks intent — a previously
  // failed write must not silently suppress the upload.
  if (hasComposerDraftContent(lifecycle.latestDraft)) {
    enqueueDraftWrite(lifecycle, surfaceId, lifecycle.latestDraft, { force: true })
  }
  else {
    lifecycle.persistedFingerprint = null
  }
  return { kind: 'none' }
}

/**
 * Marks the start of a submission whose optimistic UI clear must not delete the
 * persisted draft. Call before dispatching the submit; settle the returned
 * token via `settleComposerDraftSubmit` when the send handler resolves.
 */
export function beginComposerDraftSubmit(surfaceId: string): ComposerDraftSubmitToken | null {
  const lifecycle = getLifecycle(surfaceId, false)
  if (!lifecycle || !lifecycle.mounted) {
    return null
  }
  // The persisted end state is decided at settlement; a pre-submit debounce
  // would only add a redundant write before the accepted tombstone. Starting a
  // submission is itself a newer local lifecycle transition, so fence any
  // server read that was already in flight — otherwise its stale draft can
  // resurrect content after the accepted settlement deletes it.
  cancelPendingWrite(lifecycle)
  lifecycle.editVersion += 1
  const token: ComposerDraftSubmitToken = { version: lifecycle.editVersion }
  lifecycle.submit = token
  return token
}

/**
 * Settles a submission started with `beginComposerDraftSubmit`.
 *
 * - Accepted: commits exactly one tombstone, unless the user produced a newer
 *   non-empty draft while the submission was pending — a stale settlement never
 *   clears that draft; its own debounce/queue already governs persistence.
 * - Rejected (`accepted: false`): the mirror keeps the pre-submit/newer draft
 *   and settlement ensures it is persisted; the restored editor content is
 *   usually an echo of that mirror and cannot be relied on to republish it.
 *
 * Tokens that are null, unknown, or superseded by a later submission are no-ops.
 */
export function settleComposerDraftSubmit(
  surfaceId: string,
  token: ComposerDraftSubmitToken | null,
  accepted: boolean,
): void {
  const lifecycle = getLifecycle(surfaceId, false)
  if (!lifecycle || token === null || lifecycle.submit !== token) {
    return
  }
  lifecycle.submit = null
  const draftChangedWhilePending = lifecycle.editVersion !== token.version
  const latestHasContent = hasComposerDraftContent(lifecycle.latestDraft)
  if (accepted) {
    if (draftChangedWhilePending && latestHasContent) {
      return
    }
    persistDraftNow(lifecycle, surfaceId, EMPTY_COMPOSER_DRAFT)
    return
  }

  // A fast submit can cancel the pre-submit debounce before any write was
  // enqueued. When that submit is rejected, the editor restore is an echo of
  // the unchanged mirror and will not republish — persist the mirror here so
  // the restored draft is actually durable. A still-pending debounce already
  // owns the write for a newer in-progress edit.
  if (latestHasContent && lifecycle.pendingDraft === null) {
    enqueueDraftWrite(lifecycle, surfaceId, lifecycle.latestDraft)
  }
}

/** Test/observability seam: resolves when the surface's server queue drains. */
export function flushComposerDraftServerQueue(surfaceId: string): Promise<void> {
  return lifecycles.get(surfaceId)?.serverQueue ?? Promise.resolve()
}
