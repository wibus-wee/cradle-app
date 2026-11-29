import type { IDockviewPanelHeaderProps } from 'dockview-react'
import { useEffect, useState } from 'react'

import { useAllSessions } from '~/features/session/use-session'
import { surfaceDraftForRoute, surfaceIdForRoute } from '~/navigation/surface-identity'
import { useSurfaceStore } from '~/navigation/surface-store'

import { closeSplitPaneById } from '../split-commands'
import { SplitTabView } from '../split-tab-view'
import { useSplitPane } from '../store/split-workspace-store'
import type { SplitPaneParams } from './split-pane-content'
import { useSplitPaneHost } from './split-pane-host-context'

export function SplitTabContainer({ api, params }: IDockviewPanelHeaderProps<SplitPaneParams>) {
  const host = useSplitPaneHost()
  const pane = useSplitPane(host?.surfaceId ?? '', params.paneId)
  const [selected, setSelected] = useState(api.isVisible)
  const [groupId, setGroupId] = useState(api.group.id)
  const surfaces = useSurfaceStore(state => state.surfaces)
  const { sessions } = useAllSessions()

  useEffect(() => {
    const visibility = api.onDidVisibilityChange(event => setSelected(event.isVisible))
    const group = api.onDidGroupChange(() => setGroupId(api.group.id))
    return () => { visibility.dispose(); group.dispose() }
  }, [api])

  const surface = pane ? surfaceDraftForRoute(pane.route) : null
  const savedSurface = pane ? surfaces.find(item => item.id === surfaceIdForRoute(pane.route)) : undefined
  const sessionId = pane?.route.to === '/chat/$sessionId' ? pane.route.params.sessionId : null
  const title = sessions.find(session => session.id === sessionId)?.title ?? savedSurface?.title ?? surface?.title

  useEffect(() => {
    if (title && api.title !== title) { api.setTitle(title) }
  }, [api, title])

  if (!host || !pane || !surface) { return null }
  return (
    <SplitTabView
      surface={{ ...surface, title: title ?? surface.title }}
      selected={selected}
      closable={pane.id !== host.primaryPaneId}
      groupId={`${host.surfaceId}:${groupId}`}
      onClose={() => closeSplitPaneById(host.surfaceId, pane.id)}
    />
  )
}
