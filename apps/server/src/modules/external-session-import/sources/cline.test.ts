import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { createClineSessionSource } from './cline'

const tempDirectories: string[] = []
const previousDataDir = process.env.CRADLE_DATA_DIR

afterEach(() => {
  for (const directory of tempDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true })
  }
  if (previousDataDir === undefined) {
    delete process.env.CRADLE_DATA_DIR
  }
  else {
    process.env.CRADLE_DATA_DIR = previousDataDir
  }
})

describe('cline session source', () => {
  it('discovers session directories with metadata, subagent transcripts, and revision tracking', async () => {
    const root = createDataRoot('cradle-cline-discover-')
    const sessionId = '1787647692270_3vive'
    const sessionDirectory = join(root, 'sessions', sessionId)
    mkdirSync(sessionDirectory, { recursive: true })
    writeClineSession({
      directory: sessionDirectory,
      sessionId,
      meta: {
        session_id: sessionId,
        started_at: '2026-08-25T08:51:40.416Z',
        status: 'completed',
        cwd: '/workspace/project',
        workspace_root: '/workspace/project',
        prompt: '<user_input mode="act">Evaluate this project</user_input>',
        metadata: {
          title: 'Evaluate the project',
          git: { url: 'git@github.com:example/project.git', branch: 'main' },
        },
      },
      messages: [clineUserMessage('user-1', '<user_input mode="act">Evaluate this project</user_input>')],
    })
    writeClineTranscript(sessionDirectory, 'agent_1787718046428_ca82tm', [
      clineUserMessage('agent-user-1', '<user_input mode="act">Inspect the parser</user_input>'),
    ])
    // A directory without a metadata working directory cannot be planned into a
    // Workspace, and one without a transcript is not a conversation.
    writeClineSession({
      directory: join(root, 'sessions', 'no-workspace'),
      sessionId: 'no-workspace',
      meta: { session_id: 'no-workspace', started_at: '2026-08-25T08:51:40.416Z' },
      messages: [clineUserMessage('user-2', 'orphan')],
    })
    mkdirSync(join(root, 'sessions', 'transcript-missing'), { recursive: true })
    const source = createClineSessionSource({ root, concurrency: 2 })

    const descriptors = await source.discover({ sourceHostId: 'local' })

    expect(descriptors).toHaveLength(1)
    expect(descriptors[0]).toMatchObject({
      sourceApp: 'cline',
      externalSessionId: sessionId,
      title: 'Evaluate the project',
      summary: 'Evaluate this project',
      workspacePath: '/workspace/project',
      gitIdentity: {
        originUrl: 'git@github.com:example/project.git',
        branch: 'main',
      },
      childSessionCount: 1,
      createdAt: Math.floor(Date.parse('2026-08-25T08:51:40.416Z') / 1000),
    })
    expect(descriptors[0]?.sourceFiles.map(file => [file.kind, file.sourceId])).toEqual([
      ['main', sessionId],
      ['main', 'session.json'],
      ['subagent', 'agent_1787718046428_ca82tm'],
    ])

    writeClineTranscript(sessionDirectory, 'agent_1787720798212_i0c639', [
      clineUserMessage('agent-user-2', '<user_input mode="act">Second subagent</user_input>'),
    ])
    const [rescan] = await source.discover({ sourceHostId: 'local' })
    expect(rescan?.childSessionCount).toBe(2)
    expect(rescan?.sourceRevision).not.toBe(descriptors[0]?.sourceRevision)
  })

  it('falls back to the stored prompt when the session has no title yet', async () => {
    const root = createDataRoot('cradle-cline-untitled-')
    writeClineSession({
      directory: join(root, 'sessions', '1787647692270_untitled'),
      sessionId: '1787647692270_untitled',
      meta: {
        session_id: '1787647692270_untitled',
        cwd: '/workspace/project',
        prompt: '<user_input mode="plan">Plan the migration</user_input>',
      },
      messages: [clineUserMessage('user-1', '<user_input mode="plan">Plan the migration</user_input>')],
    })

    const [descriptor] = await createClineSessionSource({ root }).discover({ sourceHostId: 'local' })

    expect(descriptor).toMatchObject({
      title: 'Plan the migration',
      summary: 'Plan the migration',
      workspacePath: '/workspace/project',
      gitIdentity: { originUrl: null, branch: null },
    })
  })

  it('projects the transcript from the captured bundle', async () => {
    const root = createDataRoot('cradle-cline-project-')
    const sessionId = '1787647692270_3vive'
    const sessionDirectory = join(root, 'sessions', sessionId)
    mkdirSync(sessionDirectory, { recursive: true })
    writeClineSession({
      directory: sessionDirectory,
      sessionId,
      meta: {
        session_id: sessionId,
        cwd: '/workspace/project',
        prompt: '<user_input mode="act">Investigate import behavior</user_input>',
        metadata: { title: 'Investigate import behavior' },
      },
      messages: [
        clineUserMessage('user-1', '<user_input mode="act">Investigate import behavior</user_input>'),
        clineAssistantMessage('assistant-1', [
          { type: 'thinking', thinking: 'Read the importer first.' },
          { type: 'text', text: 'Checking the importer.' },
          { type: 'tool_use', id: 'tool-1', name: 'read_files', input: { paths: ['src/app.ts'] } },
        ]),
        clineUserMessage('tool-result-1', '', [
          { type: 'tool_result', tool_use_id: 'tool-1', name: 'read_files', content: [{ query: 'src/app.ts', result: 'export const app = 1' }] },
        ]),
        clineUserMessage('tool-result-2', '', [
          { type: 'tool_result', tool_use_id: 'tool-2', name: 'run_commands', content: 'command failed', is_error: true },
        ]),
        clineAssistantMessage('assistant-2', [
          { type: 'text', text: 'Searching the web.' },
        ], {
          modelToolActivities: [{
            toolCallId: 'search-1',
            toolName: 'web_search',
            execution: 'client',
            input: { query: 'cline session format' },
            output: { results: [{ title: 'Cline', url: 'https://cline.bot' }] },
          }],
          invalidToolCalls: [{ toolCallId: 'invalid-1', toolName: 'run_commands' }],
        }),
        clineAssistantMessage('notice-1', [
          { type: 'text', text: 'Provider stream ended unexpectedly.' },
        ], { displayOnly: true, displayRole: 'error' }),
        clineUserMessage('user-2', '<user_input mode="act">Thanks</user_input>', [
          { type: 'image', mediaType: 'image/png', data: 'aGVsbG8=' },
        ]),
      ],
    })
    writeClineTranscript(sessionDirectory, 'agent_1787718046428_ca82tm', [
      clineUserMessage('agent-user-1', '<user_input mode="act">Inspect the parser</user_input>'),
    ])
    const source = createClineSessionSource({ root })

    const [descriptor] = await source.discover({ sourceHostId: 'local' })
    const bundle = await source.capture({ descriptor: descriptor! })
    expect(bundle.manifest.files).toHaveLength(3)
    expect(bundle.manifest.files.map(file => file.kind)).toEqual(['main', 'main', 'subagent'])

    // Projection must read the immutable bundle, never the provider files.
    rmSync(join(root, 'sessions'), { recursive: true, force: true })
    const result = await source.read({ descriptor: descriptor!, bundle })

    expect(result.messages.map(message => message.message.role)).toEqual([
      'user',
      'assistant',
      'assistant',
      'user',
    ])
    expect(result.messages[0]?.message.parts).toEqual([
      { type: 'text', text: 'Investigate import behavior' },
    ])
    expect(result.messages[1]?.message.parts).toEqual([
      { type: 'reasoning', text: 'Read the importer first.' },
      { type: 'text', text: 'Checking the importer.' },
      expect.objectContaining({
        type: 'tool-read_files',
        toolCallId: 'tool-1',
        state: 'output-available',
        output: [{ query: 'src/app.ts', result: 'export const app = 1' }],
      }),
    ])
    expect(result.messages[2]?.message.parts).toEqual([
      { type: 'text', text: 'Searching the web.' },
      expect.objectContaining({
        type: 'tool-web_search',
        toolCallId: 'search-1',
        state: 'output-available',
        input: { query: 'cline session format' },
        output: { results: [{ title: 'Cline', url: 'https://cline.bot' }] },
      }),
    ])
    expect(result.messages[3]?.message.parts).toEqual([
      { type: 'text', text: 'Thanks' },
      { type: 'text', text: '[Imported image was unavailable]' },
    ])
    expect(result.fidelity).toEqual({
      messages: 4,
      toolCalls: 2,
      reasoningParts: 1,
      // The stored system prompt plus the display-only provider notice.
      omittedSystemEntries: 2,
      unavailableAttachments: 1,
      childSessions: 1,
      preservedUnknownEntries: 1,
    })
    expect(result.contentHash).toMatch(/^[a-f0-9]{64}$/)
  })

  it('keeps tool errors on the requesting assistant turn', async () => {
    const root = createDataRoot('cradle-cline-tool-error-')
    const sessionId = '1787647692270_toolerror'
    const sessionDirectory = join(root, 'sessions', sessionId)
    mkdirSync(sessionDirectory, { recursive: true })
    writeClineSession({
      directory: sessionDirectory,
      sessionId,
      meta: { session_id: sessionId, cwd: '/workspace/project' },
      messages: [
        clineUserMessage('user-1', '<user_input mode="act">Run the tests</user_input>'),
        clineAssistantMessage('assistant-1', [
          { type: 'tool_use', id: 'tool-1', name: 'run_commands', input: { commands: ['pnpm test'] } },
        ]),
        clineUserMessage('tool-result-1', '', [
          { type: 'tool_result', tool_use_id: 'tool-1', name: 'run_commands', content: 'TEST FAILED', is_error: true },
        ]),
      ],
    })
    const source = createClineSessionSource({ root })
    const [descriptor] = await source.discover({ sourceHostId: 'local' })
    const bundle = await source.capture({ descriptor: descriptor! })
    const result = await source.read({ descriptor: descriptor!, bundle })

    expect(result.messages).toHaveLength(2)
    expect(result.messages[1]?.message.parts).toEqual([
      expect.objectContaining({
        type: 'tool-run_commands',
        state: 'output-error',
        errorText: 'TEST FAILED',
      }),
    ])
  })
})

function createDataRoot(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix))
  tempDirectories.push(root)
  process.env.CRADLE_DATA_DIR = join(root, 'data')
  return root
}

function writeClineSession(input: {
  directory: string
  sessionId: string
  meta: Record<string, unknown>
  messages: unknown[]
}): void {
  mkdirSync(input.directory, { recursive: true })
  writeJson(join(input.directory, `${input.sessionId}.json`), {
    version: 1,
    source: 'cli',
    ...input.meta,
  })
  writeJson(join(input.directory, `${input.sessionId}.messages.json`), {
    version: 1,
    agent: 'lead',
    sessionId: input.sessionId,
    origin: { source: 'cli', mode: 'user', sessionId: input.sessionId },
    system_prompt: 'You are Cline.',
    messages: input.messages,
  })
}

function writeClineTranscript(directory: string, sourceId: string, messages: unknown[]): void {
  writeJson(join(directory, `${sourceId}.messages.json`), {
    version: 1,
    agent: 'subagent',
    origin: { source: 'cli', mode: 'subagent', parentThreadId: '1787647692270_3vive' },
    messages,
  })
}

function clineUserMessage(id: string, text: string, extraBlocks: unknown[] = []): unknown {
  return {
    id,
    role: 'user',
    ts: Date.parse('2026-08-25T08:51:40.416Z'),
    content: text ? [{ type: 'text', text }, ...extraBlocks] : extraBlocks,
  }
}

function clineAssistantMessage(
  id: string,
  content: unknown[],
  metadata?: Record<string, unknown>,
): unknown {
  return {
    id,
    role: 'assistant',
    ts: Date.parse('2026-08-25T08:52:40.416Z'),
    modelInfo: { id: 'cline/auto', provider: 'cline' },
    content,
    ...(metadata ? { metadata } : {}),
  }
}

function writeJson(path: string, value: unknown): void {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
}
