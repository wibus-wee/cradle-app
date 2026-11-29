import type { Dirent } from 'node:fs'
import { lstat, mkdir, readdir, rm, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, parse, relative, resolve, sep } from 'node:path'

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
  'Partitions',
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

const FACTORY_RESET_STORAGE_MARKER = 'bootstrap/factory-reset-pending'

export async function resetCradleOwnedDataFiles(input: {
  serverDataPath: string
  desktopDataPath: string
  homePath: string
}): Promise<void> {
  await assertSafeResetTargets(input.serverDataPath, [...SERVER_DATA_FILES, ...SERVER_DATA_DIRECTORIES])
  await assertSafeResetTargets(input.desktopDataPath, [
    ...DESKTOP_DATA_FILES,
    ...DESKTOP_DATA_DIRECTORIES,
    FACTORY_RESET_STORAGE_MARKER,
  ])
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

export async function markFactoryResetStorageCleanupPending(userDataPath: string): Promise<void> {
  await assertSafeResetTargets(userDataPath, [FACTORY_RESET_STORAGE_MARKER])
  const markerPath = resolve(userDataPath, FACTORY_RESET_STORAGE_MARKER)
  if (await isSymbolicLink(markerPath)) {
    throw new Error('Factory reset cannot write its marker through a symbolic link')
  }
  await mkdir(dirname(markerPath), { recursive: true })
  await writeFile(markerPath, 'pending\n', 'utf8')
}

export async function completeFactoryResetStorageCleanup(
  userDataPath: string,
  clearDefaultSessionStorage: () => Promise<void>,
): Promise<boolean> {
  const markerPath = resolve(userDataPath, FACTORY_RESET_STORAGE_MARKER)
  let markerStat
  try {
    markerStat = await lstat(markerPath)
  }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return false
    }
    throw error
  }
  await assertSafeResetTargets(userDataPath, [
    ...DESKTOP_DATA_FILES,
    ...DESKTOP_DATA_DIRECTORIES,
    FACTORY_RESET_STORAGE_MARKER,
  ])
  if (!markerStat.isFile() || markerStat.isSymbolicLink()) {
    throw new Error('Factory reset storage marker is not a regular file')
  }

  await clearDefaultSessionStorage()
  await removeEntries(userDataPath, DESKTOP_DATA_FILES)
  await removeEntries(userDataPath, DESKTOP_DATA_DIRECTORIES)
  await rm(markerPath, { force: true })
  return true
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
  await assertNoSymbolicLinkAncestors(root)

  for (const entry of entries) {
    const target = resolve(root, entry)
    const relativeTarget = relative(root, target)
    const parentParts = relativeTarget.split(sep).slice(0, -1)
    let parent = root
    for (const part of parentParts) {
      parent = resolve(parent, part)
      if (await isSymbolicLink(parent)) {
        throw new Error(`Factory reset cannot remove data through a symbolic-link path: ${entry}`)
      }
    }
  }
}

async function assertNoSymbolicLinkAncestors(targetPath: string): Promise<void> {
  const absolutePath = resolve(targetPath)
  const root = parse(absolutePath).root
  let currentPath = root
  for (const part of relative(root, absolutePath).split(sep).filter(Boolean)) {
    currentPath = resolve(currentPath, part)
    if (await isSymbolicLink(currentPath)) {
      throw new Error(`Factory reset cannot remove data through a symbolic-link path: ${currentPath}`)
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
