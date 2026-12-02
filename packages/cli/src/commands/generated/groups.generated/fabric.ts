import type { Command } from 'commander'

import { register as registerFabricRelayGet } from '../fabric/relay/get'
import { register as registerFabricRelaySet } from '../fabric/relay/set'

export function registerGeneratedCommands(program: Command): void {
  registerFabricRelayGet(program)
  registerFabricRelaySet(program)
}
