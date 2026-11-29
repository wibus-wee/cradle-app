import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { z } from 'zod'

import { getServerConfig } from '../../infra'
import { getLogger } from '../../logging/logger'

/**
 * The volunteer configuration this Node owns, as a document on disk.
 *
 * Volunteering used to be env-only, which meant changing it took a server
 * restart. It is still server-local — the donor owns the decision and the
 * spend — but now an operator edits it through `PATCH /fabric/relay`, and the
 * environment only supplies the initial value for a Node that has never been
 * configured.
 *
 * There is no shared settings store to persist into: the preferences module
 * owns its own typed `preferences/*.json` documents, and writing there from
 * this module would put one owner's data in another owner's namespace. The
 * Fabric module therefore keeps its one document next to its own data, and
 * `fabric_membership` keeps carrying identity only.
 */
export interface FabricRelayCapsDocument {
  /** Hard ceiling on relayed bytes for one allocation and the donor in total. */
  byteCap: number
  durationSeconds: number
  maxBytesPerSecond: number
  maxAllocations: number
}

/** Persisted donor posture. `volunteer` is the intent; `endpoints` is reachability. */
export interface FabricRelaySettingsDocument {
  volunteer: boolean
  endpoints: string[]
  caps: FabricRelayCapsDocument
}

const SETTINGS_SUBDIR = 'fabric'
const SETTINGS_FILE = 'relay.json'

/**
 * Validation for the persisted document and for whatever an operator patches.
 *
 * Only the trusted writer reaches disk, so these bounds describe the contract
 * rather than defending against a corrupt file: an endpoint the donor cannot be
 * dialed at is a settings mistake, and `maxAllocations` is relayd's own 1..64.
 */
export const relayCapsDocumentSchema = z.object({
  byteCap: z.number().int().positive(),
  durationSeconds: z.number().int().positive(),
  maxBytesPerSecond: z.number().int().positive(),
  maxAllocations: z.number().int().min(1).max(64),
})

export const relayEndpointSchema = z.string().trim().refine(isDialableHostPort, {
  message: 'Relay endpoint must be host:port with a port from 1 to 65535.',
})

export const relaySettingsDocumentSchema = z.object({
  volunteer: z.boolean(),
  endpoints: z.array(relayEndpointSchema),
  caps: relayCapsDocumentSchema,
})

/**
 * A `host:port` peers can dial, where host is a name, an IPv4 address, or a
 * bracketed IPv6 address. A donor that names anything else advertises an
 * endpoint every grantholder fails to resolve.
 */
function isDialableHostPort(value: string): boolean {
  const match = /^(?:\[[0-9a-fA-F:.]+\]|[0-9A-Za-z][0-9A-Za-z.-]*):(\d{1,5})$/u.exec(value)
  if (!match) {
    return false
  }
  const port = Number(match[1])
  return port >= 1 && port <= 65535
}

function settingsPath(): string {
  const config = getServerConfig()
  const baseDir = config.dataDir ?? dirname(config.dbPath)
  return join(baseDir, SETTINGS_SUBDIR, SETTINGS_FILE)
}

/**
 * This Node's initial posture: the `CRADLE_FABRIC_RELAY_*` environment values.
 *
 * It is the default for a Node that has never been patched, not an override, so
 * an operator's saved setting wins over a stale environment once one exists.
 */
export function defaultRelaySettings(): FabricRelaySettingsDocument {
  const { fabricRelay } = getServerConfig()
  return {
    volunteer: fabricRelay.volunteer,
    endpoints: [...fabricRelay.endpoints],
    caps: { ...fabricRelay.caps },
  }
}

/**
 * Read the donor posture, falling back to the environment on a first run or an
 * unreadable document.
 *
 * A document that fails validation is an operator mistake with a visible fix —
 * re-saving through `PATCH /fabric/relay` rewrites it — so it must not stop the
 * server from booting and must not silently become something else. The
 * environment default is what a Node that cannot read its settings behaves
 * like, and the warning names the file.
 */
export function readRelaySettings(): FabricRelaySettingsDocument {
  const path = settingsPath()
  let raw: string
  try {
    raw = readFileSync(path, 'utf8')
  }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      getLogger().child({ module: 'fabric-relay-settings' }).warn('Fabric relay settings could not be read; using environment defaults', {
        path,
        error: error instanceof Error ? error.message : String(error),
      })
    }
    return defaultRelaySettings()
  }
  const parsed = relaySettingsDocumentSchema.safeParse(safeJsonParse(raw))
  if (!parsed.success) {
    getLogger().child({ module: 'fabric-relay-settings' }).warn('Fabric relay settings are invalid; using environment defaults', {
      path,
      issues: parsed.error.issues.map(issue => `${issue.path.join('.')}: ${issue.message}`),
    })
    return defaultRelaySettings()
  }
  return parsed.data
}

/**
 * Replace the saved document.
 *
 * The write is rename-based so a crash never leaves a half-written setting
 * behind: the next boot reads either the previous document or this one.
 */
export function writeRelaySettings(settings: FabricRelaySettingsDocument): FabricRelaySettingsDocument {
  const path = settingsPath()
  const document = relaySettingsDocumentSchema.parse(settings)
  mkdirSync(dirname(path), { recursive: true })
  const temporary = `${path}.${process.pid}.tmp`
  writeFileSync(temporary, `${JSON.stringify(document, null, 2)}\n`, 'utf8')
  renameSync(temporary, path)
  return document
}

/** Forget the saved document, so the environment defaults apply again. */
export function clearRelaySettings(): void {
  rmSync(settingsPath(), { force: true })
}

function safeJsonParse(raw: string): unknown {
  try {
    return JSON.parse(raw)
  }
  catch {
    return undefined
  }
}
