import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  completeFactoryResetStorageCleanup,
  markFactoryResetStorageCleanupPending,
  resetCradleOwnedDataFiles,
} from './factory-reset'

const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { force: true, recursive: true })))
})

describe('resetCradleOwnedDataFiles', () => {
  it('removes Cradle-owned state while preserving project and unknown files', async () => {
    const fixtureRoot = await mkdtemp(join(await realpath(tmpdir()), 'cradle-factory-reset-'))
    roots.push(fixtureRoot)
    const serverDataPath = join(fixtureRoot, 'server-data')
    const desktopDataPath = join(fixtureRoot, 'desktop-data')
    const homePath = join(fixtureRoot, 'home')

    const files = [
      join(serverDataPath, 'cradle.db'),
      join(serverDataPath, 'server.log.2'),
      join(serverDataPath, 'chat-artifacts', 'artifact.json'),
      join(serverDataPath, 'worktrees', 'project', 'README.md'),
      join(serverDataPath, 'jarvis-workspace', 'project.ts'),
      join(serverDataPath, 'custom', 'keep.txt'),
      join(desktopDataPath, 'marketplace', 'plugins', 'installed', 'package.json'),
      join(desktopDataPath, 'Partitions', 'persisted-browser', 'Cookies'),
      join(desktopDataPath, 'bootstrap', 'data-root.json'),
      join(homePath, '.cradle', 'skills', 'custom-skill', 'SKILL.md'),
      join(homePath, '.cradle', 'agents', 'agent-1', 'project.ts'),
      join(homePath, '.cradle', 'agents', 'agent-1', 'skills', 'agent-skill', 'SKILL.md'),
    ]
    for (const file of files) {
      await mkdir(dirname(file), { recursive: true })
      await writeFile(file, file)
    }

    await resetCradleOwnedDataFiles({ serverDataPath, desktopDataPath, homePath })

    await expect(readFile(join(serverDataPath, 'cradle.db'))).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(readFile(join(serverDataPath, 'server.log.2'))).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(readFile(join(serverDataPath, 'chat-artifacts', 'artifact.json'))).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(readFile(join(desktopDataPath, 'marketplace', 'plugins', 'installed', 'package.json'))).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(readFile(join(desktopDataPath, 'Partitions', 'persisted-browser', 'Cookies'))).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(readFile(join(desktopDataPath, 'bootstrap', 'data-root.json'), 'utf8')).resolves.toBe(
      join(desktopDataPath, 'bootstrap', 'data-root.json'),
    )
    await expect(readFile(join(homePath, '.cradle', 'skills', 'custom-skill', 'SKILL.md'))).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(readFile(join(homePath, '.cradle', 'agents', 'agent-1', 'skills', 'agent-skill', 'SKILL.md'))).rejects.toMatchObject({ code: 'ENOENT' })

    await expect(readFile(join(serverDataPath, 'worktrees', 'project', 'README.md'), 'utf8')).resolves.toBe(
      join(serverDataPath, 'worktrees', 'project', 'README.md'),
    )
    await expect(readFile(join(serverDataPath, 'jarvis-workspace', 'project.ts'), 'utf8')).resolves.toBe(
      join(serverDataPath, 'jarvis-workspace', 'project.ts'),
    )
    await expect(readFile(join(serverDataPath, 'custom', 'keep.txt'), 'utf8')).resolves.toBe(
      join(serverDataPath, 'custom', 'keep.txt'),
    )
    await expect(readFile(join(homePath, '.cradle', 'agents', 'agent-1', 'project.ts'), 'utf8')).resolves.toBe(
      join(homePath, '.cradle', 'agents', 'agent-1', 'project.ts'),
    )
  })

  it.skipIf(process.platform === 'win32')('refuses symbolic-link paths before deleting any data', async () => {
    const fixtureRoot = await mkdtemp(join(await realpath(tmpdir()), 'cradle-factory-reset-'))
    roots.push(fixtureRoot)
    const serverDataPath = join(fixtureRoot, 'server-data')
    const projectPath = join(fixtureRoot, 'project')
    const linkedWorkspacePath = join(serverDataPath, 'workspace')
    await mkdir(serverDataPath, { recursive: true })
    await mkdir(join(projectPath, 'renditions'), { recursive: true })
    await writeFile(join(serverDataPath, 'cradle.db'), 'fixture database')
    await writeFile(join(projectPath, 'renditions', 'source.ts'), 'project file')
    await symlink(projectPath, linkedWorkspacePath, 'dir')

    await expect(resetCradleOwnedDataFiles({
      serverDataPath,
      desktopDataPath: join(fixtureRoot, 'desktop-data'),
      homePath: join(fixtureRoot, 'home'),
    })).rejects.toThrow('symbolic-link path')

    await expect(readFile(join(serverDataPath, 'cradle.db'), 'utf8')).resolves.toBe('fixture database')
    await expect(readFile(join(projectPath, 'renditions', 'source.ts'), 'utf8')).resolves.toBe('project file')
  })

  it.skipIf(process.platform === 'win32')('rejects a symlinked root ancestor before deleting data', async () => {
    const fixtureRoot = await mkdtemp(join(await realpath(tmpdir()), 'cradle-factory-reset-'))
    roots.push(fixtureRoot)
    const realRoot = join(fixtureRoot, 'real-data')
    const linkedRoot = join(fixtureRoot, 'linked-data')
    await mkdir(realRoot, { recursive: true })
    await symlink(realRoot, linkedRoot, 'dir')
    await writeFile(join(realRoot, 'cradle.db'), 'fixture database')

    await expect(resetCradleOwnedDataFiles({
      serverDataPath: join(linkedRoot, 'server'),
      desktopDataPath: join(fixtureRoot, 'desktop-data'),
      homePath: join(fixtureRoot, 'home'),
    })).rejects.toThrow('symbolic-link path')
    await expect(readFile(join(realRoot, 'cradle.db'), 'utf8')).resolves.toBe('fixture database')
  })

  it('repeats cleanup before startup so state written during shutdown cannot return', async () => {
    const fixtureRoot = await mkdtemp(join(await realpath(tmpdir()), 'cradle-factory-reset-'))
    roots.push(fixtureRoot)
    const serverDataPath = join(fixtureRoot, 'server-data')
    const desktopDataPath = join(fixtureRoot, 'desktop-data')
    const projectFile = join(serverDataPath, 'worktrees', 'project', 'README.md')
    const clearSession = vi.fn(async () => {})

    await mkdir(dirname(projectFile), { recursive: true })
    await mkdir(join(desktopDataPath, 'Partitions', 'persisted-browser'), { recursive: true })
    await writeFile(join(serverDataPath, 'cradle.db'), 'fixture database')
    await writeFile(projectFile, 'preserved project')
    await writeFile(join(desktopDataPath, 'Partitions', 'persisted-browser', 'Cookies'), 'old session')
    await writeFile(join(desktopDataPath, 'main-window-state.json'), 'old window state')
    await markFactoryResetStorageCleanupPending(desktopDataPath)

    await expect(completeFactoryResetStorageCleanup(desktopDataPath, clearSession)).resolves.toBe(true)

    expect(clearSession).toHaveBeenCalledOnce()
    await expect(readFile(join(desktopDataPath, 'main-window-state.json'))).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(readFile(join(desktopDataPath, 'Partitions', 'persisted-browser', 'Cookies'))).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(readFile(projectFile, 'utf8')).resolves.toBe('preserved project')
    await expect(readFile(join(desktopDataPath, 'bootstrap', 'factory-reset-pending'))).rejects.toMatchObject({ code: 'ENOENT' })
  })
})
