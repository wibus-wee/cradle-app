import type { Stats } from 'node:fs'
import { readdir, readFile, stat } from 'node:fs/promises'
import { basename, join } from 'node:path'

import type { UIMessage } from 'ai'
import { z } from 'zod'

import {
  captureExternalSessionBundle,
  openExternalSessionBundleFile,
} from '../bundle-store'
import { defaultClineImportRoots } from '../cradle-runtime-roots'
import {
  compactText,
  createCandidateId,
  createContentHash,
  createImportedMessageId,
  createSourceFilesRevision,
  emptyGitIdentity,
  importedMessage,
  mergeExternalSessionDescriptors,
  titleFromText,
  unixSeconds,
} from '../source-utils'
import type {
  ExternalSessionBundle,
  ExternalSessionBundleFile,
  ExternalSessionDescriptor,
  ExternalSessionDiscoverInput,
  ExternalSessionFidelityReport,
  ExternalSessionImportMessage,
  ExternalSessionReadResult,
  ExternalSessionSourceAdapter,
  ExternalSessionSourceFile,
} from '../types'

/**
 * Cline CLI keeps one directory per session under `<data dir>/sessions`:
 *
 *   <session id>/<session id>.json            session metadata (cwd, model, title)
 *   <session id>/<session id>.messages.json   transcript (agent content blocks)
 *   <session id>/agent_<id>.messages.json     spawned subagent transcripts
 *   <session id>/<session id>.compaction.json derived compaction snapshot
 *
 * Format authority is Cline's own session store (`@cline/core` session
 * history: session schema, `<root>__<agent>` subagent ids, `agent_<id>`
 * transcript files) and magpie's reader of the same store
 * (github.com/yetone/magpie internal/sessions). The compaction snapshot only
 * restates a prefix of the transcript for the model window, so capture skips
 * it: it never adds history the transcript lacks, and bundling it would make a
 * compaction event look like a transcript revision.
 */
const ClineContentBlockSchema = z.object({
  type: z.string(),
  text: z.string().optional(),
  thinking: z.string().optional(),
  id: z.string().optional(),
  name: z.string().optional(),
  input: z.unknown().optional(),
  tool_use_id: z.string().optional(),
  content: z.unknown().optional(),
  is_error: z.boolean().optional(),
  path: z.string().optional(),
  data: z.string().optional(),
  mediaType: z.string().optional(),
}).passthrough()

const ClineToolActivitySchema = z.object({
  toolCallId: z.string().optional(),
  toolName: z.string().optional(),
  execution: z.string().optional(),
  input: z.unknown().optional(),
  output: z.unknown().optional(),
}).passthrough()

const ClineTranscriptMessageSchema = z.object({
  id: z.string(),
  role: z.string(),
  content: z.array(ClineContentBlockSchema),
  ts: z.number().optional(),
  modelInfo: z.object({
    id: z.string().optional(),
    provider: z.string().optional(),
  }).passthrough().optional(),
  // `displayOnly` marks provider-written notices (terminal errors, recovery
  // prompts) that Cline shows but never sends as conversation turns.
  // `modelToolActivities` records tools the provider executed on its own, e.g.
  // native web search, which therefore has no tool_use/tool_result pair.
  metadata: z.object({
    displayOnly: z.boolean().optional(),
    displayRole: z.string().optional(),
    invalidToolCalls: z.array(z.unknown()).optional(),
    modelToolActivities: z.array(ClineToolActivitySchema).optional(),
  }).passthrough().optional(),
}).passthrough()

const ClineTranscriptSchema = z.object({
  version: z.number().optional(),
  agent: z.string().optional(),
  sessionId: z.string().optional(),
  origin: z.object({
    source: z.string().optional(),
    mode: z.string().optional(),
    parentThreadId: z.string().optional(),
  }).passthrough().optional(),
  messages: z.array(ClineTranscriptMessageSchema),
  system_prompt: z.string().optional(),
}).passthrough()

const ClineSessionMetaSchema = z.object({
  version: z.number().optional(),
  session_id: z.string().optional(),
  source: z.string().optional(),
  status: z.string().optional(),
  interactive: z.boolean().optional(),
  provider: z.string().optional(),
  model: z.string().optional(),
  cwd: z.string().optional(),
  workspace_root: z.string().optional(),
  started_at: z.string().optional(),
  ended_at: z.string().optional(),
  prompt: z.string().optional(),
  messages_path: z.string().optional(),
  compaction_path: z.string().optional(),
  metadata: z.object({
    title: z.string().optional(),
    git: z.object({
      url: z.string().optional(),
      branch: z.string().optional(),
    }).passthrough().optional(),
  }).passthrough().optional(),
}).passthrough()

type ClineContentBlock = z.infer<typeof ClineContentBlockSchema>
type ClineSessionMeta = z.infer<typeof ClineSessionMetaSchema>
type ClineTranscript = z.infer<typeof ClineTranscriptSchema>
type MutableToolPart = UIMessage['parts'][number] & {
  toolCallId?: string
  state?: string
  output?: unknown
  errorText?: string
}

const CLINE_SUBAGENT_TRANSCRIPT_SUFFIX = '.messages.json'
// Cline wraps every user prompt in its own mode envelope before storing it.
const CLINE_USER_ENVELOPE_PATTERN = /<\/?user_input(?:\s[^>]*)?>/g

export interface ClineSessionSourceOptions {
  roots?: string[]
  root?: string
  concurrency?: number
}

function resolveClineRoots(options: ClineSessionSourceOptions): string[] {
  if (options.roots) {
    return options.roots
  }
  if (options.root) {
    return [options.root]
  }
  return defaultClineImportRoots()
}

export function createClineSessionSource(
  options: ClineSessionSourceOptions = {},
): ExternalSessionSourceAdapter {
  const roots = resolveClineRoots(options)
  return {
    sourceApp: 'cline',
    async discover(input) {
      const discoveries = await Promise.all(roots.map(root =>
        discoverClineSessions(root, input, options.concurrency ?? 16)))
      return mergeExternalSessionDescriptors(discoveries.flat())
        .sort((left, right) => (right.updatedAt ?? 0) - (left.updatedAt ?? 0))
        .slice(0, input.limit ?? 2_000)
    },
    async capture(input) {
      return await captureExternalSessionBundle(input.descriptor)
    },
    async read(input) {
      return await readClineSession(input.descriptor, input.bundle.manifest.files, input.bundle)
    },
  }
}

async function discoverClineSessions(
  root: string,
  input: ExternalSessionDiscoverInput,
  concurrency: number,
): Promise<ExternalSessionDescriptor[]> {
  const sessionRoot = join(root, 'sessions')
  const entries = await readdir(sessionRoot, { withFileTypes: true }).catch(() => [])
  const directories = entries
    .filter(entry => entry.isDirectory())
    .map(entry => join(sessionRoot, entry.name))
  const descriptors = (await mapConcurrent(directories, concurrency, async directory =>
    await readClineDescriptor(directory, input.sourceHostId)))
    .filter((descriptor): descriptor is ExternalSessionDescriptor => descriptor !== null)
  return descriptors
}

async function readClineDescriptor(
  directory: string,
  sourceHostId: string,
): Promise<ExternalSessionDescriptor | null> {
  const externalSessionId = basename(directory)
  const transcriptPath = join(directory, `${externalSessionId}${CLINE_SUBAGENT_TRANSCRIPT_SUFFIX}`)
  const transcriptStat = await stat(transcriptPath).catch(() => null)
  if (!transcriptStat?.isFile()) {
    return null
  }
  const meta = await readClineSessionMeta(join(directory, `${externalSessionId}.json`))
  // Session creation writes the metadata first; a directory without a working
  // directory cannot be planned into a Workspace, so it is not a candidate.
  const workspacePath = meta?.workspace_root ?? meta?.cwd ?? ''
  if (!workspacePath) {
    return null
  }

  const sourceFiles = await readClineSourceFiles({
    directory,
    externalSessionId,
    transcriptPath,
    transcriptStat,
  })
  const promptText = stripClineUserEnvelope(meta?.prompt ?? '')
  const updatedAt = Math.floor(Math.max(...sourceFiles.map(file => file.modifiedAtMs)) / 1000)
  const estimatedBytes = sourceFiles.reduce((total, file) => total + file.size, 0)
  return {
    candidateId: createCandidateId({ sourceHostId, sourceApp: 'cline', externalSessionId }),
    sourceHostId,
    sourceApp: 'cline',
    externalSessionId,
    sourcePath: transcriptPath,
    sourceRevision: createSourceFilesRevision({ externalSessionId, files: sourceFiles }),
    title: titleFromText(
      meta?.metadata?.title ?? promptText,
      `Cline session ${externalSessionId.slice(0, 8)}`,
    ),
    summary: promptText ? compactText(promptText, 180) : null,
    workspacePath,
    gitIdentity: {
      ...emptyGitIdentity(),
      originUrl: meta?.metadata?.git?.url ?? null,
      branch: meta?.metadata?.git?.branch ?? null,
    },
    createdAt: unixSeconds(meta?.started_at),
    updatedAt,
    archived: false,
    estimatedBytes,
    childSessionCount: sourceFiles.filter(file => file.kind === 'subagent').length,
    sourceFiles,
  }
}

async function readClineSourceFiles(input: {
  directory: string
  externalSessionId: string
  transcriptPath: string
  transcriptStat: Stats
}): Promise<ExternalSessionSourceFile[]> {
  // Bundle order is projection order: transcript first, then the metadata that
  // carries titles and cwd, then subagent transcripts.
  const files: ExternalSessionSourceFile[] = [{
    path: input.transcriptPath,
    kind: 'main',
    sourceId: input.externalSessionId,
    size: input.transcriptStat.size,
    modifiedAtMs: input.transcriptStat.mtimeMs,
  }]
  const metaPath = join(input.directory, `${input.externalSessionId}.json`)
  const metaStat = await stat(metaPath).catch(() => null)
  if (metaStat?.isFile()) {
    files.push({
      path: metaPath,
      kind: 'main',
      sourceId: 'session.json',
      size: metaStat.size,
      modifiedAtMs: metaStat.mtimeMs,
    })
  }
  const entries = await readdir(input.directory, { withFileTypes: true }).catch(() => [])
  const childNames = entries
    .filter(entry => entry.isFile()
      && entry.name.startsWith('agent_')
      && entry.name.endsWith(CLINE_SUBAGENT_TRANSCRIPT_SUFFIX))
    .map(entry => entry.name)
    .sort()
  for (const name of childNames) {
    const path = join(input.directory, name)
    const childStat = await stat(path).catch(() => null)
    if (!childStat?.isFile()) {
      continue
    }
    files.push({
      path,
      kind: 'subagent',
      sourceId: basename(name, CLINE_SUBAGENT_TRANSCRIPT_SUFFIX),
      size: childStat.size,
      modifiedAtMs: childStat.mtimeMs,
    })
  }
  return files
}

async function readClineSession(
  descriptor: ExternalSessionDescriptor,
  files: ExternalSessionBundleFile[],
  bundle: ExternalSessionBundle,
): Promise<ExternalSessionReadResult> {
  const transcriptFile = files.find(file => file.sourceId === descriptor.externalSessionId)
  if (!transcriptFile) {
    throw new Error(`Cline session ${descriptor.externalSessionId} bundle has no transcript file`)
  }
  const transcript = parseClineTranscript(await readBundleMemberText(bundle, transcriptFile))
  if (!transcript) {
    throw new Error(`Cline session ${descriptor.externalSessionId} transcript is not readable JSON`)
  }

  const fidelity: ExternalSessionFidelityReport = {
    messages: 0,
    toolCalls: 0,
    reasoningParts: 0,
    omittedSystemEntries: transcript.system_prompt ? 1 : 0,
    unavailableAttachments: 0,
    childSessions: files.filter(file => file.kind === 'subagent').length,
    preservedUnknownEntries: 0,
  }
  const messages: ExternalSessionImportMessage[] = []
  let pendingAssistant: ExternalSessionImportMessage | null = null

  const flushAssistant = () => {
    if (pendingAssistant?.message.parts.length) {
      messages.push(pendingAssistant)
    }
    pendingAssistant = null
  }

  for (const entry of transcript.messages) {
    const createdAt = unixSeconds(entry.ts)
    if (entry.role === 'assistant') {
      // Provider notices are display-only rows, not conversation turns.
      if (entry.metadata?.displayOnly) {
        fidelity.omittedSystemEntries += 1
        continue
      }
      flushAssistant()
      const message = importedMessage({
        id: importedMessageId(descriptor, entry.id),
        role: 'assistant',
        parts: [],
        sourceEntryIds: [entry.id],
        createdAt,
        descriptor,
      })
      for (const block of entry.content) {
        const part = clineAssistantPart(block, fidelity)
        if (part) {
          message.message.parts.push(part)
        }
      }
      for (const activity of entry.metadata?.modelToolActivities ?? []) {
        const part = clineToolActivityPart(activity, fidelity)
        if (part) {
          message.message.parts.push(part)
        }
      }
      fidelity.preservedUnknownEntries += entry.metadata?.invalidToolCalls?.length ?? 0
      pendingAssistant = message
      continue
    }
    if (entry.role !== 'user') {
      fidelity.preservedUnknownEntries += 1
      continue
    }

    // Tool results are stored as their own user-side rows; they belong to the
    // assistant turn that requested them, exactly like Claude's JSONL layout.
    for (const block of entry.content) {
      if (block.type === 'tool_result' && block.tool_use_id) {
        applyClineToolResult(pendingAssistant, block)
      }
    }
    const parts = clineUserParts(entry.content, fidelity)
    if (parts.length > 0) {
      flushAssistant()
      messages.push(importedMessage({
        id: importedMessageId(descriptor, entry.id),
        role: 'user',
        parts,
        sourceEntryIds: [entry.id],
        createdAt,
        descriptor,
      }))
    }
  }
  flushAssistant()
  fidelity.messages = messages.length
  return { descriptor, contentHash: createContentHash(messages), messages, fidelity }
}

function clineAssistantPart(
  block: ClineContentBlock,
  fidelity: ExternalSessionFidelityReport,
): UIMessage['parts'][number] | null {
  if (block.type === 'text') {
    // Cline writes placeholder text blocks that carry only whitespace.
    return block.text?.trim() ? { type: 'text', text: block.text } : null
  }
  if (block.type === 'thinking') {
    if (!block.thinking && !block.text) {
      return null
    }
    fidelity.reasoningParts += 1
    return { type: 'reasoning', text: block.thinking ?? block.text ?? '' }
  }
  if (block.type === 'tool_use' && block.id && block.name) {
    fidelity.toolCalls += 1
    return {
      type: `tool-${block.name}`,
      toolCallId: block.id,
      state: 'input-available',
      input: block.input ?? {},
    } as UIMessage['parts'][number]
  }
  fidelity.preservedUnknownEntries += 1
  return null
}

/**
 * Tools the provider ran itself (native web search and friends) carry no
 * tool_use block in the transcript, so the activity record is the only trace of
 * them. It becomes a completed tool part on the assistant turn that requested
 * it, keeping the search evidence the user saw.
 */
function clineToolActivityPart(
  activity: z.infer<typeof ClineToolActivitySchema>,
  fidelity: ExternalSessionFidelityReport,
): UIMessage['parts'][number] | null {
  if (!activity.toolName) {
    fidelity.preservedUnknownEntries += 1
    return null
  }
  fidelity.toolCalls += 1
  return {
    type: `tool-${activity.toolName}`,
    toolCallId: activity.toolCallId ?? `activity-${activity.toolName}-${fidelity.toolCalls}`,
    state: 'output-available',
    input: activity.input ?? {},
    output: activity.output ?? null,
  } as UIMessage['parts'][number]
}

function clineUserParts(
  blocks: ClineContentBlock[],
  fidelity: ExternalSessionFidelityReport,
): UIMessage['parts'] {
  const parts: UIMessage['parts'] = []
  for (const block of blocks) {
    if (block.type === 'text') {
      const text = stripClineUserEnvelope(block.text ?? '')
      if (text) {
        parts.push({ type: 'text', text })
      }
      continue
    }
    if (block.type === 'tool_result') {
      continue
    }
    if (block.type === 'image') {
      fidelity.unavailableAttachments += 1
      parts.push({ type: 'text', text: '[Imported image was unavailable]' })
      continue
    }
    if (block.type === 'file') {
      fidelity.unavailableAttachments += 1
      parts.push({
        type: 'text',
        text: `[Imported file attachment: ${block.path ?? 'unknown path'}]`,
      })
      continue
    }
    fidelity.preservedUnknownEntries += 1
  }
  return parts
}

function applyClineToolResult(
  assistant: ExternalSessionImportMessage | null,
  block: ClineContentBlock,
): void {
  const part = assistant?.message.parts.find(candidate =>
    (candidate as MutableToolPart).toolCallId === block.tool_use_id) as MutableToolPart | undefined
  if (!part) {
    return
  }
  part.state = block.is_error ? 'output-error' : 'output-available'
  if (block.is_error) {
    part.errorText = readClineToolResultText(block.content)
  }
  else {
    part.output = block.content ?? ''
  }
}

/**
 * Cline stores each prompt inside the mode envelope it sent to the model
 * (`<user_input mode="act">…</user_input>`). The tags are Cline's transport
 * detail, so the imported transcript keeps only what the user typed.
 */
function stripClineUserEnvelope(value: string): string {
  return value.replace(CLINE_USER_ENVELOPE_PATTERN, '').trim()
}

function readClineToolResultText(value: unknown): string {
  return typeof value === 'string' ? value : JSON.stringify(value ?? '')
}

async function readClineSessionMeta(path: string): Promise<ClineSessionMeta | null> {
  try {
    const parsed = ClineSessionMetaSchema.safeParse(JSON.parse(await readFile(path, 'utf8')))
    return parsed.success ? parsed.data : null
  }
  catch {
    return null
  }
}

function parseClineTranscript(raw: string): ClineTranscript | null {
  try {
    const parsed = ClineTranscriptSchema.safeParse(JSON.parse(raw))
    return parsed.success ? parsed.data : null
  }
  catch {
    return null
  }
}

async function readBundleMemberText(
  bundle: ExternalSessionBundle,
  file: ExternalSessionBundleFile,
): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of openExternalSessionBundleFile(bundle, file)) {
    chunks.push(chunk as Buffer)
  }
  return Buffer.concat(chunks).toString('utf8')
}

async function mapConcurrent<TInput, TOutput>(
  inputs: TInput[],
  concurrency: number,
  mapper: (input: TInput) => Promise<TOutput>,
): Promise<TOutput[]> {
  const results = Array.from<TOutput>({ length: inputs.length })
  let nextIndex = 0
  const workers = Array.from({ length: Math.min(concurrency, inputs.length) }, async () => {
    while (nextIndex < inputs.length) {
      const index = nextIndex
      nextIndex += 1
      results[index] = await mapper(inputs[index]!)
    }
  })
  await Promise.all(workers)
  return results
}

function importedMessageId(
  descriptor: ExternalSessionDescriptor,
  sourceEntryId: string,
): string {
  return createImportedMessageId({
    sourceApp: descriptor.sourceApp,
    externalSessionId: descriptor.externalSessionId,
    sourceEntryId,
  })
}
