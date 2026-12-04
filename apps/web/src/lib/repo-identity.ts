const RE_SCP_LIKE = /^(?:[^@/]+@)?([^:/]+):(.+)$/
const RE_PROTOCOL_PREFIX = /^(?:https?|ssh|git|git\+ssh):\/\//i
const RE_SSH_PROTOCOL_PREFIX = /^(?:ssh|git\+ssh):\/\//i
const RE_SINGLE_LABEL_HOST = /^[\w-]+$/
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

function isUnresolvedSshAlias(originUrl: string | null | undefined): boolean {
  const trimmed = originUrl?.trim()
  if (!trimmed) {
    return false
  }

  let host: string | null = null
  if (RE_SSH_PROTOCOL_PREFIX.test(trimmed)) {
    try {
      host = new URL(trimmed).hostname
    }
    catch {
      return false
    }
  }
  else if (!RE_PROTOCOL_PREFIX.test(trimmed)) {
    host = trimmed.match(RE_SCP_LIKE)?.[1] ?? null
  }

  return Boolean(host && !host.includes('.') && RE_SINGLE_LABEL_HOST.test(host))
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
 * Stable grouping key for a git-backed workspace replica. Unresolved SSH
 * aliases are scoped to their owning Node; local paths are never identities.
 */
export function workspaceRepoKey(input: {
  originUrl?: string | null
  nodeId: string
}): string | null {
  const origin = normalizeRepoKey(input.originUrl)
  if (!origin) {
    return null
  }
  if (isUnresolvedSshAlias(input.originUrl)) {
    return input.nodeId ? `node-origin:${encodeURIComponent(input.nodeId)}:${origin}` : null
  }
  return `origin:${origin}`
}

function originKeyFromWorkspaceKey(key: string): string | null {
  if (key.startsWith('origin:')) {
    return key.slice('origin:'.length)
  }
  if (key.startsWith('node-origin:')) {
    const scopedKey = key.slice('node-origin:'.length)
    const separator = scopedKey.indexOf(':')
    return separator < 0 ? null : scopedKey.slice(separator + 1)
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
  if (!key) {
    return null
  }
  const origin = originKeyFromWorkspaceKey(key)
  if (!origin) {
    return null
  }
  const segments = origin.split('/').filter(Boolean)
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
  const origin = originKeyFromWorkspaceKey(key)
  const segment = origin ?? key.split(':').pop() ?? key
  return segment.split('/').pop() ?? segment
}
