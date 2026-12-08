import path from 'node:path'

import { getServerConfig } from '../../../infra'

export interface SorbetRuntimeContext {
  dataDir: string
  sessionsRootDir: string
  workspaceRoot: string
}

export function resolveSorbetRuntimeContext(): SorbetRuntimeContext {
  const serverCfg = getServerConfig()
  const dataDir = serverCfg.dataDir ?? path.join(process.cwd(), 'data')
  return {
    dataDir,
    sessionsRootDir: path.join(dataDir, 'sorbet-sessions'),
    workspaceRoot: path.join(dataDir, 'sorbet-workspace'),
  }
}

export function resolveSorbetUnitFilePath(sessionsRootDir: string, sessionId: string): string {
  return path.join(sessionsRootDir, `${encodeURIComponent(sessionId)}.jsonl`)
}
