import type { Dirent } from 'node:fs'
import { lstat, readdir, rm } from 'node:fs/promises'
import { isAbsolute, relative, resolve, sep } from 'node:path'

const SERVER_DATA_FILES = [
  'cradle.db',
  'cradle.db-shm',
  'cradle.db-wal',
  'cradle.db.compact.backup',
  'cradle.db.compact.tmp',
  'credential-secret',
  'credential-secret.keychain-backup',
  'legacy-remote-network-v1.json',
  'server-process-exits.ndjson',
] as const

const SERVER_DATA_DIRECTORIES = [
  'acp',
  'assets',
  'blobs',
  'chat-artifacts',
  'chat-runtime/traces',
  'chronicle',
  'diagnostics',
  'download-center',
  'external-session-import',
  'jar-sessions',
  'logs',
  'mcp-servers',
  'plugin-sources-cache',
  'plugins',
  'preferences',
  'runtimes',
  'terminal-history',
  'workflow-rules',
  'workspace/renditions',
] as const

const DESKTOP_DATA_FILES = [
  'cli/server.json',
  'main-window-state.json',
  'tearoff-window-size.json',
] as const

const DESKTOP_DATA_DIRECTORIES = [
  'download-center',
  'mac-captures',
  'marketplace/plugins',
  'marketplace/receipts',
  'marketplace/tmp',
  'node-compile-cache',
] as const

const CRADLE_HOME_DIRECTORIES = [
  '.cradle/chronicle',
  '.cradle/runtimes',
  '.cradle/skills',
] as const

export async function resetCradleOwnedDataFiles(input: {
  serverDataPath: string
  desktopDataPath: string
  homePath: string
}): Promise<void> {
  await assertSafeResetTargets(input.serverDataPath, [...SERVER_DATA_FILES, ...SERVER_DATA_DIRECTORIES])
  await assertSafeResetTargets(input.desktopDataPath, [...DESKTOP_DATA_FILES, ...DESKTOP_DATA_DIRECTORIES])
  await assertSafeResetTargets(input.homePath, [...CRADLE_HOME_DIRECTORIES, '.cradle/agents'])
  await assertSafeAgentSkillTargets(input.homePath)
  await removeEntries(input.serverDataPath, SERVER_DATA_FILES)
  await removeEntries(input.serverDataPath, SERVER_DATA_DIRECTORIES)
  await removeRotatedServerLogs(input.serverDataPath)
  await removeEntries(input.desktopDataPath, DESKTOP_DATA_FILES)
  await removeEntries(input.desktopDataPath, DESKTOP_DATA_DIRECTORIES)
  await removeEntries(input.homePath, CRADLE_HOME_DIRECTORIES)
  await removeAgentSkills(input.homePath)
}

async function assertSafeAgentSkillTargets(homePath: string): Promise<void> {
  const agentsRoot = resolve(homePath, '.cradle/agents')
  if (await isSymbolicLink(agentsRoot)) {
    throw new Error('Factory reset cannot remove agent skills through a symbolic-link path')
  }
  let entries: Dirent[]
  try {
    entries = await readdir(agentsRoot, { withFileTypes: true })
  }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return
    }
    throw error
  }

  for (const entry of entries) {
    if (entry.isDirectory() && await isSymbolicLink(resolve(agentsRoot, entry.name))) {
      throw new Error('Factory reset cannot remove agent skills through a symbolic-link path')
    }
  }
}

async function removeAgentSkills(homePath: string): Promise<void> {
  const agentsRoot = resolve(homePath, '.cradle/agents')
  let entries: Dirent[]
  try {
    entries = await readdir(agentsRoot, { withFileTypes: true })
  }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return
    }
    throw error
  }

  for (const entry of entries) {
    if (entry.isDirectory()) {
      await rm(resolve(agentsRoot, entry.name, 'skills'), { force: true, recursive: true })
    }
  }
}

async function assertSafeResetTargets(rootPath: string, entries: readonly string[]): Promise<void> {
  const root = resolve(rootPath)
  if (await isSymbolicLink(root)) {
    throw new Error('Factory reset cannot remove data through a symbolic-link root')
  }

  for (const entry of entries) {
    const target = resolve(root, entry)
    const relativeTarget = relative(root, target)
    const parentParts = relativeTarget.split(sep).slice(0, -1)
    let parent = root
    for (const part of parentParts) {
      parent = resolve(parent, part)
      if (await isSymbolicLink(parent)) {
        throw new Error('Factory reset cannot remove data through a symbolic-link path: ' + entry)
      }
    }
  }
}

async function isSymbolicLink(path: string): Promise<boolean> {
  try {
    return (await lstat(path)).isSymbolicLink()
  }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return false
    }
    throw error
  }
}

async function removeEntries(rootPath: string, entries: readonly string[]): Promise<void> {
  const root = resolve(rootPath)
  for (const entry of entries) {
    const target = resolve(root, entry)
    const relativeTarget = relative(root, target)
    if (relativeTarget === '..' || relativeTarget.startsWith(`..${sep}`) || isAbsolute(relativeTarget)) {
      throw new Error(`Factory reset path escapes its root: ${entry}`)
    }
    await rm(target, { force: true, recursive: true })
  }
}

async function removeRotatedServerLogs(serverDataPath: string): Promise<void> {
  const root = resolve(serverDataPath)
  let entries: string[]
  try {
    entries = await readdir(root)
  }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return
    }
    throw error
  }

  for (const entry of entries) {
    if (entry === 'server.log' || /^server\.log\.\d+$/.test(entry)) {
      await rm(resolve(root, entry), { force: true, recursive: true })
    }
  }
}
