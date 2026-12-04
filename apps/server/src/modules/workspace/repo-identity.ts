import { resolve } from 'node:path'

import simpleGit from 'simple-git'

import type { WorkspaceGitIdentity } from './workspace-locator'

const RE_SCP_LIKE = /^(?:[^@/]+@)?([^:/]+):(.+)$/
const RE_PROTOCOL_PREFIX = /^(?:https?|ssh|git|git\+ssh):\/\//i
const RE_LOCAL_PATH = /^(?:\/|\.{1,2}(?:\/|$)|[a-z]:[\\/]|\\\\)/i
function normalizeHostPath(
  host: string,
  pathname: string,
  preserveScpPathKind = false,
  pathCaseInsensitiveHost = host,
): string | null {
  const absoluteScpPath = preserveScpPathKind && pathname.startsWith('/')
  const path = pathname.replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '')
  const normalizedHost = host.toLowerCase()
  const normalizedPath = pathCaseInsensitiveHost.toLowerCase() === 'github.com' ? path.toLowerCase() : path
  return normalizedHost && normalizedPath
    ? `${normalizedHost}${absoluteScpPath ? '//' : '/'}${normalizedPath}`
    : null
}

/**
 * Canonical cross-machine identity for a git repository.
 *
 * Collapses remote syntax variants (`git@github.com:wibus/cradle-app.git`,
 * `https://GitHub.com/wibus/cradle-app`, `ssh://git@github.com/wibus/cradle-app`)
 * into one comparable key so the same repository can be recognized across
 * workspaces and machines. Returns `null` when no usable host/repo path remains.
 */
export function normalizeRepoKey(originUrl: string | null | undefined): string | null {
  if (!originUrl) {
    return null
  }
  const trimmed = originUrl.trim()
  if (!trimmed) {
    return null
  }
  if (/^file:/i.test(trimmed) || RE_LOCAL_PATH.test(trimmed)) {
    return null
  }
  if (RE_PROTOCOL_PREFIX.test(trimmed)) {
    try {
      const parsed = new URL(trimmed)
      return normalizeHostPath(parsed.host, parsed.pathname, false, parsed.hostname)
    }
    catch {
      return null
    }
  }

  const scpLike = trimmed.match(RE_SCP_LIKE)
  if (scpLike) {
    return normalizeHostPath(scpLike[1]!, scpLike[2]!, true)
  }

  return null
}

/**
 * Best-effort git identity probe for a local directory.
 *
 * Never throws: directories that are not git repositories (or where git is
 * unavailable) yield an empty identity so workspace creation keeps working.
 */
export async function probeLocalGitIdentity(path: string): Promise<WorkspaceGitIdentity> {
  const absolutePath = resolve(path)
  try {
    const git = simpleGit({ baseDir: absolutePath })
    const [repoRoot, originUrl, branch, headSha] = await Promise.all([
      git.revparse('--show-toplevel').catch(() => null),
      git.remote(['get-url', 'origin']).catch(() => null),
      git.revparse(['--abbrev-ref', 'HEAD']).catch(() => null),
      git.revparse('HEAD').catch(() => null),
    ])
    return sanitizeWorkspaceGitIdentity({
      ...(repoRoot ? { repoRoot } : {}),
      ...(originUrl?.trim() ? { originUrl: originUrl.trim() } : {}),
      ...(branch && branch !== 'HEAD' ? { branch } : {}),
      ...(headSha ? { headSha } : {}),
    })
  }
  catch {
    return {}
  }
}

export function sanitizeWorkspaceGitIdentity(
  identity: WorkspaceGitIdentity,
): WorkspaceGitIdentity {
  if (!identity.originUrl) {
    return identity
  }

  try {
    const parsed = new URL(identity.originUrl)
    parsed.username = ''
    parsed.password = ''
    parsed.search = ''
    parsed.hash = ''
    return { ...identity, originUrl: parsed.toString() }
  }
  catch {
    const scpLike = identity.originUrl.match(RE_SCP_LIKE)
    return scpLike
      ? { ...identity, originUrl: `${scpLike[1]}:${scpLike[2]}` }
      : identity
  }
}

export function mergeWorkspaceGitIdentity(
  current: WorkspaceGitIdentity,
  probed: WorkspaceGitIdentity,
): WorkspaceGitIdentity {
  return {
    originUrl: current.originUrl ?? probed.originUrl ?? null,
    repoRoot: current.repoRoot ?? probed.repoRoot ?? null,
    headSha: current.headSha ?? probed.headSha ?? null,
    branch: current.branch ?? probed.branch ?? null,
  }
}

export function hasWorkspaceGitIdentity(identity: WorkspaceGitIdentity): boolean {
  return Boolean(identity.originUrl || identity.repoRoot || identity.headSha || identity.branch)
}

export function workspaceGitIdentityEquals(
  left: WorkspaceGitIdentity,
  right: WorkspaceGitIdentity,
): boolean {
  return (left.originUrl ?? null) === (right.originUrl ?? null)
    && (left.repoRoot ?? null) === (right.repoRoot ?? null)
    && (left.headSha ?? null) === (right.headSha ?? null)
    && (left.branch ?? null) === (right.branch ?? null)
}
