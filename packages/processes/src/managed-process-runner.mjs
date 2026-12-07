import { fork, spawn } from 'node:child_process'

const DEFAULT_SHUTDOWN_GRACE_MS = 3_000

const target = JSON.parse(process.argv[2] ?? '{}')

let child = null
let stopping = false

function emitStatus(message) {
  if (process.send) {
    process.send(message)
  }
}

function targetEnv(env, inheritEnv = true) {
  return {
    ...(inheritEnv ? process.env : {}),
    ...env,
  }
}

function startTarget() {
  if (target.kind === 'fork') {
    return fork(target.modulePath, target.args, {
      cwd: target.cwd,
      env: targetEnv(target.env, target.inheritEnv),
      execPath: target.execPath,
      execArgv: target.execArgv,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    })
  }

  return spawn(target.command, target.args, {
    cwd: target.cwd,
    env: targetEnv(target.env, target.inheritEnv),
    detached: process.platform !== 'win32',
    stdio: [target.stdin, 'pipe', 'pipe'],
  })
}

function signalChild(signal) {
  const pid = child?.pid
  if (!child || child.exitCode !== null || child.signalCode !== null || !pid) {
    return false
  }
  try {
    if (process.platform !== 'win32') {
      process.kill(-pid, signal)
    }
    else {
      child.kill(signal)
    }
    return true
  }
  catch (error) {
    if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ESRCH') {
      return false
    }
    throw error
  }
}

function stopTarget(reason, exitCode) {
  if (stopping) {
    return
  }
  stopping = true
  emitStatus({ type: 'stopping', reason })

  const graceMs = target.shutdownGraceMs ?? DEFAULT_SHUTDOWN_GRACE_MS
  if (!signalChild('SIGTERM')) {
    process.exit(exitCode)
  }

  const timer = setTimeout(() => {
    signalChild('SIGKILL')
    setTimeout(() => process.exit(exitCode), 250).unref()
  }, graceMs)
  timer.unref()
}

try {
  child = startTarget()
  emitStatus({ type: 'started', pid: child.pid ?? null })

  if (target.kind === 'spawn' && target.stdin === 'pipe' && child.stdin) {
    process.stdin.pipe(child.stdin)
  }

  child.stdout?.pipe(process.stdout)
  child.stderr?.pipe(process.stderr)
  child.on('message', message => emitStatus({ type: 'target-message', message }))

  child.once('error', (error) => {
    emitStatus({ type: 'error', message: error.message })
    process.exit(1)
  })
  child.once('exit', (code, signal) => {
    emitStatus({ type: 'exit', code, signal })
    process.exit(code ?? (signal ? 1 : 0))
  })
}
catch (error) {
  emitStatus({ type: 'error', message: error instanceof Error ? error.message : String(error) })
  process.exit(1)
}

process.once('disconnect', () => stopTarget('owner-disconnect', 0))
process.once('SIGTERM', () => stopTarget('runner-sigterm', 0))
process.once('SIGINT', () => stopTarget('runner-sigint', 0))
