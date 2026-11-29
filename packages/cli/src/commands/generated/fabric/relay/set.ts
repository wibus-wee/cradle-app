import { registerOperationCommand } from '../../../../runtime/operation-command'
import type { CliOperationSpec } from '../../../../runtime/types'
import type { Command } from 'commander'

const spec = {
  "arguments": [],
  "command": [
    "fabric",
    "relay",
    "set"
  ],
  "description": "Update this Node peer-relay donor settings",
  "flags": [
    {
      "name": "volunteer",
      "required": false,
      "target": "body.volunteer",
      "type": "boolean"
    },
    {
      "name": "endpoints",
      "required": false,
      "target": "body.endpoints",
      "type": "string[]"
    },
    {
      "name": "caps",
      "required": false,
      "target": "body.caps",
      "type": "json"
    }
  ],
  "method": "patch",
  "path": "/fabric/relay"
} satisfies CliOperationSpec

export function register(program: Command): void {
  registerOperationCommand(program, spec)
}
