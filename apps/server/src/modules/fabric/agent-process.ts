import type { ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { createConnection } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { z } from 'zod'

import { spawnManagedProcess } from '../../infra/managed-process'
import type { ProcessSupervisor, ProcessSupervisorLaunch, ProcessSupervisorPolicy } from '../../infra/process-supervisor'
import { createProcessSupervisor } from '../../infra/process-supervisor'
import { getLogger } from '../../logging/logger'

/**
 * Spawns the per-machine fabric-agent for a headless Cradle Server.
 *
 * The agent is an optimization: every Cradle Server also speaks relayd
 * WebSockets directly. This module therefore never throws and never blocks
 * server bootstrap — it either publishes `CRADLE_FABRIC_AGENT_LOCATOR` to the
 * process environment or reports why it did not, and the Fabric transport
 * degrades on its own.
 *
 * Discovery follows `apps/relayd/protocol/README.md` § "Fabric agent IPC": the
 * agent writes `<stateDir>/agent.json` (mode 0600) and the Cradle Server
 * re-reads that locator for every connection attempt. Only the process that
 * owns the agent launches it; a server that already received a locator from a
 * desktop supervisor must not spawn a second agent.
 */

const AGENT_PATH_ENV = 'CRADLE_FABRIC_AGENT_PATH'
const AGENT_STATE_DIR_ENV = 'CRADLE_FABRIC_AGENT_STATE_DIR'
const AGENT_LOCATOR_ENV = 'CRADLE_FABRIC_AGENT_LOCATOR'
const DATA_DIR_ENV = 'CRADLE_DATA_DIR'

const AGENT_LOCATOR_FILE = 'agent.json'
const AGENT_STATE_SUBDIR = 'fabric-agent'
const AGENT_LOCATOR_VERSION = 1
const AGENT_HEALTH_PATH = '/healthz'
const AGENT_HEALTH_TIMEOUT_MS = 1_000

const AGENT_STOP_GRACE_MS = 3_000
const AGENT_HEALTH_WINDOW_MS = 15_000

/**
 * The locator the agent publishes. `pid` lets a supervisor reject a locator
 * left behind by a process that died badly, `port` is the shared IPC and
 * health endpoint, and `tokenFile` names the mode-0600 IPC token beside it.
 */
const FabricAgentLocatorSchema = z.object({
  version: z.number().int(),
  port: z.number().int().min(1).max(65_535),
  tokenFile: z.string().min(1),
  pid: z.number().int().positive(),
})

export type FabricAgentSpawner = (launch: ProcessSupervisorLaunch) => ChildProcess

export interface FabricAgentProcessOptions {
  /** Environment to read configuration from; defaults to `process.env`. */
  env?: NodeJS.ProcessEnv
  /** Test seam; production uses the managed-process spawner. */
  spawner?: FabricAgentSpawner
  /** Overrides for the agent's restart and readiness budgets. */
  policy?: Partial<ProcessSupervisorPolicy>
}

export interface FabricAgentProcessHandle {
  /** Absolute path of the locator the Cradle Server should read. */
  locatorPath: string
  supervisor: ProcessSupervisor
  /** Stop the agent and unpublish its locator. Safe to call more than once. */
  stop: () => Promise<void>
}

/**
 * Start the fabric-agent when this process is responsible for it.
 *
 * Returns `null` — without throwing — when the agent is not configured
 * (`CRADLE_FABRIC_AGENT_PATH` unset), when a locator is already published, or
 * when the agent never became reachable. On success the locator is
 * readable at `<dataDir>/fabric-agent/agent.json`, which is exactly the path
 * the in-process Fabric transport derives on its own.
 */
export async function startFabricAgentProcess(
  options: FabricAgentProcessOptions = {},
): Promise<FabricAgentProcessHandle | null> {
  const env = options.env ?? process.env
  const logger = getLogger()
  const agentPath = env[AGENT_PATH_ENV]?.trim()

  if (!agentPath) {
    return null
  }
  if (env[AGENT_LOCATOR_ENV]?.trim()) {
    return null
  }

  const stateDir = resolveAgentStateDir(env)
  mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  const locatorPath = join(stateDir, AGENT_LOCATOR_FILE)
  // A locator the agent did not remove means a previous process died badly;
  // clearing it keeps a recycled pid from being mistaken for readiness.
  rmSync(locatorPath, { force: true })

  const spawner: FabricAgentSpawner = options.spawner
    ?? (launch => spawnManagedProcess({
      kind: 'spawn',
      command: launch.command,
      args: [...launch.args],
      cwd: launch.cwd,
      env: launch.env,
      shutdownGraceMs: AGENT_STOP_GRACE_MS,
    }))

  const supervisor = createProcessSupervisor({
    name: 'fabric-agent',
    launch: () => ({
      command: agentPath,
      args: [],
      env: {
        ...env,
        [AGENT_STATE_DIR_ENV]: stateDir,
      },
    }),
    spawn: (launch) => {
      const child = spawner(launch)
      child.stderr?.on('data', chunk => logger.warn(`fabric-agent: ${String(chunk).trimEnd()}`))
      return child
    },
    // Readiness is the canonical pair: a valid, live locator plus a healthy
    // loopback endpoint. Both are re-checked on every restart attempt.
    probe: async () => {
      const locator = readFabricAgentLocator(locatorPath)
      await probeFabricAgentHealth(locator.port)
    },
    policy: {
      healthTimeoutMs: AGENT_HEALTH_WINDOW_MS,
      stopGraceMs: AGENT_STOP_GRACE_MS,
      ...options.policy,
    },
    onEvent: (event) => {
      if (event.type === 'restarting') {
        logger.warn(`fabric-agent restarting (attempt ${event.attempt} in ${event.delayMs}ms): ${event.reason}`)
      }
      if (event.type === 'failed') {
        logger.error('fabric-agent supervision gave up; Fabric transport stays on relayd WebSockets', {
          reason: event.reason,
          attempts: event.attempts,
        })
      }
    },
  })

  await supervisor.start()

  if (supervisor.state !== 'healthy') {
    const state = supervisor.state
    const reason = supervisor.lastError
    await supervisor.stop()
    logger.warn('fabric-agent is unavailable; continuing without it', { state, reason })
    return null
  }

  logger.info(`fabric-agent ready; locator published at ${locatorPath}`)

  let stopping: Promise<void> | null = null
  return {
    locatorPath,
    supervisor,
    stop: async () => {
      stopping ??= supervisor.stop()
      await stopping
    },
  }
}

/**
 * The agent's state directory. It mirrors `<dataDir>/fabric-agent` so the
 * Fabric transport derives the same locator path without any injected
 * environment.
 */
function resolveAgentStateDir(env: NodeJS.ProcessEnv): string {
  const dataDir = env[DATA_DIR_ENV]?.trim()
  return resolve(dataDir || join(tmpdir(), 'cradle-data'), AGENT_STATE_SUBDIR)
}

/**
 * Read and validate the agent locator. Throws when the file is missing,
 * malformed, written by another protocol version, or when the pid it names is
 * no longer alive — a locator whose process died badly is not readiness.
 */
function readFabricAgentLocator(path: string): z.infer<typeof FabricAgentLocatorSchema> {
  if (!existsSync(path)) {
    throw new Error(`fabric-agent locator is missing at ${path}`)
  }
  const locator = FabricAgentLocatorSchema.parse(JSON.parse(readFileSync(path, 'utf8')))
  if (locator.version !== AGENT_LOCATOR_VERSION) {
    throw new Error(`fabric-agent locator version ${locator.version} is not supported`)
  }
  if (!isProcessAlive(locator.pid)) {
    throw new Error(`fabric-agent locator names pid ${locator.pid}, which is not running`)
  }
  return locator
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  }
  catch (error) {
    // EPERM means the process exists but belongs to someone else.
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/**
 * Probe the agent's health endpoint over a fresh loopback connection, exactly
 * as the contract specifies: `GET /healthz` answering `200` with body `ok`.
 * Resolves only on that response; every other outcome rejects so the
 * supervisor keeps polling until its health budget expires.
 */
function probeFabricAgentHealth(port: number): Promise<void> {
  return new Promise<void>((resolveProbe, rejectProbe) => {
    const socket = createConnection({ host: '127.0.0.1', port })
    let response = ''
    let settled = false
    const finish = (error: Error | null): void => {
      if (settled) {
        return
      }
      settled = true
      socket.destroy()
      if (error) {
        rejectProbe(error)
      }
      else {
        resolveProbe()
      }
    }

    socket.setTimeout(AGENT_HEALTH_TIMEOUT_MS, () => {
      finish(new Error(`fabric-agent /healthz did not answer within ${AGENT_HEALTH_TIMEOUT_MS}ms`))
    })
    socket.once('error', error => finish(error))
    socket.once('connect', () => {
      socket.write(`GET ${AGENT_HEALTH_PATH} HTTP/1.1\r\nhost: 127.0.0.1\r\nconnection: close\r\n\r\n`)
    })
    socket.on('data', (chunk: Buffer | string) => {
      response += String(chunk)
    })
    socket.once('end', () => {
      const headerEnd = response.indexOf('\r\n\r\n')
      const statusOk = /^HTTP\/1\.[01] 200\b/.test(response)
      const bodyOk = headerEnd >= 0 && response.slice(headerEnd + 4).trim() === 'ok'
      finish(statusOk && bodyOk
        ? null
        : new Error(`fabric-agent /healthz answered ${JSON.stringify(response.slice(0, 80))}`))
    })
  })
}
