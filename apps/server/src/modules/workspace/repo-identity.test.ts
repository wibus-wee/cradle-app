import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterAll, describe, expect, it } from 'vitest'

import { normalizeRepoKey, probeLocalGitIdentity, sanitizeWorkspaceGitIdentity } from './repo-identity'

describe('normalizeRepoKey', () => {
  it('collapses remote syntax variants of the same repository', () => {
    const expected = 'github.com/wibus/cradle-app'
    expect(normalizeRepoKey('git@github.com:wibus/cradle-app.git')).toBe(expected)
    expect(normalizeRepoKey('https://github.com/wibus/cradle-app.git')).toBe(expected)
    expect(normalizeRepoKey('https://GitHub.com/wibus/cradle-app')).toBe(expected)
    expect(normalizeRepoKey('ssh://git@github.com/wibus/cradle-app.git')).toBe(expected)
    expect(normalizeRepoKey('git@github.com:wibus/cradle-app/')).toBe(expected)
    expect(normalizeRepoKey('git@github.com:Wibus/Cradle-App.git')).toBe(expected)
    expect(normalizeRepoKey('ssh://git@github.com:22/Team/App.git')).toBe('github.com:22/team/app')
    expect(normalizeRepoKey('ssh://git@github.com:22/team/app.git'))
      .toBe('github.com:22/team/app')
    expect(normalizeRepoKey('ssh://git@github.com:22/team/app.git'))
      .not
      .toBe(normalizeRepoKey('ssh://git@github.com:2222/team/app.git'))
  })

  it('preserves repository path case for non-GitHub hosts', () => {
    expect(normalizeRepoKey('https://Git.Example.com/Team/App.git'))
      .toBe('git.example.com/Team/App')
    expect(normalizeRepoKey('https://git.example.com/team/app.git'))
      .toBe('git.example.com/team/app')
    expect(normalizeRepoKey('https://git.example.com/Team/App.git'))
      .not
      .toBe(normalizeRepoKey('https://git.example.com/team/app.git'))
    expect(normalizeRepoKey('ssh://git@git.example.com/Team/App.git'))
      .not
      .toBe(normalizeRepoKey('ssh://git@git.example.com/team/app.git'))
    expect(normalizeRepoKey('SSH://git@Git.Example.com/Team/App.git'))
      .toBe('git.example.com/Team/App')
  })

  it('keeps distinct repositories distinct', () => {
    expect(normalizeRepoKey('https://github.com/wibus/other.git'))
      .not
.toBe('github.com/wibus/cradle-app')
  })

  it('normalizes sanitized single-label SCP aliases', () => {
    const sanitized = sanitizeWorkspaceGitIdentity({ originUrl: 'git@code:team/app.git' }).originUrl

    expect(sanitized).toBe('code:team/app.git')
    expect(normalizeRepoKey(sanitized)).toBe('code/team/app')
    expect(normalizeRepoKey('git@code:repo.git')).toBe('code/repo')
  })

  it('keeps absolute and home-relative SCP paths distinct', () => {
    expect(normalizeRepoKey('git@code.example.com:/team/app.git'))
      .toBe('code.example.com//team/app')
    expect(normalizeRepoKey('git@code.example.com:team/app.git'))
      .toBe('code.example.com/team/app')
    expect(normalizeRepoKey('git@github.com:wibus/cradle-app.git'))
      .toBe(normalizeRepoKey('https://github.com/wibus/cradle-app.git'))
  })

  it('returns null for blank or missing urls', () => {
    expect(normalizeRepoKey(null)).toBeNull()
    expect(normalizeRepoKey(undefined)).toBeNull()
    expect(normalizeRepoKey('')).toBeNull()
    expect(normalizeRepoKey('   ')).toBeNull()
  })

  it('does not use local paths or file URLs as repository identities', () => {
    expect(normalizeRepoKey('file:///Users/dev/cradle-app')).toBeNull()
    expect(normalizeRepoKey('/Users/dev/cradle-app')).toBeNull()
    expect(normalizeRepoKey('C:\\Users\\dev\\cradle-app')).toBeNull()
    expect(normalizeRepoKey('relative/path/cradle-app')).toBeNull()
  })
})

describe('probeLocalGitIdentity', () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'cradle-repo-identity-'))
  const repoPath = join(tempRoot, 'repo')

  afterAll(() => {
    rmSync(tempRoot, { recursive: true, force: true })
  })

  it('collects origin, root, branch, and head from a real repository', async () => {
    const { execSync } = await import('node:child_process') as typeof import('node:child_process')
    const { mkdirSync } = await import('node:fs')
    mkdirSync(repoPath)
    execSync('git init -b main', { cwd: repoPath })
    execSync('git config user.email t@t && git config user.name t && git config commit.gpgsign false', { cwd: repoPath })
    execSync('git remote add origin https://github.com/wibus/cradle-app.git', { cwd: repoPath })
    writeFileSync(join(repoPath, 'file.txt'), 'x')
    execSync('git add . && git commit -m init', { cwd: repoPath })

    const identity = await probeLocalGitIdentity(repoPath)
    expect(identity.originUrl).toBe('https://github.com/wibus/cradle-app.git')
    expect(identity.branch).toBe('main')
    expect(identity.headSha).toMatch(/^[0-9a-f]{40}$/)
    expect(identity.repoRoot?.endsWith('repo')).toBe(true)
  })

  it('returns an empty identity for a non-git directory', async () => {
    const plainDir = join(tempRoot, 'plain')
    const { mkdirSync } = await import('node:fs')
    mkdirSync(plainDir)
    expect(await probeLocalGitIdentity(plainDir)).toEqual({})
  })
})
