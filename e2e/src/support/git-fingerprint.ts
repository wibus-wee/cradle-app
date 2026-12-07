import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

const SKIP_DIRS = new Set(['.git', 'node_modules', 'dist'])

function* walkDirectoryFiles(root: string, absolute: string): Generator<string> {
  for (const entry of readdirSync(absolute, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) {
      continue
    }
    const entryPath = join(absolute, entry.name)
    if (entry.isDirectory()) {
      yield* walkDirectoryFiles(root, entryPath)
    }
    else if (entry.isFile()) {
      yield entryPath
    }
  }
}

function captureGit(root: string, args: string[]): string {
  const result = spawnSync('git', args, {
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  if (result.error) {
    throw result.error
  }
  if (result.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`.trim())
  }
  return result.stdout.trim()
}

/**
 * Hash the content of every file under the given workspace roots that the
 * build can read. git supplies the file list so ignored artifacts never cost
 * hashing time, while untracked-but-not-ignored sources still invalidate the
 * fingerprint. Extra single files can be folded in through `extraFiles`.
 */
export function computeWorkspaceFingerprint(input: {
  root: string
  includeRoots: string[]
  extraFiles?: string[]
  salt?: string
}): string {
  const files = new Set<string>()
  for (const includeRoot of input.includeRoots) {
    if (!existsSync(join(input.root, includeRoot))) {
      continue
    }
    const tracked = captureGit(input.root, ['ls-files', '-z', '--', includeRoot])
    const untracked = captureGit(input.root, ['ls-files', '-z', '--others', '--exclude-standard', '--', includeRoot])
    for (const entry of `${tracked}\0${untracked}`.split('\0')) {
      if (entry) {
        files.add(entry)
      }
    }
  }
  for (const extra of input.extraFiles ?? []) {
    files.add(extra)
  }

  const hash = createHash('sha256')
  hash.update(`salt:${input.salt ?? ''}\n`)
  hash.update(`arch:${process.arch}\n`)
  for (const file of [...files].sort()) {
    const absolute = join(input.root, file)
    let stat
    try {
      stat = statSync(absolute)
    }
    catch {
      continue
    }
    if (!stat.isFile()) {
      continue
    }
    hash.update(file)
    hash.update('\0')
    hash.update(readFileSync(absolute))
    hash.update('\0')
  }

  // git submodule entries are gitlinks: ls-files yields the submodule path
  // but hashing the directory itself is impossible, so the pinned commit and
  // every checked-out file (dirty edits included) are folded in explicitly.
  const submodules = captureGit(input.root, ['ls-files', '-z', '-s', ...input.includeRoots])
    .split('\0')
    .filter(line => line.startsWith('160000 '))
    .map(line => line.split('\t')[1])
  for (const submodule of submodules) {
    if (!submodule) {
      continue
    }
    const submoduleRoot = join(input.root, submodule)
    if (!existsSync(submoduleRoot)) {
      continue
    }
    hash.update(`submodule:${submodule}\0`)
    for (const file of [...walkDirectoryFiles(input.root, submoduleRoot)].sort()) {
      hash.update(file.slice(input.root.length + 1))
      hash.update('\0')
      hash.update(readFileSync(file))
      hash.update('\0')
    }
  }
  return hash.digest('hex').slice(0, 24)
}
