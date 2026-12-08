import type { CradleToolKind } from '../../../chat-runtime/runtime-provider-types'
import type { BuiltinToolCallInputPayload, BuiltinToolCallResultPayload } from '../../tools/tool-call-payload'
import {
  createBuiltinToolCallInputPayload,
  createBuiltinToolCallResultPayload,
} from '../../tools/tool-call-payload'
import { SORBET_TOOL_IDENTIFIER } from './identity'

const SORBET_BUILTIN_TOOL_KINDS: Record<string, CradleToolKind> = {
  bash: 'terminal',
  edit: 'file-diff',
  read: 'file-read',
  write: 'file-diff',
}

/** Sorbet MCP tools are registered with the stable `mcp__<server>__<tool>` bridge name. */
export function classifySorbetToolKind(apiName: string): CradleToolKind {
  if (apiName.startsWith('mcp__')) {
    return 'mcp'
  }
  return SORBET_BUILTIN_TOOL_KINDS[apiName] ?? 'generic'
}

export function createSorbetToolInputPayload(apiName: string, args: unknown): BuiltinToolCallInputPayload {
  return createBuiltinToolCallInputPayload({
    identifier: SORBET_TOOL_IDENTIFIER,
    apiName,
    kind: classifySorbetToolKind(apiName),
    args,
  })
}

export function createSorbetToolResultPayload(input: {
  apiName: string
  args?: unknown
  result: unknown
}): BuiltinToolCallResultPayload {
  return createBuiltinToolCallResultPayload({
    identifier: SORBET_TOOL_IDENTIFIER,
    apiName: input.apiName,
    kind: classifySorbetToolKind(input.apiName),
    args: input.args,
    result: input.result,
  })
}
