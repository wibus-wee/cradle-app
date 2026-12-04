const RE_SCP_LIKE = /^(?:[^@/]+@)?([^:/]+):(.+)$/
const RE_PROTOCOL_PREFIX = /^(?:https?|ssh|git|git\+ssh):\/\//
const RE_LOCAL_PATH = /^(?:\/|\.{1,2}(?:\/|$)|[a-z]:[\\/]|\\\\)/i
function normalizeHostPath(host: string, pathname: string, preserveScpPathKind = false): string | null {
  const absoluteScpPath = preserveScpPathKind && pathname.startsWith('/')
  const path = pathname.replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '')
  return host && path ? `${host}${absoluteScpPath ? '//' : '/'}${path}`.toLowerCase() : null
}

/**
 * Canonical cross-machine identity for a git repository.
 *
 * Collapses remote syntax variants (`git@github.com:wibus/cradle-app.git`,
 * `https://GitHub.com/wibus/cradle-app`, `ssh://git@github.com/wibus/cradle-app`)
 * into one comparable key so the same repository can be recognized across
 * workspaces and machines. Must stay in sync with the server-side
 * `normalizeRepoKey` (apps/server/src/modules/workspace/repo-identity.ts).
 * Returns `null` when no usable host/repo path remains.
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
      return normalizeHostPath(parsed.host, parsed.pathname)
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

export function repoOriginDisplayLabel(originUrl: string | null | undefined): string | null {
  const trimmed = originUrl?.trim()
  if (!trimmed) {
    return null
  }
  if (/^file:/i.test(trimmed) || RE_LOCAL_PATH.test(trimmed)) {
    return null
  }

  const scpLike = trimmed.match(RE_SCP_LIKE)
  if (scpLike && !RE_PROTOCOL_PREFIX.test(trimmed)) {
    return normalizeHostPath(scpLike[1]!, scpLike[2]!, true)
  }

  try {
    const parsed = new URL(trimmed)
    return normalizeHostPath(parsed.host, parsed.pathname)
  }
  catch {
    return null
  }
}

/**
 * Stable grouping key for a git-backed workspace replica. Workspaces sharing a
 * key are replicas of the same repository across machines. A local root path
 * is not a cross-machine repository identity (`null`).
 */
export function workspaceRepoKey(input: {
  originUrl?: string | null
}): string | null {
  const origin = normalizeRepoKey(input.originUrl)
  if (origin) {
    return `origin:${origin}`
  }
  return null
}

/** Structured parts of an `origin:` repo key (`host/owner/repo[/subgroup...]`). */
export interface RepoKeyParts {
  host: string
  owner: string
  repo: string
}

/**
 * Split a repo key from `workspaceRepoKey` into host/owner/repo parts.
 * Only remote-origin keys carry a host/owner structure.
 */
export function parseRepoKey(key: string | null | undefined): RepoKeyParts | null {
  if (!key || !key.startsWith('origin:')) {
    return null
  }
  const segments = key.slice('origin:'.length).split('/').filter(Boolean)
  const [host, owner, ...repoSegments] = segments
  if (!host || !owner || repoSegments.length === 0) {
    return null
  }
  return { host, owner, repo: repoSegments.join('/') }
}

/**
 * Avatar image URL for the repository owner, when the host exposes one
 * (GitHub only). Other hosts fall back to the owner's initial.
 */
export function repoOwnerAvatarUrl(parts: RepoKeyParts): string | null {
  return parts.host === 'github.com'
    ? `https://github.com/${parts.owner}.png?size=32`
    : null
}

/** Short human label for a repo key: the last path segment of the repository. */
export function repoDisplayNameFromKey(key: string): string {
  const segment = key.split(':').pop() ?? key
  return segment.split('/').pop() ?? segment
}
