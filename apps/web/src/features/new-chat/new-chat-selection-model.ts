import type { Workspace } from '~/features/workspace/types'
import { isLocalWorkspace } from '~/features/workspace/types'

export interface NewChatMachineOption {
  workspaceId: string
  label: string
  local: boolean
}

export function buildNewChatMachineOptions(
  replicas: Pick<Workspace, 'id' | 'name' | 'locator'>[],
  localNodeLabel: string,
  getNodeLabel: (nodeId: string) => string,
): NewChatMachineOption[] {
  const replicasByNode = new Map<string, number>()
  const replicasByNodeAndName = new Map<string, number>()
  for (const replica of replicas) {
    const nodeId = replica.locator.nodeId
    const nodeAndName = `${nodeId}\0${replica.name}`
    replicasByNode.set(nodeId, (replicasByNode.get(nodeId) ?? 0) + 1)
    replicasByNodeAndName.set(nodeAndName, (replicasByNodeAndName.get(nodeAndName) ?? 0) + 1)
  }

  return replicas
    .map((replica) => {
      const local = isLocalWorkspace(replica)
      const nodeLabel = local ? localNodeLabel : getNodeLabel(replica.locator.nodeId)
      const nodeAndName = `${replica.locator.nodeId}\0${replica.name}`
      const repeatedName = (replicasByNodeAndName.get(nodeAndName) ?? 0) > 1
      const locationLabel = repeatedName
        ? `${replica.name} · ${replica.locator.path}`
        : replica.name

      return {
        workspaceId: replica.id,
        label: (replicasByNode.get(replica.locator.nodeId) ?? 0) > 1
          ? `${nodeLabel} · ${locationLabel}`
          : nodeLabel,
        local,
      }
    })
    .sort((left, right) =>
      Number(right.local) - Number(left.local) || left.label.localeCompare(right.label))
}

export function formatNewChatRepoOptionName(name: string, key: string, nodeLabel?: string): string {
  return key.startsWith('node-origin:') && nodeLabel
    ? `${name} (${nodeLabel})`
    : name
}
