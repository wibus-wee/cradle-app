import type { ChildProcess } from 'node:child_process'
import { spawn } from 'node:child_process'
import { appendFileSync, chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { join, resolve } from 'node:path'

import { resolveManagedCodexAppServerPath } from '../support/codex-runtime'
import { computeWorkspaceFingerprint } from '../support/git-fingerprint'

const ROOT = resolve(import.meta.dirname, '..', '..', '..')

export interface FabricNodeProcess {
  name: 'Desktop' | 'MacBook'
  process: ChildProcess
  dataDir: string
  homeDir: string
  serverUrl: string
  logPath: string
}

export interface FabricTopology {
  rootDir: string
  relayUrl: string
  relayDatabasePath: string
  relayLogPath: string
  relayProcess: ChildProcess
  webUrl: string
  webLogPath: string
  webProcess: ChildProcess
  desktop: FabricNodeProcess
  macbook: FabricNodeProcess
  restartRelay: () => Promise<void>
  restartNode: (name: FabricNodeProcess['name']) => Promise<void>
  stop: () => Promise<void>
}

async function reservePort(): Promise<number> {
  return await new Promise((resolvePort, reject) => {
    const server = createServer()
    server.unref()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      if (!address || typeof address === 'string') {
        server.close(() => reject(new Error('Unable to reserve an E2E port.')))
        return
      }
      server.close(error => error ? reject(error) : resolvePort(address.port))
    })
  })
}

async function waitForReady(url: string, label: string, timeoutMs = 45_000): Promise<void> {
  const startedAt = Date.now()
  while (Date.now() - startedAt < timeoutMs) {
    try {
      const response = await fetch(url)
      if (response.ok) {
        return
      }
    }
    catch {
      // The child process is still starting.
    }
    await new Promise(resolveWait => setTimeout(resolveWait, 200))
  }
  throw new Error(`${label} was not ready at ${url} within ${timeoutMs}ms.`)
}

function captureLogs(child: ChildProcess, logPath: string): void {
  child.stdout?.on('data', chunk => appendFileSync(logPath, chunk))
  child.stderr?.on('data', chunk => appendFileSync(logPath, chunk))
}

function processGroupIsSignalable(pid: number): boolean {
  try {
    process.kill(-pid, 0)
    return true
  }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    // EPERM means this runner cannot manage any remaining member. A long-lived
    // macOS job can observe that after the original process group ID is reused.
    if (code === 'ESRCH' || code === 'EPERM') {
      return false
    }
    throw error
  }
}

function signalProcessGroup(pid: number, signal: NodeJS.Signals): boolean {
  try {
    process.kill(-pid, signal)
    return true
  }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    // Treat a concurrently disappeared or no-longer-owned group as unsignaled.
    if (code === 'ESRCH' || code === 'EPERM') {
      return false
    }
    throw error
  }
}

async function waitForProcessGroupExit(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (processGroupIsSignalable(pid)) {
    if (Date.now() >= deadline) {
      return false
    }
    await new Promise(resolveWait => setTimeout(resolveWait, 50))
  }
  return true
}

async function stopProcess(child: ChildProcess | null, timeoutMs = 5_000): Promise<void> {
  const pid = child?.pid
  if (!pid || !processGroupIsSignalable(pid)) {
    return
  }

  if (!signalProcessGroup(pid, 'SIGTERM')) {
    return
  }
  if (await waitForProcessGroupExit(pid, timeoutMs)) {
    return
  }

  if (!signalProcessGroup(pid, 'SIGKILL')) {
    return
  }
  if (!await waitForProcessGroupExit(pid, timeoutMs)) {
    throw new Error(`Process group ${pid} did not exit after SIGKILL.`)
  }
}

function removeTopologyData(rootDir: string): void {
  rmSync(rootDir, {
    recursive: true,
    force: true,
    maxRetries: 5,
    retryDelay: 100,
  })
}

async function buildRelayBinary(rootDir: string): Promise<string> {
  const binaryPath = join(rootDir, 'relayd')
  await new Promise<void>((resolveBuild, reject) => {
    const child = spawn('go', ['build', '-o', binaryPath, './cmd/relayd'], {
      cwd: join(ROOT, 'apps', 'relayd'),
      stdio: ['ignore', 'ignore', 'pipe'],
    })
    let stderr = ''
    child.stderr?.on('data', chunk => stderr += chunk.toString())
    child.once('error', reject)
    child.once('exit', code => code === 0
      ? resolveBuild()
      : reject(new Error(`Failed to build relayd (${code ?? 'signal'}):\n${stderr}`)))
  })
  chmodSync(binaryPath, 0o755)
  return binaryPath
}

async function runLoggedProcess(input: {
  command: string
  args: string[]
  cwd: string
  env: NodeJS.ProcessEnv
  logPath: string
  label: string
}): Promise<void> {
  await new Promise<void>((resolveProcess, reject) => {
    const child = spawn(input.command, input.args, {
      cwd: input.cwd,
      env: input.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    captureLogs(child, input.logPath)
    child.once('error', reject)
    child.once('exit', (code, signal) => code === 0
      ? resolveProcess()
      : reject(new Error(`${input.label} failed (${signal ?? `exit ${code}`}), see ${input.logPath}.`)))
  })
}

async function startNode(input: {
  rootDir: string
  relayUrl: string
  name: FabricNodeProcess['name']
  port?: number
}): Promise<FabricNodeProcess> {
  const slug = input.name.toLowerCase()
  const dataDir = join(input.rootDir, slug)
  const homeDir = join(dataDir, 'home')
  const logPath = join(input.rootDir, `${slug}-server.log`)
  mkdirSync(homeDir, { recursive: true })
  chmodSync(dataDir, 0o777)
  chmodSync(homeDir, 0o777)
  const port = input.port ?? await reservePort()
  const serverUrl = `http://127.0.0.1:${port}`
  const nodeBinary = process.env.CRADLE_E2E_NODE ?? process.execPath
  const codexAppServerPath = resolveManagedCodexAppServerPath(ROOT)
  // Native provider runtimes honor proxy variables. Keep the topology's
  // loopback relay, Servers, and model simulators out of an inherited proxy.
  const noProxy = [
    process.env.NO_PROXY,
    process.env.no_proxy,
    '127.0.0.1,localhost,::1',
  ].filter(Boolean).join(',')
  const child = spawn(nodeBinary, ['--import', 'tsx', 'src/index.ts'], {
    cwd: join(ROOT, 'apps', 'server'),
    env: {
      ...process.env,
      HOME: homeDir,
      CRADLE_DATA_DIR: dataDir,
      CRADLE_AD_HOC_WORKSPACE_ROOT: join(dataDir, 'ad-hoc-workspaces'),
      CRADLE_PORT: String(port),
      CRADLE_HOST: '127.0.0.1',
      CRADLE_ALLOW_PRIVATE_PROVIDER_HOSTS: '127.0.0.1,localhost,::1',
      CRADLE_CREDENTIAL_SECRET: `fabric-e2e-${slug}-secret`,
      CRADLE_RELAYD_PUBLIC_URL: input.relayUrl,
      CRADLE_RELAYD_ACCESS_MODE: 'network',
      CRADLE_FABRIC_NODE_NAME: input.name,
      ...(codexAppServerPath ? { CRADLE_CODEX_APP_SERVER_PATH: codexAppServerPath } : {}),
      NO_PROXY: noProxy,
      no_proxy: noProxy,
      CRADLE_E2E: '1',
      NODE_ENV: 'production',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
  })
  captureLogs(child, logPath)
  await waitForReady(`${serverUrl}/health`, `${input.name} Cradle Server`)
  return { name: input.name, process: child, dataDir, homeDir, serverUrl, logPath }
}

export async function startFabricTopology(): Promise<FabricTopology> {
  const cacheRoot = join(ROOT, 'node_modules', '.cache')
  mkdirSync(cacheRoot, { recursive: true })
  const rootDir = mkdtempSync(join(cacheRoot, 'cradle-fabric-e2e-'))
  const relayPort = await reservePort()
  const relayUrl = `http://127.0.0.1:${relayPort}`
  const relayDatabasePath = join(rootDir, 'relayd.sqlite3')
  const relayLogPath = join(rootDir, 'relayd.log')
  const webLogPath = join(rootDir, 'web.log')
  let relayProcess: ChildProcess | null = null
  let webProcess: ChildProcess | null = null
  let desktop: FabricNodeProcess | null = null
  let macbook: FabricNodeProcess | null = null

  try {
    const spawnRelay = (relayBinary: string): ChildProcess => {
      const child = spawn(relayBinary, [
        '--listen',
`127.0.0.1:${relayPort}`,
        '--public-url',
relayUrl,
        '--fabric-db',
relayDatabasePath,
      ], {
        cwd: join(ROOT, 'apps', 'relayd'),
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: true,
      })
      captureLogs(child, relayLogPath)
      return child
    }

    // The Web build's baked-in endpoint is only a fallback (every E2E browser
    // context seeds cradle.web.serverEndpointUrl in localStorage), so the
    // build no longer depends on the per-run Server port. That breaks the
    // false dependency chain: relay startup, both Servers, and the
    // multi-minute Vite production build now race each other instead of
    // queueing serially.
    const webPort = await reservePort()
    const desktopPort = await reservePort()
    const macbookPort = await reservePort()

    const relayBinaryPromise = process.env.CRADLE_E2E_RELAYD_PATH?.trim()
      ? Promise.resolve(process.env.CRADLE_E2E_RELAYD_PATH.trim())
      : buildRelayBinary(rootDir)

    const relayLane = (async () => {
      const binary = await relayBinaryPromise
      relayProcess = spawnRelay(binary)
      await waitForReady(`${relayUrl}/readyz`, 'Fabric relayd')
      return binary
    })()
    relayLane.catch(() => {})

    const nodesLane = (async (): Promise<[FabricNodeProcess, FabricNodeProcess]> => {
      // Servers dial the relay during boot, so they wait for readiness but
      // otherwise overlap the Web build lane.
      await relayLane
      return await Promise.all([
        startNode({ rootDir, relayUrl, name: 'Desktop', port: desktopPort }),
        startNode({ rootDir, relayUrl, name: 'MacBook', port: macbookPort }),
      ])
    })()
    nodesLane.catch(() => {})

    const vite = join(ROOT, 'node_modules', '.bin', 'vite')
    if (!existsSync(vite)) {
      throw new Error(`Vite executable is missing at ${vite}.`)
    }
    // Pinning the endpoint keeps the bundle byte-stable across runs, which is
    // what allows the fingerprint cache below to ever hit.
    const webEnv = {
      ...process.env,
      CRADLE_E2E: '1',
      VITE_SERVER_URL: 'http://127.0.0.1:21423',
    }
    const webDistDir = join(rootDir, 'web-dist')
    const pluginSdkDistDir = join(ROOT, 'packages', 'plugin-sdk', 'dist')
    const webBuildCacheRoot = join(cacheRoot, 'cradle-fabric-web-build')
    const buildWeb = async (): Promise<void> => {
      await runLoggedProcess({
        command: join(ROOT, 'node_modules', '.bin', process.platform === 'win32' ? 'tsc.cmd' : 'tsc'),
        args: ['-p', 'tsconfig.json'],
        cwd: join(ROOT, 'packages', 'plugin-sdk'),
        env: webEnv,
        logPath: webLogPath,
        label: 'Plugin SDK build for Fabric E2E',
      })
      await runLoggedProcess({
        command: vite,
        args: ['build', '--outDir', webDistDir, '--emptyOutDir'],
        cwd: join(ROOT, 'apps', 'web'),
        env: webEnv,
        logPath: webLogPath,
        label: 'Web build for Fabric E2E',
      })
    }

    const webLane = (async () => {
      let cacheDir: string | null = null
      let fingerprint: string | null = null
      let cacheHit = false
      if (process.env.CRADLE_E2E_FORCE_WEB_BUILD !== '1') {
        fingerprint = computeWorkspaceFingerprint({
          root: ROOT,
          includeRoots: ['apps/web', 'packages', 'vendor'],
          extraFiles: ['pnpm-lock.yaml'],
          salt: 'fabric-web-build-v1',
        })
        cacheDir = join(webBuildCacheRoot, fingerprint!)
        const cachedWebDist = join(cacheDir, 'web-dist')
        const cachedPluginSdkDist = join(cacheDir, 'plugin-sdk-dist')
        if (existsSync(cachedWebDist) && existsSync(cachedPluginSdkDist)) {
          cpSync(cachedWebDist, webDistDir, { recursive: true })
          rmSync(pluginSdkDistDir, { recursive: true, force: true })
          cpSync(cachedPluginSdkDist, pluginSdkDistDir, { recursive: true })
          cacheHit = true
        }
      }
      if (!cacheHit) {
        await buildWeb()
        if (cacheDir) {
          rmSync(cacheDir, { recursive: true, force: true })
          mkdirSync(cacheDir, { recursive: true })
          cpSync(webDistDir, join(cacheDir, 'web-dist'), { recursive: true })
          cpSync(pluginSdkDistDir, join(cacheDir, 'plugin-sdk-dist'), { recursive: true })
          // Stale fingerprints only cost disk; keep the latest one per host.
          for (const entry of readdirSync(webBuildCacheRoot)) {
            if (entry !== fingerprint) {
              rmSync(join(webBuildCacheRoot, entry), { recursive: true, force: true })
            }
          }
        }
      }
      webProcess = spawn(vite, ['preview', '--outDir', webDistDir, '--host', '127.0.0.1', '--port', String(webPort), '--strictPort'], {
        cwd: join(ROOT, 'apps', 'web'),
        env: webEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: true,
      })
      captureLogs(webProcess, webLogPath)
    })()
    webLane.catch(() => {})

    // Settle every lane before surfacing a failure so cleanup never races a
    // half-spawned process group.
    const [relayResult, nodesResult, webResult] = await Promise.allSettled([relayLane, nodesLane, webLane])
    for (const result of [relayResult, nodesResult, webResult]) {
      if (result.status === 'rejected') {
        throw result.reason
      }
    }
    if (relayResult.status !== 'fulfilled' || nodesResult.status !== 'fulfilled' || !relayProcess || !webProcess) {
      throw new Error('Fabric topology lanes settled without a full startup.')
    }
    const relayBinary = relayResult.value
    ;[desktop, macbook] = nodesResult.value

    const webUrl = `http://127.0.0.1:${webPort}`
    await waitForReady(webUrl, 'Fabric E2E Web')

    const startedRelay = relayProcess
    const startedWeb = webProcess
    const startedDesktop = desktop
    const startedMacbook = macbook

    const topology: FabricTopology = {
      rootDir,
      relayUrl,
      relayDatabasePath,
      relayLogPath,
      relayProcess: startedRelay,
      webUrl,
      webLogPath,
      webProcess: startedWeb,
      desktop: startedDesktop,
      macbook: startedMacbook,
      restartRelay: async () => {
        await stopProcess(relayProcess)
        relayProcess = spawnRelay(relayBinary)
        topology.relayProcess = relayProcess
        await waitForReady(`${relayUrl}/readyz`, 'restarted Fabric relayd')
      },
      restartNode: async (name) => {
        const current = name === 'Desktop' ? desktop! : macbook!
        await stopProcess(current.process)
        const restarted = await startNode({
          rootDir,
          relayUrl,
          name,
          port: Number(new URL(current.serverUrl).port),
        })
        if (name === 'Desktop') {
          desktop = restarted
          topology.desktop = restarted
        }
        else {
          macbook = restarted
          topology.macbook = restarted
        }
      },
      stop: async () => {
        await Promise.all([
          stopProcess(webProcess),
          stopProcess(desktop?.process ?? null),
          stopProcess(macbook?.process ?? null),
        ])
        await stopProcess(relayProcess)
        if (!process.env.CRADLE_E2E_KEEP_DATA) {
          removeTopologyData(rootDir)
        }
      },
    }

    return topology
  }
  catch (error) {
    await Promise.all([
      stopProcess(webProcess),
      stopProcess(desktop?.process ?? null),
      stopProcess(macbook?.process ?? null),
    ])
    await stopProcess(relayProcess)
    if (!process.env.CRADLE_E2E_KEEP_DATA) {
      removeTopologyData(rootDir)
    }
    throw error
  }
}
