import type { ChildProcess } from 'node:child_process'
import { spawn } from 'node:child_process'

import { afterEach, describe, expect, it } from 'vitest'

import type { ProcessSupervisor, ProcessSupervisorEvent, ProcessSupervisorPolicy } from './process-supervisor'
import { createProcessSupervisor } from './process-supervisor'

const supervisors: ProcessSupervisor[] = []

afterEach(async () => {
  await Promise.all(supervisors.splice(0).map(supervisor => supervisor.stop()))
})

function createFixture(options: {
  script: string
  probe?: () => Promise<void>
  policy?: Partial<ProcessSupervisorPolicy>
  events?: ProcessSupervisorEvent[]
  spawned?: number[]
  resolvePid?: (child: ChildProcess) => number | null
}) {
  const { script, probe, policy, events, spawned, resolvePid } = options
  const supervisor = createProcessSupervisor({
    name: 'fixture',
    launch: () => ({ command: process.execPath, args: ['-e', script] }),
    spawn: (launch) => {
      spawned?.push(spawned.length)
      return spawn(launch.command, launch.args, { stdio: 'ignore' })
    },
    probe: probe ?? (async () => {}),
    policy: {
      baseDelayMs: 10,
      maxDelayMs: 20,
      jitterRatio: 0,
      healthTimeoutMs: 2_000,
      healthPollIntervalMs: 10,
      stopGraceMs: 500,
      ...policy,
    },
    random: () => 0,
    resolvePid,
    onEvent: event => events?.push(event),
  })
  supervisors.push(supervisor)
  return supervisor
}

function waitForSpawns(spawned: number[], count: number): Promise<void> {
  return eventually(() => expect(spawned.length).toBeGreaterThanOrEqual(count))
}

async function eventually(assertion: () => void, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  let lastError: unknown
  while (Date.now() < deadline) {
    try {
      assertion()
      return
    }
    catch (error) {
      lastError = error
      await new Promise(resolveWait => setTimeout(resolveWait, 10))
    }
  }
  throw lastError
}

describe('createProcessSupervisor', () => {
  it('reports healthy and restarts once after an unexpected exit', async () => {
    const events: ProcessSupervisorEvent[] = []
    const spawned: number[] = []
    const supervisor = createFixture({
      // Stays up just long enough to be probed healthy, then dies.
      script: 'setTimeout(() => process.exit(1), 120)',
      events,
      spawned,
      policy: { maxRestarts: 3 },
    })

    await supervisor.start()
    expect(supervisor.state).toBe('healthy')
    expect(spawned).toHaveLength(1)

    await waitForSpawns(spawned, 2)
    expect(events.slice(0, 2).map(event => event.type)).toEqual(['healthy', 'restarting'])
    expect(events[1]).toMatchObject({ type: 'restarting', attempt: 1, delayMs: 10 })
    expect(supervisor.state).toBe('healthy')
  })

  it('reports the pid produced by resolvePid instead of the wrapper pid', async () => {
    const events: ProcessSupervisorEvent[] = []
    const supervisor = createFixture({
      script: 'setInterval(() => {}, 1_000)',
      events,
      // Stands in for a supervisor that spawns through a wrapper process.
      resolvePid: () => 4242,
    })

    await supervisor.start()

    expect(supervisor.pid).toBe(4242)
    expect(events[0]).toMatchObject({ type: 'healthy', pid: 4242 })
  })

  it('gives up into persistent-failure once the restart budget is exhausted', async () => {
    const events: ProcessSupervisorEvent[] = []
    const spawned: number[] = []
    const supervisor = createFixture({
      script: 'process.exit(1)',
      events,
      spawned,
      policy: { maxRestarts: 2 },
    })

    await supervisor.start()
    await eventually(() => expect(supervisor.state).toBe('persistent-failure'))

    expect(spawned).toHaveLength(3)
    const failure = events.at(-1)
    expect(failure).toMatchObject({ type: 'failed', attempts: 2 })
    expect(supervisor.lastError).toContain('code=1')
    expect(supervisor.snapshot()).toMatchObject({ state: 'persistent-failure', restartsInWindow: 2 })
  })

  it('does not restart after an intentional stop', async () => {
    const spawned: number[] = []
    const events: ProcessSupervisorEvent[] = []
    const supervisor = createFixture({
      script: 'setInterval(() => {}, 1_000)',
      events,
      spawned,
      policy: { maxRestarts: 5 },
    })

    await supervisor.start()
    expect(supervisor.state).toBe('healthy')

    await supervisor.stop()
    expect(supervisor.state).toBe('stopped')
    expect(events.at(-1)).toMatchObject({ type: 'stopped', reason: 'requested' })

    await new Promise(resolveWait => setTimeout(resolveWait, 150))
    expect(spawned).toHaveLength(1)
  })

  it('treats an unresponsive child as a failed attempt and kills it', async () => {
    const events: ProcessSupervisorEvent[] = []
    const spawned: number[] = []
    const pids: number[] = []
    const supervisor = createProcessSupervisor({
      name: 'unresponsive',
      launch: () => ({ command: process.execPath, args: ['-e', 'setInterval(() => {}, 1_000)'] }),
      spawn: (launch) => {
        const child = spawn(launch.command, launch.args, { stdio: 'ignore' })
        spawned.push(spawned.length)
        if (child.pid) {
          pids.push(child.pid)
        }
        return child
      },
      // Never ready: the health budget has to end the attempt.
      probe: async () => {
        throw new Error('not ready')
      },
      policy: {
        maxRestarts: 0,
        baseDelayMs: 10,
        maxDelayMs: 10,
        jitterRatio: 0,
        healthTimeoutMs: 120,
        healthPollIntervalMs: 20,
        stopGraceMs: 200,
      },
      random: () => 0,
      onEvent: event => events.push(event),
    })
    supervisors.push(supervisor)

    const startedAt = Date.now()
    await supervisor.start()
    const elapsedMs = Date.now() - startedAt

    expect(elapsedMs).toBeGreaterThanOrEqual(100)
    expect(supervisor.state).toBe('persistent-failure')
    expect(spawned).toHaveLength(1)
    expect(events.map(event => event.type)).toEqual(['failed'])
    expect(supervisor.lastError).toContain('no health signal within 120ms')
    expect(processAlive(pids[0]!)).toBe(false)
  })
})

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  }
  catch {
    return false
  }
}
