import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import type { FabricAgentProcessHandle } from './agent-process'
import { startFabricAgentProcess } from './agent-process'

const LOCATOR_ENV = 'CRADLE_FABRIC_AGENT_LOCATOR'
const savedLocator = process.env[LOCATOR_ENV]
const handles: FabricAgentProcessHandle[] = []
const temporaryDirectories: string[] = []

afterEach(async () => {
  await Promise.all(handles.splice(0).map(handle => handle.stop()))
  await Promise.all(temporaryDirectories.splice(0).map(path => rmSync(path, { recursive: true, force: true })))
  if (savedLocator === undefined) {
    delete process.env[LOCATOR_ENV]
  }
  else {
    process.env[LOCATOR_ENV] = savedLocator
  }
})

function createStateDir(): string {
  const directory = mkdtempSync(join(tmpdir(), 'cradle-agent-test-'))
  temporaryDirectories.push(directory)
  return directory
}

/**
 * A stand-in agent: serves the contractual `GET /healthz` response and
 * publishes `agent.json` atomically, like the real binary does.
 */
function createFakeAgentScript(options: { version?: number } = {}): string {
  const version = options.version ?? 1
  return `
const http = require('node:http')
const fs = require('node:fs')
const path = require('node:path')
const dir = process.env.CRADLE_FABRIC_AGENT_STATE_DIR
const server = http.createServer((req, res) => {
  if (req.url !== '/healthz') {
    res.writeHead(404)
    res.end('no')
    return
  }
  res.writeHead(200, { 'content-length': '2', 'connection': 'close' })
  res.end('ok')
})
server.listen(0, '127.0.0.1', () => {
  const port = server.address().port
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const locator = path.join(dir, 'agent.json')
  const temporary = locator + '.tmp'
  fs.writeFileSync(temporary, JSON.stringify({ version: ${version}, port, tokenFile: 'ipc-token', pid: process.pid }), { mode: 0o600 })
  fs.renameSync(temporary, locator)
})
`
}

function spawnScript(script: string) {
  return (launch: { env?: NodeJS.ProcessEnv }) =>
    spawn(process.execPath, ['-e', script], {
      env: launch.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
}

describe('startFabricAgentProcess', () => {
  it('starts the agent whose locator sits under the data directory', async () => {
    delete process.env[LOCATOR_ENV]
    const dataDir = createStateDir()
    const handle = await startFabricAgentProcess({
      env: { CRADLE_FABRIC_AGENT_PATH: '/opt/cradle/fabric-agent', CRADLE_DATA_DIR: dataDir },
      spawner: spawnScript(createFakeAgentScript()),
    })
    expect(handle).not.toBeNull()
    handles.push(handle!)

    // The transport derives this same path from CRADLE_DATA_DIR, so no
    // environment publication is involved.
    const locatorPath = join(dataDir, 'fabric-agent', 'agent.json')
    expect(handle!.locatorPath).toBe(locatorPath)

    const locator = JSON.parse(readFileSync(locatorPath, 'utf8')) as { version: number, port: number, pid: number }
    expect(locator.version).toBe(1)
    expect(locator.port).toBeGreaterThan(0)
    if (process.platform !== 'win32') {
      expect(statSync(locatorPath).mode & 0o777).toBe(0o600)
    }

    await handle!.stop()
  })

  it('does nothing when the agent is not configured', async () => {
    delete process.env[LOCATOR_ENV]
    const handle = await startFabricAgentProcess({ env: {} })
    expect(handle).toBeNull()
  })

  it('does not start a second agent when a locator is already published', async () => {
    process.env[LOCATOR_ENV] = '/somewhere/agent.json'
    let spawnCount = 0
    const handle = await startFabricAgentProcess({
      env: {
        CRADLE_FABRIC_AGENT_PATH: '/opt/cradle/fabric-agent',
        CRADLE_FABRIC_AGENT_LOCATOR: '/somewhere/agent.json',
      },
      spawner: (launch) => {
        spawnCount += 1
        return spawnScript(createFakeAgentScript())(launch)
      },
    })
    expect(handle).toBeNull()
    expect(spawnCount).toBe(0)
  })

  it('reports an agent that never publishes a locator as unavailable', async () => {
    delete process.env[LOCATOR_ENV]
    const dataDir = createStateDir()
    const handle = await startFabricAgentProcess({
      env: { CRADLE_FABRIC_AGENT_PATH: '/opt/cradle/fabric-agent', CRADLE_DATA_DIR: dataDir },
      spawner: launch => spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
        env: launch.env,
        stdio: ['ignore', 'pipe', 'pipe'],
      }),
      policy: { healthTimeoutMs: 300, healthPollIntervalMs: 20, maxRestarts: 0, stopGraceMs: 200 },
    })
    expect(handle).toBeNull()
    expect(process.env[LOCATOR_ENV]).toBeUndefined()
  })

  it('rejects a locator written by an unsupported protocol version', async () => {
    delete process.env[LOCATOR_ENV]
    const dataDir = createStateDir()
    const handle = await startFabricAgentProcess({
      env: { CRADLE_FABRIC_AGENT_PATH: '/opt/cradle/fabric-agent', CRADLE_DATA_DIR: dataDir },
      spawner: spawnScript(createFakeAgentScript({ version: 2 })),
      policy: { healthTimeoutMs: 300, healthPollIntervalMs: 20, maxRestarts: 0, stopGraceMs: 200 },
    })
    expect(handle).toBeNull()
    expect(process.env[LOCATOR_ENV]).toBeUndefined()
  })
})
