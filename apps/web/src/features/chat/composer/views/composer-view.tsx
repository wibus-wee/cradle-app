import { TerminalBoxLine as SquareTerminalIcon } from '@mingcute/react'
import type { FileUIPart } from 'ai'
import { AnimatePresence } from 'motion/react'
import type { ChangeEvent } from 'react'
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from 'react'

import type { RuntimeKind } from '~/features/agent-runtime/types'
import { cn } from '~/lib/cn'
import { readWorkspaceFileDragText } from '~/lib/workspace-drag-data'

import type {
  ChatRuntimeCompactUiSlotState,
  ChatRuntimeUsageUiSlotState,
} from '../../capabilities/chat-capabilities'
import { readBangCommand } from '../../commands/bang-command'
import type {
  RuntimeSettings,
  RuntimeSettingsPatch,
} from '../../commands/chat-response-command'
import type { ChatContextPart } from '../../context/chat-context-parts'
import type { MentionItem, MentionPickerItem, PluginMentionItem } from '../../mentions/mention-panel'
import { MentionPanel } from '../../mentions/mention-panel'
import type { SkillMentionItem } from '../../mentions/skill-mention-panel'
import { SkillMentionPanel } from '../../mentions/skill-mention-panel'
import type { ComposerPastedText } from '../../pasted-text/pasted-text'
import {
  appendPastedTextsToPrompt,
  createComposerPastedText,
  shouldCollapsePastedText,
} from '../../pasted-text/pasted-text'
import { ComposerPastedTextCard } from '../../pasted-text/pasted-text-card'
import {
  buildPlanModeTogglePatch,
  isPlanRuntimeSettings,
  supportsPlanModeToggle,
} from '../../runtime/runtime-settings-presenter'
import type { ChatComposerSlashCommand } from '../../slash-commands/chat-slash-commands'
import {
  CHAT_SLASH_COMMAND_LISTBOX_ID,
  getActiveSlashCommand,
  getSlashCommandPanelItems,
  getSlashCommandPrefix,
  getVisibleSlashCommands,
  isSlashCommandAwaitingRequiredArgument,
  replaceSlashTrigger,
} from '../../slash-commands/slash-command-input'
import { SlashCommandPanel } from '../../slash-commands/slash-command-panel'
import { isComposerBangPtyDoor } from '../bang-pty'
import type {
  ComposerActionContextOptions,
  ComposerSlashCommandActionContext,
  ComposerSlashCommandActionResult,
  ComposerSlashCommandActionTools,
} from '../composer-action-context'
import { readComposerActionContext } from '../composer-action-context'
import { ComposerActions } from '../composer-actions'
import { useComposerAttachments } from '../composer-attachment-state'
import type { PendingAppshotAttachment } from '../composer-attachments'
import { ComposerAttachmentInput, ComposerAttachmentList } from '../composer-attachments'
import { composerReducer, INITIAL_COMPOSER_STATE } from '../composer-state'
import type {
  ComposerSendHandler,
  ComposerSendResult,
  ComposerSubmitOutcome,
} from '../composer-submit'
import {
  isComposerSendPromise,
  readBangCommandDraft,
  reportComposerSubmitError,
  submitAndClearDraft,
} from '../composer-submit'
import type { ComposerDraft } from '../draft/composer-draft'
import { useComposerDraftSync } from '../draft/use-composer-draft-sync'
import type {
  PromptEditorController,
  PromptEditorSnapshot,
  PromptEditorTriggerRange,
} from '../prompt-editor'
import { PromptEditor } from '../prompt-editor'
import { UltraThinkingDecoration } from '../ultra-thinking-decoration'

export type { ComposerSendHandler } from '../composer-submit'

/** Decorative composer treatments owned by the caller (e.g. ultra thinking). */
export type ComposerDecoration = 'ultra'

export interface ComposerSendVariant {
  id: string
  label: string
  icon?: React.ReactNode
  submitHandler: ComposerSendHandler
}

export interface ComposerSendController {
  submit: ComposerSendHandler
  label?: string
  submitInNewWindow?: ComposerSendHandler
  sendVariants?: ComposerSendVariant[]
  stop?: () => void
  isStreaming?: boolean
  isSending?: boolean
  disabled?: boolean
  sendDisabled?: boolean
  allowEmptySend?: boolean
  onQuickQuestion?: (question: string) => void
}

export interface ComposerCommandController {
  commands?: ChatComposerSlashCommand[]
  runAction?: (
    command: ChatComposerSlashCommand,
    context: ComposerSlashCommandActionContext,
    tools?: ComposerSlashCommandActionTools,
  ) => void | ComposerSlashCommandActionResult | Promise<void | ComposerSlashCommandActionResult>
}

export interface ComposerAttachmentIntegration {
  supportsAttachments?: boolean
  /** Allows native FileList drops. Runtime adapters derive this from the host environment. */
  acceptsNativeFiles?: boolean
  usesLightOcr?: boolean
  /** File parts injected externally, for example from native Appshot capture. */
  appendFileParts?: FileUIPart[]
  /** Used together with appendFileParts to re-trigger the append. */
  appendFilePartsKey?: number
  pendingAppshots?: PendingAppshotAttachment[]
  onActionTargetElementChange?: (element: HTMLDivElement | null) => void
}

export interface ComposerSlots {
  toolbar?: React.ReactNode
  contextBar?: React.ReactNode
  footer?: React.ReactNode
  /**
   * Interactive Cradle bang PTY mode. When `enabled`, typing `!` opens the surface
   * instead of keeping a bang text prefix in the prompt editor.
   */
  bangPty?: {
    enabled: boolean
    active: boolean
    surface: React.ReactNode
    onEnter: () => void
    onWriteBack: () => void
    onDiscard: () => void
  }
}

export interface ComposerExternalSignals {
  /** Replaces the current draft when the key changes, used by quick actions. */
  replaceText?: string
  replaceTextKey?: number
  /** Clears the current draft and attachments when the key changes. */
  clearDraftKey?: number
  /** Temporarily prevents the visible draft from being written to normal draft storage. */
  suspendDraftPersistence?: boolean
  /** Replaces the current structured draft when the key changes, used by queue edit. */
  replaceDraft?: ComposerDraft
  replaceDraftKey?: number
  /** Appends text to the composer input when the key changes, used by parent DnD. */
  appendText?: string
  appendTextKey?: number
  appendContextParts?: ChatContextPart[]
  appendContextPartsKey?: number
  /** Injects context parts into the current draft when the key changes. */
  contextIngress?: {
    parts: ChatContextPart[]
    key: number
  } | null
}

export interface ComposerRuntimeSettingsController {
  runtimeKind?: RuntimeKind | null
  settings: RuntimeSettings
  disabled?: boolean
  onChange: (patch: RuntimeSettingsPatch) => void
}

export interface ComposerViewOptions {
  placeholder?: string
  availableFiles?: MentionItem[]
  searchFiles?: (query: string, signal?: AbortSignal) => Promise<MentionItem[]>
  availablePlugins?: PluginMentionItem[]
  searchPlugins?: (query: string, signal?: AbortSignal) => Promise<PluginMentionItem[]>
  availableSkills?: SkillMentionItem[]
  searchSkills?: (query: string, signal?: AbortSignal) => Promise<SkillMentionItem[]>
  className?: string
  cardClassName?: string
  textareaClassName?: string
  textareaRows?: number
  /** Hides the prompt editor for runtimes that do not accept text input. */
  inputCollapsed?: boolean
  attachmentListClassName?: string
  actionBarClassName?: string
  toolbarClassName?: string
  actionsClassName?: string
  attachButtonClassName?: string
  attachIconClassName?: string
  sendButtonClassName?: string
  onDraftChange?: (value: string) => void
  /**
   * Fires with both text and context parts on every draft change.
   * Used by the draft persistence layer to capture the full editor state.
   */
  onDraftPartsChange?: (text: string, contextParts: ChatContextPart[]) => void
  onFocusChange?: (focused: boolean) => void
  sessionId?: string | null
  sessionTokens?: number
  sessionContextWindow?: number | null
  compactState?: ChatRuntimeCompactUiSlotState | null
  runtimeUsageState?: ChatRuntimeUsageUiSlotState | null
  /**
   * When provided, the composer persists its draft to per-surface localStorage
   * and restores it on remount. This prevents draft loss on tab switches.
   */
  surfaceId?: string
  /** Latest-first user-authored drafts used by ArrowUp/ArrowDown history navigation. */
  promptHistory?: ComposerDraft[]
}

export interface ComposerTestIds {
  actionTarget?: string
  textarea?: string
  fileInput?: string
  attachButton?: string
  sendButton?: string
  stopButton?: string
}

export interface ComposerAccessibilityOptions {
  textareaAriaLabel?: string
  sendButtonAriaLabel?: string
}

export interface ComposerProps {
  send: ComposerSendController
  commands?: ComposerCommandController
  attachments?: ComposerAttachmentIntegration
  runtimeSettings?: ComposerRuntimeSettingsController
  slots?: ComposerSlots
  externalSignals?: ComposerExternalSignals
  view?: ComposerViewOptions
  /** Active decorative treatment; 'ultra' renders the rose grid-wave overlay. */
  decoration?: ComposerDecoration | null
  testIds?: ComposerTestIds
  accessibility?: ComposerAccessibilityOptions
}

const EMPTY_FILES: MentionItem[] = []
const EMPTY_PLUGINS: PluginMentionItem[] = []
const EMPTY_SKILLS: SkillMentionItem[] = []
const EMPTY_SLASH_COMMANDS: ChatComposerSlashCommand[] = []
const LEADING_HORIZONTAL_WHITESPACE_RE = /^[ \t]+/
const BTW_QUICK_QUESTION_RE = /^\/btw\s+([\s\S]+)$/i
const textareaRowsClasses: Record<number, string> = {
  1: 'min-h-11 max-h-40',
  2: 'min-h-14 max-h-48',
  3: 'min-h-16 max-h-60',
  4: 'min-h-24 max-h-72',
  5: 'min-h-30 max-h-80',
}

export function ComposerView({
  send,
  commands,
  attachments,
  runtimeSettings,
  slots,
  externalSignals,
  view,
  decoration = null,
  testIds,
  accessibility,
}: ComposerProps) {
  const {
    submit,
    label: sendLabel,
    submitInNewWindow,
    sendVariants,
    isStreaming,
    isSending,
    disabled,
    sendDisabled,
    allowEmptySend,
    onQuickQuestion,
  } = send
  const slashCommands = commands?.commands ?? EMPTY_SLASH_COMMANDS
  const onSlashCommandAction = commands?.runAction
  const supportsAttachments = attachments?.supportsAttachments
  const acceptsNativeFiles = attachments?.acceptsNativeFiles ?? false
  const usesLightOcr = attachments?.usesLightOcr ?? false
  const appendExternalFileParts = attachments?.appendFileParts
  const appendExternalFilePartsKey = attachments?.appendFilePartsKey
  const pendingAppshots = attachments?.pendingAppshots ?? []
  const onActionTargetElementChange = attachments?.onActionTargetElementChange
  const toolbar = slots?.toolbar
  const contextBar = slots?.contextBar
  const footer = slots?.footer
  const bangPty = slots?.bangPty
  const bangPtyActive = bangPty?.active === true
  const bangPtyEnabled = bangPty?.enabled === true && !bangPtyActive
  const replaceText = externalSignals?.replaceText
  const replaceTextKey = externalSignals?.replaceTextKey
  const clearDraftKey = externalSignals?.clearDraftKey
  const suspendDraftPersistence = externalSignals?.suspendDraftPersistence ?? false
  const parentReplaceDraft = externalSignals?.replaceDraft
  const parentReplaceDraftKey = externalSignals?.replaceDraftKey
  const appendText = externalSignals?.appendText
  const appendTextKey = externalSignals?.appendTextKey
  const appendContextParts = externalSignals?.appendContextParts
  const appendContextPartsKey = externalSignals?.appendContextPartsKey
  const contextIngress = externalSignals?.contextIngress

  // Per-surface draft persistence — restores draft on remount (e.g. tab switch)
  const surfaceId = view?.surfaceId
  const {
    clearDraft: clearSyncedDraft,
    handleDraftPartsChange,
    replaceDraft: syncedReplaceDraft,
    replaceDraftKey: syncedReplaceDraftKey,
    readMirroredDraft,
    beginDraftSubmit,
    settleDraftSubmit,
  } = useComposerDraftSync(surfaceId ?? '')
  const {
    placeholder = 'Message...',
    availableFiles = EMPTY_FILES,
    searchFiles,
    availablePlugins = EMPTY_PLUGINS,
    searchPlugins,
    availableSkills = EMPTY_SKILLS,
    searchSkills,
    className,
    cardClassName,
    textareaClassName,
    textareaRows,
    inputCollapsed = false,
    attachmentListClassName,
    actionBarClassName,
    toolbarClassName,
    actionsClassName,
    attachButtonClassName,
    attachIconClassName,
    sendButtonClassName,
    onDraftChange,
    onDraftPartsChange,
    onFocusChange,
    sessionId,
    sessionTokens,
    sessionContextWindow,
    compactState,
    runtimeUsageState,
    promptHistory = [],
  } = view ?? {}
  const { textareaAriaLabel = 'Message', sendButtonAriaLabel } = accessibility ?? {}
  const [state, dispatch] = useReducer(composerReducer, INITIAL_COMPOSER_STATE)
  const stateRef = useRef(state)
  stateRef.current = state
  const [activeSlashOptionId, setActiveSlashOptionId] = useState<string | undefined>(undefined)
  const attachmentController = useComposerAttachments({ supportsAttachments })
  const composerAttachments = attachmentController.attachments
  const appendComposerFileParts = attachmentController.appendFileParts
  const clearComposerAttachments = attachmentController.clearAttachments
  const replaceComposerAttachments = attachmentController.replaceAttachments
  const handleAttachmentFilesSelected = attachmentController.handleFilesSelected
  const handleAttachmentPaste = attachmentController.handlePaste
  const promptEditorRef = useRef<PromptEditorController>(null)
  const [pastedTexts, setPastedTexts] = useState<ComposerPastedText[]>([])
  const historyIndexRef = useRef<number | null>(null)
  const historyDraftRef = useRef<ComposerDraft | null>(null)
  const historyAppliedTextRef = useRef<string | null>(null)
  const actionTargetRef = useRef<HTMLDivElement>(null)
  const handleSubmitResult = useCallback((outcome: ComposerSubmitOutcome) => {
    if (!outcome.accepted && !outcome.restored) {
      return
    }

    if (outcome.accepted || outcome.restored) {
      setPastedTexts([])
      historyIndexRef.current = null
      historyDraftRef.current = null
    }
  }, [])
  const setActionTargetElement = useCallback(
    (element: HTMLDivElement | null) => {
      actionTargetRef.current = element
      onActionTargetElementChange?.(element)
    },
    [onActionTargetElementChange],
  )
  const visibleSlashCommands = useMemo(
    () => getVisibleSlashCommands(slashCommands, Boolean(onSlashCommandAction)),
    [onSlashCommandAction, slashCommands],
  )
  const slashPanelItems = useMemo(
    () => getSlashCommandPanelItems(visibleSlashCommands, state.slashQuery),
    [state.slashQuery, visibleSlashCommands],
  )
  const slashPanelHasResults = state.slashActive && slashPanelItems.length > 0
  const mentionItems = useMemo<MentionPickerItem[]>(
    () => [...availablePlugins, ...availableFiles],
    [availableFiles, availablePlugins],
  )
  const searchMentionItems = useCallback(
    async (query: string, signal?: AbortSignal): Promise<MentionPickerItem[]> => {
      const [plugins, files] = await Promise.all([
        searchPlugins ? searchPlugins(query, signal) : Promise.resolve(availablePlugins),
        searchFiles ? searchFiles(query, signal) : Promise.resolve(availableFiles),
      ])
      return [...plugins, ...files]
    },
    [availableFiles, availablePlugins, searchFiles, searchPlugins],
  )

  const mentionRangeRef = useRef<PromptEditorTriggerRange | null>(null)
  const slashRangeRef = useRef<PromptEditorTriggerRange | null>(null)
  const skillRangeRef = useRef<PromptEditorTriggerRange | null>(null)
  const activeSlashCommand = getActiveSlashCommand(
    state.inputValue,
    state.selectedSlashCommand,
    visibleSlashCommands,
  )
  const slashCommandPrefix = activeSlashCommand ? getSlashCommandPrefix(activeSlashCommand) : ''
  const slashAwaitingRequiredArgument = activeSlashCommand
    ? isSlashCommandAwaitingRequiredArgument(state.inputValue, activeSlashCommand)
    : false
  const slashArgumentHint
    = activeSlashCommand?.argumentHint
      && (state.inputValue.replace(LEADING_HORIZONTAL_WHITESPACE_RE, '') === slashCommandPrefix
        || slashAwaitingRequiredArgument)
      ? activeSlashCommand.argumentHint
      : ''
  const actionTargetTestId = testIds?.actionTarget ?? 'chat-composer-action-target'
  const textareaTestId = testIds?.textarea ?? 'chat-composer-textarea'
  const fileInputTestId = testIds?.fileInput ?? 'chat-file-input'
  const attachButtonTestId = testIds?.attachButton ?? 'chat-attach-btn'
  const sendButtonTestId = testIds?.sendButton ?? 'chat-send-btn'
  const stopButtonTestId = testIds?.stopButton ?? 'chat-stop-btn'
  const hasVisibleInputPayload
    = !inputCollapsed
      && (Boolean(state.inputValue.trim())
        || attachmentController.hasAttachments
        || state.contextParts.length > 0
        || pastedTexts.length > 0)
  const hasDraft = hasVisibleInputPayload || Boolean(allowEmptySend) || bangPtyActive
  const bangCommandPreview
    = !bangPtyActive
      && !inputCollapsed
      && !attachmentController.hasAttachments
      && state.contextParts.length === 0
      ? readBangCommandDraft(state.inputValue)
      : null
  const bangCommand
    = !bangPtyActive
      && !inputCollapsed
      && !attachmentController.hasAttachments
      && state.contextParts.length === 0
      ? readBangCommand(state.inputValue)
      : null
  const isBangMode = bangCommandPreview !== null
  const sendBlocked = (isBangMode && bangCommand === null && !bangPtyActive) || slashAwaitingRequiredArgument
  const effectiveDisabled = disabled || isSending
  const textareaRowsClassName
    = textareaRows === undefined
      ? undefined
      : (textareaRowsClasses[textareaRows] ?? textareaRowsClasses[3])
  const isPlanMode = isPlanRuntimeSettings(runtimeSettings?.settings ?? {})
  const isUltraDecoration = decoration === 'ultra'
  const runtimeSettingsDisabled = runtimeSettings?.disabled ?? false
  const onRuntimeSettingsChange = runtimeSettings?.onChange
  const runtimeKind = runtimeSettings?.runtimeKind ?? null

  const handleEditorChange = useCallback(
    (snapshot: PromptEditorSnapshot) => {
      if (historyAppliedTextRef.current === snapshot.text) {
        historyAppliedTextRef.current = null
      }
      else if (historyIndexRef.current !== null) {
        historyIndexRef.current = null
        historyDraftRef.current = null
      }
      const currentState = stateRef.current

      // `!` is only a door into Cradle PTY mode — never keep it as a text prefix.
      if (
        bangPtyEnabled
        && bangPty
        && !attachmentController.hasAttachments
        && snapshot.contextParts.length === 0
        && isComposerBangPtyDoor(snapshot.text)
      ) {
        promptEditorRef.current?.setText('')
        dispatch({
          type: 'input/changed',
          state: {
            ...currentState,
            inputValue: '',
            contextParts: [],
            mentionActive: false,
            mentionQuery: '',
            slashActive: false,
            slashQuery: '',
            skillActive: false,
            skillQuery: '',
            selectedSlashCommand: null,
          },
        })
        bangPty.onEnter()
        return
      }

      const selectedSlashCommand
        = snapshot.trigger?.kind === 'slash'
          ? snapshot.trigger.selectedCommand
          : getActiveSlashCommand(
              snapshot.text,
              currentState.selectedSlashCommand,
              visibleSlashCommands,
            )

      mentionRangeRef.current = snapshot.trigger?.kind === 'file' ? snapshot.trigger.range : null
      slashRangeRef.current = snapshot.trigger?.kind === 'slash' ? snapshot.trigger.range : null
      skillRangeRef.current = snapshot.trigger?.kind === 'skill' ? snapshot.trigger.range : null

      dispatch({
        type: 'input/changed',
        state: {
          ...currentState,
          inputValue: snapshot.text,
          contextParts: snapshot.contextParts,
          mentionActive: snapshot.trigger?.kind === 'file',
          mentionQuery: snapshot.trigger?.kind === 'file' ? snapshot.trigger.query : '',
          slashActive: snapshot.trigger?.kind === 'slash',
          slashQuery: snapshot.trigger?.kind === 'slash' ? snapshot.trigger.query : '',
          skillActive: snapshot.trigger?.kind === 'skill',
          skillQuery: snapshot.trigger?.kind === 'skill' ? snapshot.trigger.query : '',
          selectedSlashCommand,
        },
      })
    },
    [attachmentController.hasAttachments, bangPty, bangPtyEnabled, visibleSlashCommands],
  )

  const handleMentionSelect = useCallback((item: MentionPickerItem) => {
    const range = mentionRangeRef.current
    if (!range) {
      return
    }
    if (item.kind === 'plugin') {
      promptEditorRef.current?.insertPluginMention(item, range)
    }
 else {
      promptEditorRef.current?.insertFileMention(item, range)
    }
    dispatch({ type: 'mention/selected' })
  }, [])

  const handleMentionTabComplete = useCallback((item: MentionPickerItem) => {
    const range = mentionRangeRef.current
    if (!range) {
      return
    }
    if (item.kind === 'plugin') {
      promptEditorRef.current?.insertPluginMention(item, range)
      dispatch({ type: 'mention/selected' })
      return
    }
    promptEditorRef.current?.replaceFileTriggerWithText(item, range)
  }, [])

  const handleSkillSelect = useCallback((item: SkillMentionItem) => {
    const range = skillRangeRef.current
    if (!range) {
      return
    }
    promptEditorRef.current?.insertSkillMention(item, range)
    dispatch({ type: 'skill/selected' })
  }, [])

  const handleSlashCommandSelect = useCallback(
    (command: ChatComposerSlashCommand) => {
      const currentState = stateRef.current
      const range = slashRangeRef.current ?? {
        from: 1,
        to: Math.max(1, currentState.inputValue.length + 1),
      }
      const inputSnapshot = currentState.inputValue

      if (command.action.kind === 'uiAction') {
        dispatch({ type: 'slash/selected', inputValue: currentState.inputValue, command: null })
        void (async () => {
          if (!onSlashCommandAction) {
            return
          }

          const readActionContext = (options?: ComposerActionContextOptions) =>
            readComposerActionContext(actionTargetRef.current, options)
          const result = await onSlashCommandAction(command, readActionContext(), {
            readActionContext,
          })
          if (result?.fileParts?.length) {
            appendComposerFileParts(result.fileParts)
          }
          if (typeof result?.insertText !== 'string') {
            return
          }

          const currentValue = promptEditorRef.current?.getText() ?? inputSnapshot
          if (currentValue !== inputSnapshot) {
            return
          }

          const next = replaceSlashTrigger(
            inputSnapshot,
            range.to - 1,
            range.from - 1,
            result.insertText,
          )
          dispatch({ type: 'slash/selected', inputValue: next.value, command: null })
          promptEditorRef.current?.replaceRangeWithText(range, result.insertText)
        })()
        requestAnimationFrame(() => promptEditorRef.current?.focus())
        return
      }

      if (command.action.kind === 'submitText') {
        const submitText = command.action.text
        const hasComposerPayload
          = composerAttachments.length > 0 || currentState.contextParts.length > 0
        if (
          disabled
          || isSending
          || sendDisabled
          || (command.action.requiresEmptyComposer && hasComposerPayload)
        ) {
          requestAnimationFrame(() => promptEditorRef.current?.focus())
          return
        }

        dispatch({ type: 'slash/selected', inputValue: currentState.inputValue, command: null })
        const submitToken = suspendDraftPersistence ? null : beginDraftSubmit()
        submitAndClearDraft({
          appendFileParts: appendComposerFileParts,
          clearAttachments: clearComposerAttachments,
          contextParts: [],
          dispatch,
          files: [],
          promptEditor: promptEditorRef.current,
          submit,
          text: submitText,
          onResult: (outcome) => {
            handleSubmitResult(outcome)
            settleDraftSubmit(submitToken, outcome.accepted)
          },
        })
        requestAnimationFrame(() => promptEditorRef.current?.focus())
        return
      }

      if (command.action.kind === 'insertIntent') {
        dispatch({ type: 'slash/selected', inputValue: currentState.inputValue, command: null })
        promptEditorRef.current?.insertIntentMention(command.action.intentId, range)
        requestAnimationFrame(() => promptEditorRef.current?.focus())
        return
      }

      const insertText = command.action.text
      const next = replaceSlashTrigger(
        currentState.inputValue,
        range.to - 1,
        range.from - 1,
        insertText,
      )
      const keepsSlashCommand = insertText.trimStart().startsWith(`/${command.name}`)
      dispatch({
        type: 'slash/selected',
        inputValue: next.value,
        command: keepsSlashCommand ? command : null,
      })
      promptEditorRef.current?.replaceRangeWithText(range, insertText)
    },
    [
      appendComposerFileParts,
      beginDraftSubmit,
      clearComposerAttachments,
      composerAttachments,
      disabled,
      handleSubmitResult,
      isSending,
      onSlashCommandAction,
      sendDisabled,
      settleDraftSubmit,
      submit,
      suspendDraftPersistence,
    ],
  )

  const handleSend = useCallback(
    (
      options?: { invertContinuationMode?: boolean },
      submitHandler: ComposerSendHandler = submit,
    ) => {
      if (bangPtyActive && bangPty) {
        if (disabled || isSending || sendDisabled) {
          return
        }
        bangPty.onWriteBack()
        return
      }
      const currentState = stateRef.current
      const editorText = inputCollapsed
        ? ''
        : (promptEditorRef.current?.getText() ?? currentState.inputValue)
      const contextParts = inputCollapsed
        ? []
        : (promptEditorRef.current?.getContextParts() ?? currentState.contextParts)
      const text = appendPastedTextsToPrompt(editorText, pastedTexts)
      const files = inputCollapsed ? [] : composerAttachments
      if (disabled || isSending || sendDisabled || sendBlocked) {
        return
      }
      if (!allowEmptySend && !text && files.length === 0 && contextParts.length === 0) {
        return
      }
      if (inputCollapsed) {
        let result: ComposerSendResult | Promise<ComposerSendResult>
        try {
          result = options ? submitHandler('', [], [], options) : submitHandler('', [], [])
        }
 catch (error) {
          reportComposerSubmitError(error)
          return
        }
        if (isComposerSendPromise(result)) {
          void result.catch(reportComposerSubmitError)
        }
        return
      }

      if (onQuickQuestion) {
        const btwMatch = text.match(BTW_QUICK_QUESTION_RE)
        if (btwMatch?.[1]) {
          const question = btwMatch[1].trim()
          onQuickQuestion(question)
          dispatch({ type: 'input/cleared' })
          promptEditorRef.current?.setText('')
          return
        }
      }

      const submitToken = suspendDraftPersistence ? null : beginDraftSubmit()
      submitAndClearDraft({
        appendFileParts: appendComposerFileParts,
        clearAttachments: clearComposerAttachments,
        contextParts,
        dispatch,
        files,
        options,
        promptEditor: promptEditorRef.current,
        submit: submitHandler,
        text,
        onResult: (outcome) => {
          handleSubmitResult(outcome)
          settleDraftSubmit(submitToken, outcome.accepted)
        },
      })
    },
    [
      allowEmptySend,
      appendComposerFileParts,
      bangPty,
      bangPtyActive,
      beginDraftSubmit,
      clearComposerAttachments,
      composerAttachments,
      disabled,
      inputCollapsed,
      isSending,
      onQuickQuestion,
      sendBlocked,
      sendDisabled,
      submit,
      suspendDraftPersistence,
      handleSubmitResult,
      pastedTexts,
      settleDraftSubmit,
    ],
  )

  const sendVariantActions = useMemo(
    () =>
      (sendVariants ?? []).map(variant => ({
        id: variant.id,
        label: variant.label,
        icon: variant.icon,
        onSelect: () => handleSend(undefined, variant.submitHandler),
      })),
    [sendVariants, handleSend],
  )

  const toggleRuntimeInteractionMode = useCallback(() => {
    if (
      runtimeSettingsDisabled
      || !onRuntimeSettingsChange
      || !supportsPlanModeToggle(runtimeKind)
    ) {
      return false
    }

    const patch = buildPlanModeTogglePatch(runtimeKind, runtimeSettings?.settings ?? {})
    if (!patch) {
      return false
    }
    onRuntimeSettingsChange(patch)
    return true
  }, [onRuntimeSettingsChange, runtimeKind, runtimeSettings?.settings, runtimeSettingsDisabled])

  const handlePaste = useCallback(
    (event: ClipboardEvent) => {
      handleAttachmentPaste(event)
      if (event.defaultPrevented) {
        return
      }
      const text = event.clipboardData?.getData('text/plain') ?? ''
      if (!shouldCollapsePastedText(text)) {
        return
      }
      event.preventDefault()
      setPastedTexts(current => [...current, createComposerPastedText(text)])
    },
    [handleAttachmentPaste],
  )

  const applyComposerDraft = useCallback(
    (draft: ComposerDraft) => {
      promptEditorRef.current?.setDraft(draft.text, draft.contextParts)
      replaceComposerAttachments(draft.files)
      setPastedTexts(draft.pastedTexts)
    },
    [replaceComposerAttachments],
  )

  const applyHistoryDraft = useCallback(
    (draft: ComposerDraft) => {
      historyAppliedTextRef.current = draft.text
      applyComposerDraft(draft)
    },
    [applyComposerDraft],
  )

  const handleKeyDown = useCallback(
    (e: KeyboardEvent) => {
      // Don't interfere with IME composition (e.g. Chinese input)
      if (e.isComposing) {
        return
      }

      if (e.key === 'Tab' && e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey) {
        if (toggleRuntimeInteractionMode()) {
          e.preventDefault()
          e.stopPropagation()
        }
        return
      }

      // If a picker is active, let it handle Enter/Escape/arrows/Tab.
      const currentState = stateRef.current
      const currentSlashPanelHasResults
        = currentState.slashActive
          && getSlashCommandPanelItems(visibleSlashCommands, currentState.slashQuery).length > 0
      if (currentState.mentionActive || currentState.skillActive || currentSlashPanelHasResults) {
        if (['Enter', 'Escape', 'ArrowUp', 'ArrowDown', 'Tab'].includes(e.key)) {
          return
        }
      }

      if (
        (e.key === 'ArrowUp' || e.key === 'ArrowDown')
        && !e.metaKey
        && !e.ctrlKey
        && !e.altKey
        && !e.shiftKey
        && promptHistory.length > 0
      ) {
        const direction = e.key === 'ArrowUp' ? 'older' : 'newer'
        if (promptEditorRef.current?.canNavigateHistory(direction)) {
          const currentIndex = historyIndexRef.current
          if (direction === 'older') {
            if (currentIndex === null) {
              historyDraftRef.current = {
                text: promptEditorRef.current.getText(),
                contextParts: promptEditorRef.current.getContextParts(),
                files: composerAttachments,
                pastedTexts,
              }
            }
            const nextIndex = Math.min((currentIndex ?? -1) + 1, promptHistory.length - 1)
            const nextDraft = promptHistory[nextIndex]
            if (nextDraft) {
              historyIndexRef.current = nextIndex
              applyHistoryDraft(nextDraft)
              e.preventDefault()
              return
            }
          }
 else if (currentIndex !== null) {
            if (currentIndex === 0) {
              const draft = historyDraftRef.current
              historyIndexRef.current = null
              historyDraftRef.current = null
              if (draft) {
                applyHistoryDraft(draft)
              }
            }
 else {
              const nextIndex = currentIndex - 1
              const nextDraft = promptHistory[nextIndex]
              if (nextDraft) {
                historyIndexRef.current = nextIndex
                applyHistoryDraft(nextDraft)
              }
            }
            e.preventDefault()
            return
          }
        }
      }

      if (e.key === 'Enter' && e.shiftKey && (e.metaKey || e.ctrlKey)) {
        e.preventDefault()
        if (submitInNewWindow) {
          handleSend(undefined, submitInNewWindow)
          return
        }
        handleSend({ invertContinuationMode: true })
        return
      }

      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault()
        handleSend()
      }
    },
    [
      applyHistoryDraft,
      composerAttachments,
      handleSend,
      pastedTexts,
      promptHistory,
      submitInNewWindow,
      toggleRuntimeInteractionMode,
      visibleSlashCommands,
    ],
  )

  // Append externally-provided text (e.g. from DnD drop on parent container)
  useEffect(() => {
    if (!appendText) {
      return
    }
    promptEditorRef.current?.appendText(appendText)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [appendTextKey])

  useEffect(() => {
    if (!appendContextParts || appendContextParts.length === 0) {
      return
    }
    const editor = promptEditorRef.current
    if (!editor) {
      return
    }
    const text = editor.getText()
    const position = text.length
    editor.setDraft(text, [
      ...editor.getContextParts(),
      ...appendContextParts.map(part => ({ ...part, position })),
    ])
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [appendContextPartsKey])

  useEffect(() => {
    if (typeof replaceText !== 'string') {
      return
    }
    promptEditorRef.current?.setText(replaceText)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [replaceTextKey])

  useEffect(() => {
    if (clearDraftKey === undefined) {
      return
    }
    clearComposerAttachments()
    setPastedTexts([])
    promptEditorRef.current?.clear()
    dispatch({ type: 'input/cleared' })
    if (surfaceId) {
      clearSyncedDraft()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [clearDraftKey])

  useEffect(() => {
    if (suspendDraftPersistence) {
      return
    }
    const draft = readMirroredDraft() ?? syncedReplaceDraft
    if (!draft) {
      return
    }
    applyComposerDraft(draft)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [syncedReplaceDraftKey, suspendDraftPersistence])

  useEffect(() => {
    if (!parentReplaceDraft) {
      return
    }
    applyComposerDraft(parentReplaceDraft)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [parentReplaceDraftKey])
  useEffect(() => {
    if (!contextIngress) {
      return
    }
    const currentText = promptEditorRef.current?.getText() ?? stateRef.current.inputValue
    promptEditorRef.current?.setDraft(currentText, contextIngress.parts)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [contextIngress?.key])

  const initialPublicationPendingRef = useRef(true)
  useEffect(() => {
    onDraftChange?.(state.inputValue)
    onDraftPartsChange?.(state.inputValue, state.contextParts)
    // The mount-time publication only repeats the composer's initial state,
    // which the draft lifecycle already mirrors — publishing it would be
    // indistinguishable from a user clear. Genuine edits publish from the
    // second run onwards.
    if (initialPublicationPendingRef.current) {
      initialPublicationPendingRef.current = false
      return
    }
    if (!suspendDraftPersistence) {
      handleDraftPartsChange(state.inputValue, state.contextParts, composerAttachments, pastedTexts)
    }
  }, [
    composerAttachments,
    handleDraftPartsChange,
    onDraftChange,
    onDraftPartsChange,
    pastedTexts,
    state.contextParts,
    state.inputValue,
    suspendDraftPersistence,
  ])

  // Append externally-injected file parts (e.g. from Cmd+Cmd appshot hotkey)
  useLayoutEffect(() => {
    if (!appendExternalFileParts || appendExternalFileParts.length === 0) {
      return
    }
    attachmentController.appendFileParts(appendExternalFileParts)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [appendExternalFilePartsKey])

  const handleEditorFocusChange = useCallback(
    (focused: boolean) => {
      onFocusChange?.(focused)
      if (!focused) {
        window.setTimeout(() => {
          dispatch({ type: 'pickers/closed' })
        }, 150)
      }
    },
    [onFocusChange],
  )

  const handleEditorDrop = useCallback(
    (event: DragEvent) => {
      // First, check if this is a workspace file drag (internal drag from file tree)
      const path = event.dataTransfer ? readWorkspaceFileDragText(event.dataTransfer) : ''
      if (path) {
        event.preventDefault()
        event.stopPropagation()
        promptEditorRef.current?.appendText(path)
        return true
      }

      // In local mode, handle external file drops as attachments
      if (acceptsNativeFiles && event.dataTransfer?.files && event.dataTransfer.files.length > 0) {
        event.preventDefault()
        event.stopPropagation()
        void handleAttachmentFilesSelected({
          target: { files: event.dataTransfer.files, value: '' },
        } as ChangeEvent<HTMLInputElement>)
        return true
      }

      return false
    },
    [acceptsNativeFiles, handleAttachmentFilesSelected],
  )

  const handleMentionClose = useCallback(() => {
    dispatch({ type: 'mention/closed' })
  }, [])

  const handleSkillClose = useCallback(() => {
    dispatch({ type: 'skill/closed' })
  }, [])

  const handleSlashClose = useCallback(() => {
    dispatch({ type: 'slash/closed' })
  }, [])

  return (
    <div className={cn('relative w-full z-10', className)}>
      {/* Mention panel — pops up above the composer */}
      <MentionPanel
        items={mentionItems}
        query={state.mentionQuery}
        searchItems={searchMentionItems}
        onSelect={handleMentionSelect}
        onTabComplete={handleMentionTabComplete}
        onClose={handleMentionClose}
        visible={!inputCollapsed && state.mentionActive}
      />
      <SkillMentionPanel
        items={availableSkills}
        query={state.skillQuery}
        searchItems={searchSkills}
        onSelect={handleSkillSelect}
        onClose={handleSkillClose}
        visible={!inputCollapsed && state.skillActive}
      />
      <SlashCommandPanel
        commands={visibleSlashCommands}
        listboxId={CHAT_SLASH_COMMAND_LISTBOX_ID}
        onActiveOptionIdChange={setActiveSlashOptionId}
        query={state.slashQuery}
        onSelect={handleSlashCommandSelect}
        onClose={handleSlashClose}
        visible={!inputCollapsed && state.slashActive}
      />

      {/* Input card — modern clean style, no border-t separator */}
      <div
        ref={setActionTargetElement}
        className={cn(
          'rounded-xl bg-background shadow-md border border-border focus-within:ring-0 focus-within:border-ring/40 transition-[border-color,box-shadow,background-color] duration-200',
          bangPtyActive && 'overflow-hidden rounded-3xl border-zinc-800 bg-zinc-950 focus-within:border-zinc-700',
          cardClassName,
          isPlanMode && [
            'border-amber-400/70 shadow-[0_0_0_1px_rgba(251,191,36,0.18),0_18px_40px_-30px_rgba(245,158,11,0.72)]',
            'focus-within:border-amber-400/90 focus-within:shadow-[0_0_0_1px_rgba(251,191,36,0.34),0_22px_44px_-32px_rgba(245,158,11,0.80)]',
            'dark:border-amber-300/55 dark:shadow-[0_0_0_1px_rgba(252,211,77,0.16),0_18px_40px_-30px_rgba(251,191,36,0.48)]',
            'dark:focus-within:border-amber-300/80 dark:focus-within:shadow-[0_0_0_1px_rgba(252,211,77,0.26),0_22px_44px_-32px_rgba(251,191,36,0.56)]',
          ],
          isUltraDecoration && [
            'border-rose-400/60 shadow-[0_0_0_1px_rgba(251,113,133,0.14),0_18px_40px_-30px_rgba(244,63,94,0.55)]',
            'focus-within:border-rose-400/85 focus-within:shadow-[0_0_0_1px_rgba(251,113,133,0.26),0_22px_44px_-32px_rgba(244,63,94,0.62)]',
            'dark:border-rose-300/50 dark:shadow-[0_0_0_1px_rgba(253,164,175,0.14),0_18px_40px_-30px_rgba(251,113,133,0.45)]',
            'dark:focus-within:border-rose-300/75 dark:focus-within:shadow-[0_0_0_1px_rgba(253,164,175,0.22),0_22px_44px_-32px_rgba(251,113,133,0.52)]',
          ],
          footer && [
            'border-0 bg-transparent shadow-none ring-0',
            'focus-within:border-transparent focus-within:shadow-none',
          ],
        )}
        data-testid={actionTargetTestId}
        data-composer-action-target
      >
        <div
          className={cn(
            'relative',
            footer && [
              'z-10 overflow-hidden rounded-2xl border bg-background',
              isUltraDecoration
                ? [
                    'border-rose-400/60 shadow-[0_1px_2px_rgb(0_0_0_/_0.04),0_8px_24px_-18px_rgba(244,63,94,0.38)]',
                    'focus-within:border-rose-400/85',
                    'dark:border-rose-300/50 dark:focus-within:border-rose-300/75',
                  ]
                : [
                    'border-border/60 shadow-[0_1px_2px_rgb(0_0_0_/_0.04),0_8px_24px_-20px_rgb(0_0_0_/_0.28)]',
                    'focus-within:border-ring/50',
                  ],
            ],
          )}
        >
          {isUltraDecoration && (
            <UltraThinkingDecoration
              className={cn(
                'pointer-events-none absolute inset-0',
                footer ? 'rounded-2xl' : 'rounded-xl',
              )}
            />
          )}
          {!inputCollapsed && (
            <ComposerAttachmentInput
              fileInputRef={attachmentController.fileInputRef}
              onFilesSelected={attachmentController.handleFilesSelected}
              supportsAttachments={attachmentController.supportsAttachments}
              imageOnly={usesLightOcr}
              testId={fileInputTestId}
            />
          )}
          {/* Prompt editor ↔ bang PTY morph */}
          <div className={cn('relative', inputCollapsed && !bangPtyActive && 'hidden')}>
            <div
              className={cn(
                'transition-[opacity,transform,filter] duration-200 ease-[cubic-bezier(0.2,0,0,1)] motion-reduce:transition-none',
                bangPtyActive
                  ? 'pointer-events-none absolute inset-x-0 top-0 opacity-0 blur-[3px] translate-y-1'
                  : 'relative opacity-100 blur-0 translate-y-0',
              )}
              aria-hidden={bangPtyActive || undefined}
            >
              {slashArgumentHint && (
                <div
                  aria-hidden="true"
                  className={cn(
                    'pointer-events-none absolute inset-0 overflow-hidden whitespace-pre-wrap break-words px-4 pt-3.5 pb-2 text-sm text-transparent',
                    textareaRowsClassName ?? 'min-h-20 max-h-60',
                  )}
                  data-testid="slash-argument-hint"
                >
                  <span>{state.inputValue}</span>
                  <span className="text-muted-foreground/45">{slashArgumentHint}</span>
                </div>
              )}
              <PromptEditor
                ref={promptEditorRef}
                onKeyDown={handleKeyDown}
                onPaste={handlePaste}
                onDrop={handleEditorDrop}
                onChange={handleEditorChange}
                onFocusChange={handleEditorFocusChange}
                placeholder={placeholder}
                disabled={effectiveDisabled || bangPtyActive}
                ariaLabel={textareaAriaLabel}
                ariaControls={slashPanelHasResults ? CHAT_SLASH_COMMAND_LISTBOX_ID : undefined}
                ariaExpanded={state.slashActive}
                ariaActiveDescendant={slashPanelHasResults ? activeSlashOptionId : undefined}
                testId={textareaTestId}
                className={cn(textareaRowsClassName, textareaClassName)}
                selectedSlashCommand={state.selectedSlashCommand}
                slashCommands={visibleSlashCommands}
              />
            </div>

            <div
              className={cn(
                'overflow-hidden transition-[opacity,transform,filter,height] duration-200 ease-[cubic-bezier(0.2,0,0,1)] motion-reduce:transition-none',
                bangPtyActive
                  ? 'relative opacity-100 blur-0 translate-y-0'
                  : 'pointer-events-none absolute inset-x-0 top-0 h-0 opacity-0 blur-[3px] translate-y-1',
              )}
              aria-hidden={!bangPtyActive || undefined}
              data-testid="composer-bang-pty-slot"
            >
              {bangPty?.surface}
            </div>
          </div>

          {!inputCollapsed && !bangPtyActive && pastedTexts.length > 0 && (
            <div className={cn('overflow-x-auto px-3 py-2 pb-0', isUltraDecoration && 'relative')}>
              <div className="flex min-w-full w-max gap-2">
                <AnimatePresence mode="popLayout" initial={false}>
                  {pastedTexts.map(pastedText => (
                    <ComposerPastedTextCard
                      key={pastedText.id}
                      pastedText={pastedText}
                      onRemove={() =>
                        setPastedTexts(current =>
                          current.filter(item => item.id !== pastedText.id))}
                      onRestore={() => {
                        promptEditorRef.current?.insertText(pastedText.text)
                        setPastedTexts(current =>
                          current.filter(item => item.id !== pastedText.id))
                      }}
                    />
                  ))}
                </AnimatePresence>
              </div>
            </div>
          )}

          {!inputCollapsed && !bangPtyActive && (
            <ComposerAttachmentList
              attachments={attachmentController.attachments}
              onRemove={attachmentController.removeAttachment}
              pendingAppshots={pendingAppshots}
              className={cn(isUltraDecoration && 'relative', attachmentListClassName)}
            />
          )}

          {/* Action bar — subtle, blends with the card */}
          <div
            className={cn(
              'flex items-center justify-between gap-2 px-3 py-2',
              isUltraDecoration && 'relative',
              bangPtyActive && 'hidden',
              actionBarClassName,
            )}
          >
            {/* Left: custom toolbar from parent */}
            <div className={cn('min-w-0 flex-1', toolbarClassName)}>
              <div className="grid min-w-0 overflow-hidden">
                <div
                  className={cn(
                    'col-start-1 row-start-1 flex min-w-0 items-center gap-2 transition-[opacity,transform,filter] duration-200 ease-[cubic-bezier(0.2,0,0,1)] motion-reduce:transition-none',
                    isBangMode && 'pointer-events-none translate-y-2 opacity-0 blur-[3px]',
                  )}
                >
                  {toolbar}
                </div>
                <div
                  className={cn(
                    'pointer-events-none col-start-1 row-start-1 flex min-w-0 items-center transition-[opacity,transform,filter] duration-200 ease-[cubic-bezier(0.2,0,0,1)] motion-reduce:transition-none',
                    isBangMode
                      ? 'translate-y-0 opacity-100 blur-0'
                      : 'translate-y-2 opacity-0 blur-[3px]',
                  )}
                >
                  <div
                    className="inline-flex h-6 max-w-64 items-center gap-1.5 rounded-md bg-muted px-2 font-mono text-[11px] text-muted-foreground"
                    data-testid="chat-bang-command-indicator"
                  >
                    <SquareTerminalIcon
                      className="size-3.5 shrink-0 opacity-70"
                      aria-hidden="true"
                    />
                    <span className="truncate">{bangCommandPreview}</span>
                    {sendBlocked && (
                      <span
                        className="ml-0.5 h-3 w-1 rounded-full bg-muted-foreground/60"
                        aria-hidden="true"
                      />
                    )}
                  </div>
                </div>
              </div>
            </div>

            <ComposerActions
              actionsClassName={actionsClassName}
              attachButtonClassName={attachButtonClassName}
              attachIconClassName={attachIconClassName}
              sessionId={sessionId}
              sessionTokens={sessionTokens}
              sessionContextWindow={sessionContextWindow}
              compactState={compactState}
              runtimeUsageState={runtimeUsageState}
              contextBar={contextBar}
              disabled={effectiveDisabled}
              sendVariants={sendVariantActions}
              hasDraft={hasDraft}
              isBangMode={isBangMode}
              isPlanMode={isPlanMode}
              isSending={isSending}
              isStreaming={isStreaming}
              attachmentController={inputCollapsed ? null : attachmentController}
              usesLightOcr={usesLightOcr}
              onSend={handleSend}
              onStop={send.stop}
              sendDisabled={sendDisabled}
              sendBlocked={sendBlocked}
              attachButtonTestId={attachButtonTestId}
              sendButtonAriaLabel={sendButtonAriaLabel}
              sendButtonText={sendLabel}
              sendButtonClassName={sendButtonClassName}
              sendButtonTestId={sendButtonTestId}
              stopButtonTestId={stopButtonTestId}
            />
          </div>
        </div>
        {footer && (
          <div className=" relative -mt-4 flex min-h-11 min-w-0 items-center rounded-b-2xl bg-background/90 backdrop-blur-lg text-[13px] shadow-sm">
            <div className="bg-muted/45 h-full w-full px-2.5 pb-1 pt-5 ">{footer}</div>
          </div>
        )}
      </div>
    </div>
  )
}
