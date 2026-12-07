import { spawn, spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

import { computeWorkspaceFingerprint } from '../src/support/git-fingerprint'

const ROOT = resolve(import.meta.dirname, '..', '..')
const MAESTRO_VERSION = '2.9.0'
const MAESTRO_SHA256 = '855bb2ce1399d82f4f4a73d84a4d945f70b0d43eb86127e027af82809f63f0bd'
const MAESTRO_URL = `https://github.com/mobile-dev-inc/Maestro/releases/download/cli-${MAESTRO_VERSION}/maestro.zip`
const MAESTRO_DRIVER_STARTUP_TIMEOUT_MS = 240_000
const APP_ID = 'app.cradle.mobile'
const CACHE_DIR = join(ROOT, 'node_modules', '.cache', 'cradle-mobile-fabric-ios')

interface CommandOptions {
  cwd?: string
  env?: NodeJS.ProcessEnv
}

function commandError(command: string, args: string[], status: number | null, output: string): Error {
  return new Error(`${command} ${args.join(' ')} failed (${status ?? 'signal'}).${output ? `\n${output}` : ''}`)
}

async function run(command: string, args: string[], options: CommandOptions = {}): Promise<void> {
  await new Promise<void>((resolveRun, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd ?? ROOT,
      env: options.env ?? process.env,
      stdio: 'inherit',
    })
    child.once('error', reject)
    child.once('exit', (code, signal) => {
      if (code === 0) {
        resolveRun()
      }
      else {
        reject(commandError(command, args, code ?? null, signal ? `terminated by ${signal}` : ''))
      }
    })
  })
}

async function runQuiet(command: string, args: string[], options: CommandOptions = {}): Promise<void> {
  await new Promise<void>((resolveRun, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd ?? ROOT,
      env: options.env ?? process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let output = ''
    child.stdout?.on('data', chunk => output += chunk)
    child.stderr?.on('data', chunk => output += chunk)
    child.once('error', reject)
    child.once('exit', (code, signal) => {
      if (code === 0) {
        resolveRun()
      }
      else {
        reject(commandError(command, args, code ?? null, signal ? `terminated by ${signal}` : output.trim()))
      }
    })
  })
}

function capture(command: string, args: string[], options: CommandOptions = {}): string {
  const result = spawnSync(command, args, {
    cwd: options.cwd ?? ROOT,
    env: options.env ?? process.env,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  if (result.error) {
    throw result.error
  }
  if (result.status !== 0) {
    throw commandError(command, args, result.status, `${result.stdout ?? ''}${result.stderr ?? ''}`.trim())
  }
  return result.stdout.trim()
}

function tryRun(command: string, args: string[], options: CommandOptions = {}): void {
  spawnSync(command, args, {
    cwd: options.cwd ?? ROOT,
    env: options.env ?? process.env,
    encoding: 'utf8',
    stdio: 'ignore',
  })
}

interface PhaseRecord {
  name: string
  durationMs: number
  skipped?: boolean
}

const phases: PhaseRecord[] = []

async function phase<T>(name: string, body: () => Promise<T>): Promise<T> {
  const startedAt = Date.now()
  const result = await body()
  const durationMs = Date.now() - startedAt
  phases.push({ name, durationMs })
  console.log(`[phase] ${name}: ${(durationMs / 1000).toFixed(1)}s`)
  return result
}

function skippedPhase(name: string): void {
  phases.push({ name, durationMs: 0, skipped: true })
  console.log(`[phase] ${name}: skipped`)
}

function resolveJavaHome(): string {
  const configured = process.env.JAVA_HOME?.trim()
  if (configured && existsSync(join(configured, 'bin', 'java'))) {
    return configured
  }

  const homebrew = '/opt/homebrew/opt/openjdk@17/libexec/openjdk.jdk/Contents/Home'
  if (existsSync(join(homebrew, 'bin', 'java'))) {
    return homebrew
  }

  return capture('/usr/libexec/java_home', ['-v', '17'])
}

async function ensureMaestro(): Promise<string> {
  const cacheDir = join(ROOT, 'node_modules', '.cache', 'maestro', MAESTRO_VERSION)
  const binary = join(cacheDir, 'maestro', 'bin', 'maestro')
  if (existsSync(binary)) {
    return binary
  }

  mkdirSync(cacheDir, { recursive: true })
  const archive = join(cacheDir, 'maestro.zip')
  await run('curl', ['--fail', '--location', '--retry', '3', '--output', archive, MAESTRO_URL])
  const actualHash = capture('shasum', ['-a', '256', archive]).split(/\s+/u)[0]
  if (actualHash !== MAESTRO_SHA256) {
    unlinkSync(archive)
    throw new Error(`Maestro ${MAESTRO_VERSION} checksum mismatch: ${actualHash}`)
  }
  await run('unzip', ['-q', '-o', archive, '-d', cacheDir])
  if (!existsSync(binary)) {
    throw new Error(`Maestro archive did not contain ${binary}.`)
  }
  return binary
}

interface SimulatorRuntime {
  identifier: string
  isAvailable: boolean
  name: string
  version: string
}

interface SimulatorDeviceType {
  identifier: string
  name: string
}

function versionParts(version: string): number[] {
  return version.split('.').map(part => Number.parseInt(part, 10) || 0)
}

function compareVersions(left: string, right: string): number {
  const leftParts = versionParts(left)
  const rightParts = versionParts(right)
  for (let index = 0; index < Math.max(leftParts.length, rightParts.length); index += 1) {
    const difference = (leftParts[index] ?? 0) - (rightParts[index] ?? 0)
    if (difference !== 0) {
      return difference
    }
  }
  return 0
}

const SIMULATOR_NAME = 'Cradle Mobile Fabric E2E'

async function createSimulator(): Promise<string> {
  const runtimeOutput = JSON.parse(capture('xcrun', ['simctl', 'list', 'runtimes', '--json'])) as {
    runtimes: SimulatorRuntime[]
  }
  const runtime = runtimeOutput.runtimes
    .filter(candidate => candidate.isAvailable && candidate.identifier.includes('.iOS-'))
    .sort((left, right) => compareVersions(right.version, left.version))[0]
  if (!runtime) {
    throw new Error('No available iOS Simulator runtime was found.')
  }

  const deviceOutput = JSON.parse(capture('xcrun', ['simctl', 'list', 'devicetypes', '--json'])) as {
    devicetypes: SimulatorDeviceType[]
  }
  const requestedType = process.env.CRADLE_E2E_IOS_DEVICE_TYPE?.trim()
  const deviceType = deviceOutput.devicetypes.find(candidate => candidate.identifier === requestedType || candidate.name === requestedType)
    ?? deviceOutput.devicetypes.find(candidate => candidate.name === 'iPhone 17 Pro')
    ?? [...deviceOutput.devicetypes].reverse().find(candidate => candidate.name.startsWith('iPhone') && candidate.name.includes('Pro'))
    ?? [...deviceOutput.devicetypes].reverse().find(candidate => candidate.name.startsWith('iPhone'))
  if (!deviceType) {
    throw new Error('No iPhone Simulator device type was found.')
  }

  return capture('xcrun', [
    'simctl',
    'create',
    process.env.CRADLE_E2E_IOS_FRESH_SIMULATOR === '1'
      ? `${SIMULATOR_NAME} ${process.pid}`
      : SIMULATOR_NAME,
    deviceType.identifier,
    runtime.identifier,
  ])
}

interface SimulatorDevice {
  udid: string
  name: string
  state: string
}

/**
 * Warm iteration is the common case: the same simulator shape boots again for
 * every run. Recreating it costs 30-60s of create+boot while nothing about
 * the device actually changed, so the runner reuses a stable, dedicated
 * device and only deletes it when the shape no longer boots (for example
 * after an Xcode upgrade removes its runtime). App state isolation is
 * unaffected because the app is reinstalled and every Maestro flow launches
 * with clearState. Set CRADLE_E2E_IOS_FRESH_SIMULATOR=1 to force the old
 * create-and-delete behavior (e.g. concurrent runs on one machine).
 */
async function resolveSimulatorUdid(): Promise<{ udid: string, deleteAtEnd: boolean }> {
  const fresh = process.env.CRADLE_E2E_IOS_FRESH_SIMULATOR === '1'
  if (fresh) {
    return { udid: await createSimulator(), deleteAtEnd: true }
  }
  const devicesOutput = JSON.parse(capture('xcrun', ['simctl', 'list', 'devices', '--json'])) as {
    devices: Record<string, SimulatorDevice[]>
  }
  const existing = Object.values(devicesOutput.devices)
    .flat()
    .find(device => device.name === SIMULATOR_NAME)
  if (existing) {
    return { udid: existing.udid, deleteAtEnd: false }
  }
  return { udid: await createSimulator(), deleteAtEnd: false }
}

/**
 * Hash every input that can change the compiled Cradle.app so a cached build
 * is reused only when the workspace is byte-for-byte identical in the paths
 * the Xcode build reads. Apps/mobile, the shared workspace packages, and the
 * vendored sources cover the Metro bundle and the native autolinking inputs;
 * the lockfiles pin the node_modules/Pods contents the hash cannot see.
 */
function computeAppFingerprint(): string {
  return computeWorkspaceFingerprint({
    root: ROOT,
    includeRoots: ['apps/mobile', 'packages', 'vendor'],
    extraFiles: ['pnpm-lock.yaml'],
    salt: `xcode:${capture('xcodebuild', ['-version']).replace(/\s+/gu, ' ')}`,
  })
}

function podsAreUpToDate(): boolean {
  const iosDir = join(ROOT, 'apps', 'mobile', 'ios')
  const manifest = join(iosDir, 'Pods', 'Manifest.lock')
  if (!existsSync(manifest)) {
    return false
  }
  return readFileSync(manifest, 'utf8') === readFileSync(join(iosDir, 'Podfile.lock'), 'utf8')
}

async function main(): Promise<void> {
  if (process.platform !== 'darwin') {
    throw new Error('The Mobile Fabric iOS E2E requires macOS and Xcode.')
  }

  const artifactsRoot = join(ROOT, 'e2e', 'artifacts', 'mobile-fabric')
  mkdirSync(artifactsRoot, { recursive: true })
  const runArtifacts = mkdtempSync(join(artifactsRoot, 'run-'))
  const derivedData = join(CACHE_DIR, 'DerivedData')
  mkdirSync(derivedData, { recursive: true })
  const providedUdid = process.env.CRADLE_E2E_IOS_UDID?.trim()
  const providedAppPath = process.env.CRADLE_E2E_IOS_APP_PATH?.trim()
  const ownsSimulator = !providedUdid

  const commandEnv: NodeJS.ProcessEnv = {
    ...process.env,
    JAVA_HOME: resolveJavaHome(),
    LANG: process.env.LANG || 'en_US.UTF-8',
    LC_ALL: process.env.LC_ALL || 'en_US.UTF-8',
    MAESTRO_CLI_ANALYSIS_NOTIFICATION_DISABLED: 'true',
    MAESTRO_CLI_NO_ANALYTICS: '1',
    // Match Maestro's own CI allowance for cold XCTest driver startup.
    MAESTRO_DRIVER_STARTUP_TIMEOUT: process.env.MAESTRO_DRIVER_STARTUP_TIMEOUT?.trim()
      || String(MAESTRO_DRIVER_STARTUP_TIMEOUT_MS),
  }

  // Maestro download and simulator setup never depend on each other or the
  // build, so they race the expensive Xcode phases instead of queueing behind
  // them.
  const maestroPromise = phase('prepare-maestro', ensureMaestro)
  // Attach a no-op rejection observer up front: a fast failure must not crash
  // the process as an unhandled rejection before the phase is awaited.
  maestroPromise.catch(() => {})

  let simulatorUdid: string | null = providedUdid ?? null
  let deleteSimulatorAtEnd = false
  const simulatorPromise = phase('boot-simulator', async () => {
    let udid = simulatorUdid
    if (!udid) {
      const resolved = await resolveSimulatorUdid()
      udid = resolved.udid
      deleteSimulatorAtEnd = resolved.deleteAtEnd
      simulatorUdid = udid
      const booted = await run('xcrun', ['simctl', 'boot', udid])
        .then(() => true)
        .catch(() => false)
      if (!booted && !resolved.deleteAtEnd) {
        // A reused device whose runtime disappeared can no longer boot.
        // Replace it once instead of failing the whole run.
        tryRun('xcrun', ['simctl', 'delete', udid])
        udid = await createSimulator()
        simulatorUdid = udid
      }
      else if (!booted) {
        throw new Error(`The Simulator ${udid} could not boot.`)
      }
      if (!booted) {
        await run('xcrun', ['simctl', 'boot', udid])
      }
    }
    else {
      tryRun('xcrun', ['simctl', 'boot', udid])
    }
    await run('xcrun', ['simctl', 'bootstatus', udid, '-b'])
    return udid
  })
  simulatorPromise.catch(() => {})

  try {
    let appPath: string
    let appFingerprint = 'external'
    const forceInstall = process.env.CRADLE_E2E_IOS_FORCE_INSTALL === '1'
    if (providedAppPath) {
      skippedPhase('pod-install')
      skippedPhase('build-app')
      appPath = providedAppPath
    }
    else {
      appFingerprint = await phase('fingerprint-app-inputs', async () => computeAppFingerprint())
      const fingerprint = appFingerprint
      const cachedAppDir = join(CACHE_DIR, 'apps', fingerprint)
      const cachedApp = join(cachedAppDir, 'Cradle.app')
      const forceRebuild = process.env.CRADLE_E2E_IOS_FORCE_BUILD === '1'
      const builtApp = join(derivedData, 'Build', 'Products', 'Release-iphonesimulator', 'Cradle.app')

      if (!forceRebuild && existsSync(cachedApp)) {
        skippedPhase('pod-install')
        skippedPhase('build-app')
        appPath = cachedApp
      }
      else {
        // pod install is the single most expensive no-op in the loop: when the
        // manifest already matches the lockfile, CocoaPods would only re-verify
        // the sandbox, which the fingerprint already covers.
        if (!forceRebuild && podsAreUpToDate()) {
          skippedPhase('pod-install')
        }
        else {
          await phase('pod-install', () => run('pod', ['install'], {
            cwd: join(ROOT, 'apps', 'mobile', 'ios'),
            env: commandEnv,
          }))
        }
        await phase('build-app', async () => {
          await runQuiet('xcodebuild', [
            '-quiet',
            '-workspace',
            'Cradle.xcworkspace',
            '-scheme',
            'Cradle',
            '-configuration',
            'Release',
            '-sdk',
            'iphonesimulator',
            '-destination',
            `id=${await simulatorPromise}`,
            '-derivedDataPath',
            derivedData,
            '-resultBundlePath',
            join(runArtifacts, 'mobile-build.xcresult'),
            'COMPILER_INDEX_STORE_ENABLE=NO',
            'ONLY_ACTIVE_ARCH=YES',
            `ARCHS=${process.arch === 'arm64' ? 'arm64' : 'x86_64'}`,
            'build',
          ], {
            cwd: join(ROOT, 'apps', 'mobile', 'ios'),
            env: commandEnv,
          })
        })
        appPath = builtApp
        if (!existsSync(appPath)) {
          throw new Error(`The iOS build did not produce ${appPath}.`)
        }
        rmSync(cachedAppDir, { recursive: true, force: true })
        mkdirSync(cachedAppDir, { recursive: true })
        cpSync(appPath, cachedApp, { recursive: true })
        // Keep only the most recent artifacts and their install markers;
        // older fingerprints are dead weight.
        for (const entry of readdirSync(join(CACHE_DIR, 'apps'))) {
          if (entry !== fingerprint && !entry.startsWith(`${fingerprint}-installed-`)) {
            rmSync(join(CACHE_DIR, 'apps', entry), { recursive: true, force: true })
          }
        }
      }
    }

    const udid = await simulatorPromise
    const maestroPath = await maestroPromise

    // A fingerprint-identical bundle needs no reinstall: the bits on disk are
    // exactly what the device already has. The marker is validated against
    // the device itself so a manual uninstall still triggers a fresh install.
    // Externally provided app paths opt out because their contents can change
    // without the fingerprint moving.
    const installedMarker = join(CACHE_DIR, 'apps', `${appFingerprint}-installed-${udid}`)
    let alreadyInstalled = false
    if (!forceInstall && !providedAppPath && existsSync(installedMarker)) {
      const container = spawnSync('xcrun', ['simctl', 'get_app_container', udid, APP_ID], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      })
      alreadyInstalled = container.status === 0
    }
    if (alreadyInstalled) {
      skippedPhase('install-app')
    }
    else {
      await phase('install-app', async () => {
        tryRun('xcrun', ['simctl', 'uninstall', udid, APP_ID])
        await run('xcrun', ['simctl', 'install', udid, appPath])
        mkdirSync(join(CACHE_DIR, 'apps'), { recursive: true })
        writeFileSync(installedMarker, appFingerprint)
      })
    }

    await phase('fabric-mobile-journey', () => run(process.execPath, [
      '--import',
      'tsx',
      join(ROOT, 'node_modules', '@playwright', 'test', 'cli.js'),
      'test',
      '--config',
      join(ROOT, 'e2e', 'playwright.fabric.config.ts'),
      '--grep',
      'CRADLE-FABRIC-002',
    ], {
      cwd: ROOT,
      env: {
        ...commandEnv,
        CRADLE_E2E_IOS_UDID: udid,
        CRADLE_E2E_MOBILE_ARTIFACTS_DIR: runArtifacts,
        CRADLE_E2E_MOBILE_IOS: '1',
        MAESTRO_CLI_PATH: maestroPath,
      },
    }))
  }
  finally {
    const udid = simulatorUdid
    if (udid && ownsSimulator && deleteSimulatorAtEnd) {
      tryRun('xcrun', ['simctl', 'shutdown', udid])
      tryRun('xcrun', ['simctl', 'delete', udid])
    }
    else if (udid && !ownsSimulator) {
      tryRun('xcrun', ['simctl', 'terminate', udid, APP_ID])
    }
    // A reused Simulator stays booted on purpose: an idle simulator is nearly
    // free, while the next run's cold boot is the largest remaining fixed
    // cost of the iteration loop.
    writeFileSync(join(runArtifacts, 'phases.json'), JSON.stringify(phases, null, 2))
    const totalMs = phases.reduce((sum, record) => sum + record.durationMs, 0)
    console.log(`[phase] total: ${(totalMs / 1000).toFixed(1)}s (report: ${join(runArtifacts, 'phases.json')})`)
  }
}

await main()
