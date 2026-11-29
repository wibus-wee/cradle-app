import { registerOperationCommand } from '../../../../runtime/operation-command'
import type { CliOperationSpec } from '../../../../runtime/types'
import type { Command } from 'commander'

const spec = {
  "arguments": [],
  "command": [
    "fabric",
    "relay",
    "get"
  ],
  "description": "Read this Node peer-relay donor settings",
  "flags": [],
  "method": "get",
  "path": "/fabric/relay"
} satisfies CliOperationSpec

export function register(program: Command): void {
  registerOperationCommand(program, spec)
}
