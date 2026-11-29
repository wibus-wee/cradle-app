export interface FactoryResetLifecycleDependencies {
  available: boolean
  unavailableReason?: string
  pauseDownloads: () => Promise<void>
  resumeDownloads: () => void
  stopServer: () => Promise<void>
  resetData: () => Promise<void>
  markStorageCleanupPending: () => Promise<void>
  clearRendererStorage: () => Promise<void>
  startServer: () => Promise<unknown>
  requestRestart: () => void
}

export interface FactoryResetResult {
  reset: true
}

let factoryResetPromise: Promise<FactoryResetResult> | null = null

export function runCradleFactoryReset(
  confirmation: string,
  dependencies: FactoryResetLifecycleDependencies,
): Promise<FactoryResetResult> {
  if (confirmation !== 'RESET') {
    return Promise.reject(new Error('Factory reset requires explicit confirmation'))
  }
  if (factoryResetPromise) {
    return factoryResetPromise
  }
  if (!dependencies.available) {
    return Promise.reject(new Error(dependencies.unavailableReason ?? 'Factory reset is unavailable for this server or data configuration'))
  }

  const operation = performFactoryReset(dependencies)
  factoryResetPromise = operation
  void operation.then(
    () => {
      if (factoryResetPromise === operation) { factoryResetPromise = null }
    },
    () => {
      if (factoryResetPromise === operation) { factoryResetPromise = null }
    },
  )
  return operation
}

async function performFactoryReset(
  dependencies: FactoryResetLifecycleDependencies,
): Promise<FactoryResetResult> {
  let downloadsPaused = false
  try {
    await dependencies.pauseDownloads()
    downloadsPaused = true
    await dependencies.stopServer()
    await dependencies.resetData()
    await dependencies.markStorageCleanupPending()
    await dependencies.clearRendererStorage()
    dependencies.requestRestart()
    return { reset: true }
  }
  catch (error) {
    let recoveryError: unknown
    try {
      if (downloadsPaused) {
        await dependencies.startServer()
      }
    }
    catch (startError) {
      recoveryError = startError
    }
    finally {
      if (downloadsPaused) {
        dependencies.resumeDownloads()
      }
    }

    if (recoveryError) {
      dependencies.requestRestart()
      throw new AggregateError([error, recoveryError], 'Factory reset failed and the Cradle server could not be restarted')
    }
    throw error
  }
}
