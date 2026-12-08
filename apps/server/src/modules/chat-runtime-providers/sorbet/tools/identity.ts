export const SORBET_TOOL_IDENTIFIER = 'sorbet'

export const SORBET_BUILTIN_TOOL_NAMES = {
  Bash: 'bash',
  Edit: 'edit',
  Read: 'read',
  Write: 'write',
} as const

export type SorbetBuiltinToolName = (typeof SORBET_BUILTIN_TOOL_NAMES)[keyof typeof SORBET_BUILTIN_TOOL_NAMES]
