import { describe, expect, it, vi } from 'vitest'

import { runCradleFactoryReset } from './factory-reset-lifecycle'

function lifecycle(overrides: Partial<Parameters<typeof runCradleFactoryReset>[1]> = {}) {
  return {
    available: true,
    pauseDownloads: vi.fn(async () => {}),
    resumeDownloads: vi.fn(),
    stopServer: vi.fn(async () => {}),
    resetData: vi.fn(async () => {}),
    markStorageCleanupPending: vi.fn(async () => {}),
    clearRendererStorage: vi.fn(async () => {}),
    startServer: vi.fn(async () => 'http://127.0.0.1:21423'),
    requestRestart: vi.fn(),
    ...overrides,
  }
}

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((resolvePromise) => { resolve = resolvePromise })
  return { promise, resolve }
}

describe('runCradleFactoryReset', () => {
  it('requires the exact confirmation phrase before touching state', async () => {
    const dependencies = lifecycle()
    await expect(runCradleFactoryReset('reset', dependencies)).rejects.toThrow('explicit confirmation')
    expect(dependencies.pauseDownloads).not.toHaveBeenCalled()
  })

  it('rejects when the desktop does not own an eligible local server', async () => {
    const dependencies = lifecycle({ available: false })
    await expect(runCradleFactoryReset('RESET', dependencies)).rejects.toThrow('unavailable')
    expect(dependencies.stopServer).not.toHaveBeenCalled()
  })

  it('waits for server shutdown before deleting data and joins concurrent calls', async () => {
    const stopped = deferred()
    const dependencies = lifecycle({ stopServer: vi.fn(() => stopped.promise) })
    const first = runCradleFactoryReset('RESET', dependencies)
    const second = runCradleFactoryReset('RESET', dependencies)

    await Promise.resolve()
    expect(dependencies.stopServer).toHaveBeenCalledOnce()
    expect(dependencies.resetData).not.toHaveBeenCalled()
    stopped.resolve()
    await expect(Promise.all([first, second])).resolves.toEqual([{ reset: true }, { reset: true }])
    expect(dependencies.resetData).toHaveBeenCalledOnce()
    expect(dependencies.requestRestart).toHaveBeenCalledOnce()
  })

  it('restarts the server and resumes downloads when data clearing fails', async () => {
    const dependencies = lifecycle({ resetData: vi.fn(async () => { throw new Error('fixture failure') }) })

    await expect(runCradleFactoryReset('RESET', dependencies)).rejects.toThrow('fixture failure')

    expect(dependencies.startServer).toHaveBeenCalledOnce()
    expect(dependencies.resumeDownloads).toHaveBeenCalledOnce()
    expect(dependencies.requestRestart).not.toHaveBeenCalled()
  })

  it('requests an app restart if the server cannot be restored after a failure', async () => {
    const dependencies = lifecycle({
      resetData: vi.fn(async () => { throw new Error('fixture failure') }),
      startServer: vi.fn(async () => { throw new Error('server start failure') }),
    })

    await expect(runCradleFactoryReset('RESET', dependencies)).rejects.toThrow('could not be restarted')

    expect(dependencies.requestRestart).toHaveBeenCalledOnce()
    expect(dependencies.resumeDownloads).toHaveBeenCalledOnce()
  })

  it('restarts or reuses the server and resumes downloads when stopping fails', async () => {
    const dependencies = lifecycle({ stopServer: vi.fn(async () => { throw new Error('stop failure') }) })

    await expect(runCradleFactoryReset('RESET', dependencies)).rejects.toThrow('stop failure')

    expect(dependencies.resetData).not.toHaveBeenCalled()
    expect(dependencies.startServer).toHaveBeenCalledOnce()
    expect(dependencies.resumeDownloads).toHaveBeenCalledOnce()
  })
})
