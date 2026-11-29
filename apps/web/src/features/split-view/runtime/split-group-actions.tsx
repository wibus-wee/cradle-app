import { PlusLine as PlusIcon } from '@mingcute/react'
import type { IDockviewHeaderActionsProps } from 'dockview-react'

import { Button } from '~/components/ui/button'

import { openRouteInSplit } from '../split-commands'
import { useSplitPaneHost } from './split-pane-host-context'

export function SplitGroupActions({ group }: IDockviewHeaderActionsProps) {
  const host = useSplitPaneHost()
  return (
    <Button
      variant="ghost"
      size="icon-xs"
      aria-label="New tab in pane"
      title="New tab in pane"
      className="mr-1 text-muted-foreground"
      onClick={() => {
        if (host) { openRouteInSplit(host.surfaceId, { route: { to: '/chat/new' }, direction: 'within', referenceGroup: group }) }
      }}
    >
      <PlusIcon className="size-3" />
    </Button>
  )
}
