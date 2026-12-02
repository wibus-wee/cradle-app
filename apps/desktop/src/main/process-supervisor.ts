import type { ChildProcess } from 'node:child_process'

/**
 * Supervises exactly one child process: launch it, confirm it is healthy, and
 * restart it a bounded number of times before declaring a persistent failure.
 *
 * The supervisor is transport- and runtime-agnostic: callers supply how to
 * spawn, how to probe readiness, and receive lifecycle events. Nothing here
 * imports Electron.
 *
 * This file is a copy of `apps/server/src/infra/process-supervisor.ts`. The
 * desktop main-process tsconfig owns a `rootDir`, so it cannot import source
 * that lives outside `apps/desktop`; `managed-process.ts` is duplicated for
 * the same reason. Keep the two copies identical.
 */

export type ProcessSupervisorState
  = | 'idle'
    | 'healthy'
    | 'restarting'
    | 'persistent-failure'
    | 'stopped'

export type ProcessSupervisorStopReason = 'requested' | 'persistent-failure'

export type ProcessSupervisorEvent
  = | { type: 'healthy', name: string, attempt: number, pid: number | null, at: number }
    | { type: 'restarting', name: string, attempt: number, delayMs: number, reason: string, at: number }
    | { type: 'failed', name: string, attempts: number, reason: string, lastError: string | null, at: number }
    | { type: 'stopped', name: string, reason: ProcessSupervisorStopReason, at: number }

export interface ProcessSupervisorPolicy {
  /** Unexpected exits or failed startups allowed inside `restartWindowMs`. */
  maxRestarts: number
  /** A run that survives this long resets the restart budget. */
  restartWindowMs: number
  /** Delay before the first restart; doubles per restart up to `maxDelayMs`. */
  baseDelayMs: number
  maxDelayMs: number
  /** Extra random delay, as a fraction of the computed backoff, in `[0, 1)`. */
  jitterRatio: number
  /** A start attempt that is not healthy within this budget counts as a failure. */
  healthTimeoutMs: number
  /** Interval between readiness probes inside one start attempt. */
  healthPollIntervalMs: number
  /** Grace period between the stop signal and a forced kill. */
  stopGraceMs: number
}

export const DEFAULT_PROCESS_SUPERVISOR_POLICY: ProcessSupervisorPolicy = {
  maxRestarts: 3,
  restartWindowMs: 10 * 60_000,
  baseDelayMs: 500,
  maxDelayMs: 30_000,
  jitterRatio: 0.2,
  healthTimeoutMs: 15_000,
  healthPollIntervalMs: 100,
  stopGraceMs: 5_000,
}

/** Injected clock and timer source so supervision is deterministic in tests. */
export interface ProcessSupervisorTimers {
  now: () => number
  setTimeout: (callback: () => void, delayMs: number) => unknown
  clearTimeout: (handle: unknown) => void
}

export const SYSTEM_PROCESS_SUPERVISOR_TIMERS: ProcessSupervisorTimers = {
  now: () => Date.now(),
  setTimeout: (callback, delayMs) => setTimeout(callback, delayMs),
  clearTimeout: (handle) => {
    clearTimeout(handle as ReturnType<typeof setTimeout>)
  },
}

export interface ProcessSupervisorSnapshot {
  state: ProcessSupervisorState
  pid: number | null
  attempt: number
  restartsInWindow: number
  lastError: string | null
}

export interface ProcessSupervisor {
  /** Current lifecycle state; `persistent-failure` means supervision gave up. */
  readonly state: ProcessSupervisorState
  /** Pid of the currently supervised child, or `null` between attempts. */
  readonly pid: number | null
  /** Description of the last unexpected exit or failed start. */
  readonly lastError: string | null
  /**
   * Launch the child and supervise it until it is healthy, supervision gives
   * up, or `stop()` is called. Resolves in all three cases; callers inspect
   * `state` to tell them apart. Start is rejected if called twice.
   */
  start: () => Promise<void>
  /**
   * Stop supervising and terminate the child: `SIGTERM`, then `SIGKILL` after
   * the grace period. Never restarts afterwards. Safe to call more than once.
   */
  stop: () => Promise<void>
  snapshot: () => ProcessSupervisorSnapshot
}

export interface ProcessSupervisorOptions {
  /** Stable name used in event payloads and error messages. */
  name: string
  /** Produces the launch description; called once per start attempt. */
  launch: () => ProcessSupervisorLaunch
  spawn: (launch: ProcessSupervisorLaunch) => ChildProcess
  /**
   * Readiness probe. Resolving means healthy; rejecting or throwing means
   * "not yet" and the supervisor probes again until `healthTimeoutMs`.
   */
  probe: () => Promise<void>
  policy?: Partial<ProcessSupervisorPolicy>
  timers?: ProcessSupervisorTimers
  /** Jitter source in `[0, 1)`. Injected so tests get stable backoff values. */
  random?: () => number
  /**
   * Read the pid to report for a child. Defaults to `child.pid`; callers that
   * spawn through a wrapper process pass the real target pid here.
   */
  resolvePid?: (child: ChildProcess) => number | null
  onEvent?: (event: ProcessSupervisorEvent) => void
}

export interface ProcessSupervisorLaunch {
  command: string
  args: string[]
  cwd?: string
  env?: NodeJS.ProcessEnv
}

interface ExitInfo {
  code: number | null
  signal: NodeJS.Signals | null
}

interface CancellableSleep {
  promise: Promise<void>
  cancel: () => void
}

function hasExited(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null
}

function describeExit(exit: ExitInfo): string {
  return `code=${exit.code ?? 'null'}, signal=${exit.signal ?? 'null'}`
}

function toErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Create a supervisor for one child process.
 *
 * The restart budget is "at most `maxRestarts` unexpected failures within
 * `restartWindowMs`"; the window starts at the first attempt and resets once a
 * run has survived a full window. Backoff before restart `n` is
 * `min(maxDelayMs, baseDelayMs * 2^(n-1))`, then scaled by a random factor in
 * `[1, 1 + jitterRatio)` so independent machines do not restart in lockstep.
 */
export function createProcessSupervisor(options: ProcessSupervisorOptions): ProcessSupervisor {
  const policy: ProcessSupervisorPolicy = {
    ...DEFAULT_PROCESS_SUPERVISOR_POLICY,
    ...options.policy,
  }
  const timers = options.timers ?? SYSTEM_PROCESS_SUPERVISOR_TIMERS
  const random = options.random ?? Math.random
  const { name, launch, spawn, probe, onEvent } = options
  const resolvePid = options.resolvePid ?? ((target: ChildProcess) => target.pid ?? null)

  let state: ProcessSupervisorState = 'idle'
  let child: ChildProcess | null = null
  let lastError: string | null = null
  let attempt = 0
  let restartsInWindow = 0
  let windowStartedAt = 0
  let currentPid: number | null = null
  let stopRequested = false
  let spawnError: string | null = null
  let interruptWait: (() => void) | null = null
  let pendingStart: Promise<void> | null = null
  let pendingStop: Promise<void> | null = null
  let resolveStartSettled: (() => void) | null = null

  function emit(event: ProcessSupervisorEvent): void {
    onEvent?.(event)
  }

  function settleStart(): void {
    const settle = resolveStartSettled
    resolveStartSettled = null
    settle?.()
  }

  /**
   * Sleep that `stop()` can cut short. Only one wait is pending at a time,
   * which holds because supervision is a single sequential loop.
   */
  function waitInterruptible(delayMs: number): Promise<void> {
    return new Promise<void>((resolveWait) => {
      let handle: unknown = null
      const finish = (): void => {
        if (handle !== null) {
          timers.clearTimeout(handle)
          handle = null
        }
        if (interruptWait === finish) {
          interruptWait = null
        }
        resolveWait()
      }
      interruptWait = finish
      if (delayMs <= 0) {
        finish()
        return
      }
      handle = timers.setTimeout(finish, delayMs)
    })
  }

  function sleep(delayMs: number): CancellableSleep {
    let handle: unknown = null
    let finish: () => void = () => {}
    const promise = new Promise<void>((resolveSleep) => {
      finish = (): void => {
        if (handle !== null) {
          timers.clearTimeout(handle)
          handle = null
        }
        resolveSleep()
      }
      handle = timers.setTimeout(finish, delayMs)
    })
    return { promise, cancel: () => finish() }
  }

  function waitForExit(target: ChildProcess): Promise<ExitInfo> {
    if (hasExited(target)) {
      return Promise.resolve({ code: target.exitCode, signal: target.signalCode })
    }
    return new Promise<ExitInfo>((resolveExit) => {
      target.once('exit', (code, signal) => resolveExit({ code, signal }))
      target.once('error', () => resolveExit({ code: null, signal: null }))
    })
  }

  function computeBackoff(restart: number): number {
    const exponential = Math.min(policy.maxDelayMs, policy.baseDelayMs * 2 ** (restart - 1))
    const jittered = exponential * (1 + policy.jitterRatio * random())
    return Math.round(jittered)
  }

  async function terminate(target: ChildProcess): Promise<void> {
    if (hasExited(target)) {
      return
    }
    const exited = waitForExit(target)
    try {
      target.kill('SIGTERM')
    }
    catch {
      // The child may already be gone; the exit race below decides.
    }
    const grace = sleep(policy.stopGraceMs)
    const stoppedInTime = await Promise.race([
      exited.then(() => true),
      grace.promise.then(() => false),
    ])
    grace.cancel()
    if (stoppedInTime || hasExited(target)) {
      return
    }
    try {
      target.kill('SIGKILL')
    }
    catch {
      // Nothing left to kill.
    }
    const killed = sleep(1_000)
    await Promise.race([exited, killed.promise])
    killed.cancel()
  }

  async function waitForHealthy(target: ChildProcess): Promise<boolean> {
    const deadline = timers.now() + policy.healthTimeoutMs
    for (;;) {
      if (stopRequested) {
        return false
      }
      if (hasExited(target) || spawnError !== null) {
        return false
      }
      try {
        await probe()
        if (!hasExited(target)) {
          return true
        }
        return false
      }
      catch {
        // Not ready yet; keep polling until the health budget expires.
      }
      const remaining = deadline - timers.now()
      if (remaining <= 0) {
        return false
      }
      await waitInterruptible(Math.min(policy.healthPollIntervalMs, remaining))
    }
  }

  /**
   * Decide whether to restart. Returns `true` once the backoff has elapsed and
   * the loop should spawn again, `false` when supervision has given up.
   */
  async function scheduleRestart(reason: string): Promise<boolean> {
    const now = timers.now()
    if (restartsInWindow > 0 && now - windowStartedAt > policy.restartWindowMs) {
      windowStartedAt = now
      restartsInWindow = 0
    }
    if (restartsInWindow >= policy.maxRestarts) {
      state = 'persistent-failure'
      emit({
        type: 'failed',
        name,
        attempts: restartsInWindow,
        reason,
        lastError,
        at: now,
      })
      settleStart()
      return false
    }
    restartsInWindow += 1
    const delayMs = computeBackoff(restartsInWindow)
    state = 'restarting'
    emit({ type: 'restarting', name, attempt: restartsInWindow, delayMs, reason, at: now })
    await waitInterruptible(delayMs)
    return !stopRequested
  }

  async function supervise(): Promise<void> {
    for (;;) {
      if (stopRequested) {
        return
      }
      attempt += 1
      spawnError = null
      let target: ChildProcess
      try {
        target = spawn(launch())
      }
      catch (error) {
        lastError = `failed to spawn: ${toErrorMessage(error)}`
        if (!(await scheduleRestart(lastError))) {
          return
        }
        continue
      }
      child = target
      currentPid = resolvePid(target)
      target.once('error', (error) => {
        spawnError = toErrorMessage(error)
      })
      const healthy = await waitForHealthy(target)
      if (stopRequested) {
        return
      }

      if (healthy) {
        state = 'healthy'
        emit({ type: 'healthy', name, attempt, pid: currentPid, at: timers.now() })
        settleStart()
        const exit = await waitForExit(target)
        child = null
        if (stopRequested) {
          return
        }
        lastError = `exited after a healthy start (${describeExit(exit)})`
        if (!(await scheduleRestart(lastError))) {
          return
        }
        continue
      }

      // Failed start: either the child died on its own or it never became
      // ready. An unresponsive child is stopped before the next attempt so a
      // zombie listener cannot hold the port.
      const alreadyExited = hasExited(target)
      const exit = alreadyExited
        ? { code: target.exitCode, signal: target.signalCode }
        : null
      await terminate(target)
      child = null
      if (stopRequested) {
        return
      }
      lastError
        = spawnError
          ?? (exit
            ? `exited during startup (${describeExit(exit)})`
            : `no health signal within ${policy.healthTimeoutMs}ms`)
      if (!(await scheduleRestart(lastError))) {
        return
      }
    }
  }

  async function start(): Promise<void> {
    if (state !== 'idle') {
      throw new Error(`Process supervisor "${name}" has already been started`)
    }
    stopRequested = false
    attempt = 0
    restartsInWindow = 0
    windowStartedAt = timers.now()
    lastError = null
    pendingStart = supervise()
      .catch((error: unknown) => {
        // A supervisor callback threw; fail closed instead of restarting on a
        // loop that cannot make progress.
        state = 'persistent-failure'
        lastError = `supervision loop failed: ${toErrorMessage(error)}`
      })
      .finally(() => {
        pendingStart = null
        settleStart()
      })
    const settled = new Promise<void>((resolveSettled) => {
      resolveStartSettled = resolveSettled
    })
    await Promise.race([pendingStart, settled])
  }

  async function stop(): Promise<void> {
    if (pendingStop) {
      return await pendingStop
    }
    if (state === 'stopped' || state === 'idle') {
      state = 'stopped'
      settleStart()
      return
    }
    stopRequested = true
    pendingStop = (async (): Promise<void> => {
      interruptWait?.()
      const target = child
      child = null
      if (target) {
        await terminate(target)
      }
      state = 'stopped'
      emit({ type: 'stopped', name, reason: 'requested', at: timers.now() })
      settleStart()
    })()
    try {
      await pendingStop
    }
    finally {
      pendingStop = null
    }
  }

  return {
    get state() {
      return state
    },
    get pid() {
      return child ? currentPid : null
    },
    get lastError() {
      return lastError
    },
    start,
    stop,
    snapshot: () => ({
      state,
      pid: child ? currentPid : null,
      attempt,
      restartsInWindow,
      lastError,
    }),
  }
}
