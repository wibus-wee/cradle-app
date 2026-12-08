import { useQuery } from '@tanstack/react-query'
import { createFileRoute } from '@tanstack/react-router'
import { useEffect } from 'react'

import { getSessionsByIdWorkOptions } from '~/api-gen/@tanstack/react-query.gen'
import { RouteErrorFallback } from '~/components/common/route-error-fallback'
import { ChatSessionRouteContent } from '~/features/chat/session/chat-session-route-content'
import { useSplitPaneRoot } from '~/features/split-view/runtime/split-pane-root-context'
import { useSplitWorkspaceStore } from '~/features/split-view/store/split-workspace-store'
import { openWork } from '~/navigation/navigation-commands'

export function resolvePrimaryWorkRedirect(
  sessionId: string,
  resolution: { work?: { id: string, primarySessionId: string } | null } | null | undefined,
): string | null {
  return resolution?.work?.primarySessionId === sessionId ? resolution.work.id : null
}

export const Route = createFileRoute('/chat/$sessionId')({
  errorComponent: RouteErrorFallback,
  component: ChatSessionRoute,
})

function ChatSessionRoute() {
  const { sessionId } = Route.useParams()
  const navigate = Route.useNavigate()
  const splitPaneRoot = useSplitPaneRoot()
  const workQuery = useQuery(getSessionsByIdWorkOptions({ path: { id: sessionId } }))
  const redirectWorkId = resolvePrimaryWorkRedirect(sessionId, workQuery.data)

  useEffect(() => {
    if (!redirectWorkId) {
      return
    }
    if (splitPaneRoot) {
      const route = { to: '/work/$workId', params: { workId: redirectWorkId } } as const
      useSplitWorkspaceStore.getState().updatePaneRoute(splitPaneRoot.surfaceId, splitPaneRoot.paneId, route)
      void navigate({
        to: route.to,
        params: route.params,
        replace: true,
      })
      return
    }
    openWork(redirectWorkId, { replace: true })
  }, [navigate, redirectWorkId, splitPaneRoot])

  if (workQuery.error) {
    throw workQuery.error
  }
  if (!workQuery.data || redirectWorkId) {
    return null
  }
  return <ChatSessionRouteContent sessionId={sessionId} />
}
