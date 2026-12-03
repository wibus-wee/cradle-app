import { PointerActivationConstraints, PointerSensor } from '@dnd-kit/dom'
import { isSortableOperation } from '@dnd-kit/dom/sortable'
import { DragDropProvider, DragOverlay } from '@dnd-kit/react'
import { useSortable } from '@dnd-kit/react/sortable'
import {
  Chat3Line as MessageCircleMoreIcon,
  CloseLine as XIcon,
  PlusLine as PlusIcon,
} from '@mingcute/react'
import { directionToPosition } from 'dockview-react'
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { shallow } from 'zustand/shallow'

import { useAllSessions, useRunningSessionIds, useUnreadSessionIds } from '~/features/session/use-session'
import { hasSurfaceRouteDrag, readSurfaceRouteDrag } from '~/features/split-view/dnd/split-drag-payload'
import { resolveSplitDropTarget } from '~/features/split-view/dnd/split-drop-target'
import { publishSurfaceDrag } from '~/features/split-view/dnd/surface-drag-stream'
import { getSplitDockviewApi, useSplitTabGroups } from '~/features/split-view/runtime/split-dockview-registry'
import { animateSplitLayout, captureSplitLayout } from '~/features/split-view/runtime/split-layout-motion'
import { closeSplitPaneById, dropSurfaceRouteAtPoint, focusSplitPane, openRouteInSplit } from '~/features/split-view/split-commands'
import { SplitSurfaceBarView } from '~/features/split-view/split-surface-bar-view'
import { useSplitWorkspaceStore } from '~/features/split-view/store/split-workspace-store'
import { usePreviewCard } from '~/features/workspace/preview-card/preview-card-context'
import { PreviewCardProvider } from '~/features/workspace/preview-card/preview-card-provider'
import { cn } from '~/lib/cn'
import { nativeIpc, subscribePointerOutsideWindow } from '~/lib/electron'
import { chatSelectors, useChatStore } from '~/store/chat'
import { useSettingsOverlayStore } from '~/store/settings-overlay'

import { useActiveSurface } from './active-surface'
import { activateSurface, closeSurfaceById, openNewChat } from './navigation-commands'
import type { ClientCoordinates, ScreenCoordinates } from './screen-coordinates'
import { getEventClientCoordinates, getEventScreenCoordinates, isPointerOutsideWindow } from './screen-coordinates'
import { SurfaceIcon } from './surface-icon'
import type { AppSurface, SurfaceDraft } from './surface-identity'
import { sortSurfaces, surfaceDraftForRoute, surfaceIdForRoute } from './surface-identity'
import { useSurfaceStore } from './surface-store'
import { openTearoffSurfaceWindow } from './tearoff-surfaces'

const META_TAB_HINT_DELAY_MS = 200
const TEAR_OFF_ACTIVATION_DISTANCE_PX = 12

type SurfaceDragOutcome = 'tear-off'

function readNumberShortcutIndex(event: KeyboardEvent): number | null {
  if (/^[1-9]$/.test(event.key)) {
    return Number(event.key) - 1
  }

  const digitMatch = /^(?:Digit|Numpad)([1-9])$/.exec(event.code)
  if (!digitMatch) {
    return null
  }

  return Number(digitMatch[1]) - 1
}

function getDragDistance(start: ScreenCoordinates | null, end: ScreenCoordinates | null): number {
  if (!start || !end) {
    return 0
  }

  return Math.hypot(end.screenX - start.screenX, end.screenY - start.screenY)
}

function readChatSessionId(surface: SurfaceDraft): string | null {
  return surface.kind === 'chat' && surface.route.to === '/chat/$sessionId'
    ? surface.route.params.sessionId
    : null
}

interface SurfacePillProps {
  surface: AppSurface
  isActive: boolean
  shortcutHint?: number
  showShortcutHint: boolean
  running: boolean
  unread: boolean
  onActivate: (surfaceId: string) => void
  onClose: (event: React.MouseEvent, surfaceId: string) => void
  onHoverStart?: (surface: AppSurface, anchor: HTMLElement) => void
  onHoverEnd?: () => void
}

function SurfaceRunningIndicator() {
  return (
    <span
      aria-hidden="true"
      className="inline-flex size-4 shrink-0 items-center justify-center gap-0.5 text-primary [contain:layout_paint]"
    >
      <span className="size-1 rounded-full bg-current opacity-30 animate-[surface-running-dot_1.2s_ease-in-out_infinite] motion-reduce:animate-none" />
      <span className="size-1 rounded-full bg-current opacity-30 animate-[surface-running-dot_1.2s_ease-in-out_infinite] [animation-delay:0.16s] motion-reduce:animate-none" />
      <span className="size-1 rounded-full bg-current opacity-30 animate-[surface-running-dot_1.2s_ease-in-out_infinite] [animation-delay:0.32s] motion-reduce:animate-none" />
    </span>
  )
}

const SortableSurfacePill = memo(({
  surface,
  index,
  group,
  isActive,
  shortcutHint,
  showShortcutHint,
  running,
  unread,
  onActivate,
  onClose,
  onHoverStart,
  onHoverEnd,
}: SurfacePillProps & { index: number, group?: string }) => {
  const sortable = useSortable({ id: surface.id, index, group })
  const isDragging = sortable.isDragging

  const handlePointerEnter = useCallback((event: React.PointerEvent) => {
    if (isDragging) {
      return
    }
    onHoverStart?.(surface, event.currentTarget as HTMLElement)
  }, [isDragging, onHoverStart, surface])

  const handlePointerLeave = useCallback(() => {
    if (isDragging) {
      return
    }
    onHoverEnd?.()
  }, [isDragging, onHoverEnd])

  const shortcutSlot = shortcutHint === undefined
    ? null
    : (
        <span
          aria-hidden="true"
          className="inline-flex size-4 items-center justify-center rounded-sm bg-foreground/6 font-mono text-[10px] font-medium leading-none tabular-nums text-foreground/65"
        >
          {shortcutHint}
        </span>
      )
  const showBadgeSlot = unread && !showShortcutHint
  const showRunningSlot = running && !showShortcutHint

  return (
    <div
      ref={sortable.ref}
      style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
      onClick={() => onActivate(surface.id)}
      onPointerEnter={handlePointerEnter}
      onPointerLeave={handlePointerLeave}
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault()
          onActivate(surface.id)
        }
      }}
      role="tab"
      tabIndex={0}
      aria-selected={isActive}
      data-testid={`surface-pill-${surface.id}`}
      data-surface-id={surface.id}
      data-surface-active={isActive ? 'true' : 'false'}
      data-surface-pinned={surface.closable ? 'false' : 'true'}
      className={cn(
        'group relative mx-0.5 flex h-7.5 flex-1 cursor-default items-center justify-start gap-1.5 overflow-hidden rounded-md bg-background text-[11px] font-medium transition-[opacity,background-color,color,box-shadow] duration-100 min-w-8 max-w-44',
        surface.closable ? 'pl-3 pr-7' : 'px-3',
        isActive
          ? 'text-foreground shadow-xs'
          : 'text-muted-foreground opacity-70 hover:text-foreground/70 hover:opacity-100!',
        sortable.isDragging && 'opacity-50 z-10',
      )}
    >
      <span className="relative flex size-4 shrink-0 items-center justify-center">
        <span
          className={cn(
            'absolute inset-0 flex items-center justify-center transition-[opacity,transform,filter] duration-150 ease-out',
            showShortcutHint || showRunningSlot || showBadgeSlot ? 'scale-[0.92] opacity-0 blur-[2px]' : 'scale-100 opacity-100 blur-0',
          )}
        >
          <SurfaceIcon surface={surface} />
        </span>
        {running && (
          <span
            role="status"
            aria-label="Session running"
            className={cn(
              'absolute inset-0 inline-flex items-center justify-center transition-[opacity,transform,filter] duration-150 ease-out',
              showRunningSlot ? 'scale-100 opacity-100 blur-0' : 'scale-[0.92] opacity-0 blur-[2px]',
            )}
          >
            <SurfaceRunningIndicator />
          </span>
        )}
        {unread && (
          <span
            aria-hidden="true"
            className={cn(
              'absolute inset-0 inline-flex items-center justify-center text-primary transition-[opacity,transform,filter] duration-150 ease-out',
              showBadgeSlot && !showRunningSlot ? 'scale-100 opacity-100 blur-0' : 'scale-[0.92] opacity-0 blur-[2px]',
            )}
          >
            <MessageCircleMoreIcon className="size-3.5" />
            <span className="absolute right-0 top-0 size-1.5 rounded-full bg-primary ring-2 ring-background" />
          </span>
        )}
        {shortcutSlot && (
          <span
            className={cn(
              'absolute inset-0 flex items-center justify-center transition-[opacity,transform,filter] duration-150 ease-out',
              showShortcutHint ? 'scale-100 opacity-100 blur-0' : 'scale-[0.92] opacity-0 blur-[2px]',
            )}
          >
            {shortcutSlot}
          </span>
        )}
      </span>
      <span className="truncate select-none">{surface.title}</span>
      {surface.closable && (
        <button
          type="button"
          aria-label={`Close ${surface.title}`}
          onClick={event => onClose(event, surface.id)}
          data-testid={`surface-close-${surface.id}`}
          className={cn(
            'absolute right-0 top-1/2 z-10 inline-flex size-6 -translate-y-1/2 items-center justify-center rounded-full border-0 bg-transparent p-0',
            'text-muted-foreground opacity-0 transition-[opacity,color,background-color] hover:bg-foreground/6 hover:text-foreground',
            'group-hover:opacity-80 group-data-[surface-active=true]:opacity-100',
          )}
        >
          <XIcon className="size-3" />
        </button>
      )}
    </div>
  )
})
SortableSurfacePill.displayName = 'SortableSurfacePill'

interface SurfaceBarProps {
  className?: string
  sessionScoped?: boolean
  runningSessionIds?: ReadonlySet<string>
  unreadSessionIds?: ReadonlySet<string>
}

export const SurfaceBar = memo(({
  className,
  sessionScoped = false,
  runningSessionIds: externalRunningSessionIds,
  unreadSessionIds: externalUnreadSessionIds,
}: SurfaceBarProps) => {
  return (
    <PreviewCardProvider>
      <SurfaceBarInner
        className={className}
        sessionScoped={sessionScoped}
        runningSessionIds={externalRunningSessionIds}
        unreadSessionIds={externalUnreadSessionIds}
      />
    </PreviewCardProvider>
  )
})
SurfaceBar.displayName = 'SurfaceBar'

const SurfaceBarInner = memo(({
  className,
  sessionScoped = false,
  runningSessionIds: externalRunningSessionIds,
  unreadSessionIds: externalUnreadSessionIds,
}: SurfaceBarProps) => {
  'use no memo'

  const surfaces = useSurfaceStore(state => state.surfaces)
  const activeSurface = useActiveSurface()
  const settingsReturnSurfaceId = useSettingsOverlayStore(state => state.settingsReturnSurfaceId)
  const activeSurfaceId = activeSurface?.kind === 'settings'
    ? settingsReturnSurfaceId
    : activeSurface?.id ?? null
  const splitGroups = useSplitTabGroups(activeSurfaceId)
  const splitWorkspace = useSplitWorkspaceStore(state => activeSurfaceId ? state.workspaces[activeSurfaceId] : undefined)
  const grouped = !!splitWorkspace && Object.keys(splitWorkspace.panes).length > 1 && splitGroups.length > 0
  const reorderSurfaces = useSurfaceStore(state => state.reorderSurfaces)
  const sessionListUnreadSessionIds = useUnreadSessionIds()
  const chatSessionIds = useMemo(() => {
    const ids: string[] = []
    for (const surface of [...surfaces, ...Object.values(splitWorkspace?.panes ?? {}).map(pane => surfaceDraftForRoute(pane.route))]) {
      const sessionId = readChatSessionId(surface)
      if (sessionId) {
        ids.push(sessionId)
      }
    }
    return ids
  }, [surfaces, splitWorkspace?.panes])
  const sessionListRunningSessionIds = useRunningSessionIds()
  const serverRunningSessionIds = externalRunningSessionIds ?? sessionListRunningSessionIds
  const unreadSessionIds = externalUnreadSessionIds ?? sessionListUnreadSessionIds
  const locallyRunningSessionIds = useChatStore(
    useCallback(
      state => new Set(
        chatSessionIds.filter(sessionId => chatSelectors.isSessionStreaming(sessionId)(state)),
      ),
      [chatSessionIds],
    ),
    shallow,
  )
  const surfacesRef = useRef(surfaces)
  const dragStartPointerRef = useRef<ScreenCoordinates | null>(null)
  const dragReleasePointerRef = useRef<ScreenCoordinates | null>(null)
  const dragReleaseClientPointerRef = useRef<ClientCoordinates | null>(null)
  const dragCleanupRef = useRef<(() => void) | null>(null)
  const dragTearOffSurfaceIdRef = useRef<string | null>(null)
  const [showMetaTabHints, setShowMetaTabHints] = useState(false)
  surfacesRef.current = surfaces

  const previewCard = usePreviewCard()
  const { sessions } = useAllSessions()
  const sessionsById = useMemo(() => {
    const map = new Map<string, typeof sessions[number]>()
    for (const session of sessions) {
      map.set(session.id, session)
    }
    return map
  }, [sessions])

  const groupedSurfaces = useMemo(() => splitGroups.map(group => ({
    ...group,
    tabs: group.paneIds.flatMap((id) => {
      const pane = splitWorkspace?.panes[id]
      if (!pane) { return [] }
      const draft = surfaceDraftForRoute(pane.route)
      const existing = surfaces.find(surface => surface.id === surfaceIdForRoute(pane.route))
      const sessionId = readChatSessionId(draft)
      const title = sessionId ? sessionsById.get(sessionId)?.title : undefined
      return [{ ...draft, ...existing, id, route: pane.route, title: title ?? existing?.title ?? draft.title, closable: id !== splitWorkspace?.primaryPaneId, order: 0 }]
    }),
  })), [splitGroups, splitWorkspace, surfaces, sessionsById])
  const displayedSurfaces = grouped ? groupedSurfaces.flatMap(group => group.tabs) : surfaces
  surfacesRef.current = displayedSurfaces

  const handlePillHoverStart = useCallback((surface: AppSurface, anchor: HTMLElement) => {
    const sessionId = readChatSessionId(surface)
    if (!sessionId) {
      return
    }
    const session = sessionsById.get(sessionId)
    if (!session) {
      return
    }
    previewCard.show({ kind: 'session', session, anchor, placement: 'bottom' })
  }, [previewCard, sessionsById])

  const handlePillHoverEnd = useCallback(() => {
    previewCard.hide()
  }, [previewCard])

  const releaseCurrentDrag = useCallback(() => {
    dragCleanupRef.current?.()
    dragCleanupRef.current = null
    dragStartPointerRef.current = null
    dragReleasePointerRef.current = null
    dragReleaseClientPointerRef.current = null
    dragTearOffSurfaceIdRef.current = null
    publishSurfaceDrag({ clientX: null, clientY: null, route: null })
  }, [])

  const handleActivate = useCallback((surfaceId: string) => {
    if (grouped && activeSurfaceId) {
      focusSplitPane(activeSurfaceId, surfaceId)
      return
    }
    activateSurface(surfaceId)
  }, [grouped, activeSurfaceId])

  const handleClose = useCallback((event: React.MouseEvent, surfaceId: string) => {
    event.stopPropagation()
    if (grouped && activeSurfaceId) {
      closeSplitPaneById(activeSurfaceId, surfaceId)
      return
    }
    closeSurfaceById(surfaceId)
  }, [grouped, activeSurfaceId])

  useEffect(() => {
    let metaHintTimerId: number | null = null

    const clearMetaHintTimer = () => {
      if (metaHintTimerId === null) {
        return
      }
      window.clearTimeout(metaHintTimerId)
      metaHintTimerId = null
    }

    const hideMetaTabHints = () => {
      clearMetaHintTimer()
      setShowMetaTabHints(false)
    }

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) {
        return
      }

      if (event.key === 'Meta' && !event.repeat && metaHintTimerId === null) {
        metaHintTimerId = window.setTimeout(() => {
          metaHintTimerId = null
          setShowMetaTabHints(true)
        }, META_TAB_HINT_DELAY_MS)
      }

      if (!event.metaKey || event.altKey || event.shiftKey) {
        return
      }

      const shortcutIndex = readNumberShortcutIndex(event)
      if (shortcutIndex === null) {
        return
      }

      const targetSurface = surfacesRef.current[shortcutIndex]
      if (!targetSurface) {
        return
      }

      event.preventDefault()
      handleActivate(targetSurface.id)
    }

    const handleKeyUp = (event: KeyboardEvent) => {
      if (event.key === 'Meta') {
        hideMetaTabHints()
      }
    }

    window.addEventListener('keydown', handleKeyDown, true)
    window.addEventListener('keyup', handleKeyUp, true)
    window.addEventListener('blur', hideMetaTabHints)

    return () => {
      window.removeEventListener('keydown', handleKeyDown, true)
      window.removeEventListener('keyup', handleKeyUp, true)
      window.removeEventListener('blur', hideMetaTabHints)
      clearMetaHintTimer()
    }
  }, [handleActivate])

  const resolveDragOutcome = useCallback((): SurfaceDragOutcome | null => {
    if (sessionScoped) {
      return null
    }

    const releasePointer = dragReleasePointerRef.current
    const startPointer = dragStartPointerRef.current

    if (getDragDistance(startPointer, releasePointer) <= TEAR_OFF_ACTIVATION_DISTANCE_PX) {
      return null
    }

    if (!releasePointer) {
      return null
    }

    if (isPointerOutsideWindow(releasePointer, window)) {
      return 'tear-off'
    }

    return null
  }, [sessionScoped])

  const checkTearOff = useCallback((surfaceId: string | number): boolean => {
    const normalizedSurfaceId = String(surfaceId)
    if (dragTearOffSurfaceIdRef.current === normalizedSurfaceId) {
      return true
    }

    if (resolveDragOutcome() !== 'tear-off') {
      return false
    }

    const releasePointer = dragReleasePointerRef.current
    dragReleasePointerRef.current = null

    const surface = useSurfaceStore.getState().surfaces.find(item => item.id === surfaceId)
    if (!surface || !releasePointer) {
      return false
    }

    dragTearOffSurfaceIdRef.current = normalizedSurfaceId
    dragCleanupRef.current?.()
    dragCleanupRef.current = null
    void openTearoffSurfaceWindow(surface, {
      screenX: releasePointer.screenX,
      screenY: releasePointer.screenY,
      detachSurface: true,
      continuePointerDrag: true,
    }).then((opened) => {
      if (!opened && dragTearOffSurfaceIdRef.current === normalizedSurfaceId) {
        dragTearOffSurfaceIdRef.current = null
      }
    })
    return true
  }, [resolveDragOutcome])

  const handleDragStart = useCallback((event: { operation: { source: { id: string | number } | null }, nativeEvent?: Event }) => {
    previewCard.dismiss()
    const startPointer = getEventScreenCoordinates(event.nativeEvent ?? null, window)
    const startClientPointer = getEventClientCoordinates(event.nativeEvent ?? null)
    dragStartPointerRef.current = startPointer
    dragReleasePointerRef.current = startPointer
    dragReleaseClientPointerRef.current = startClientPointer
    dragTearOffSurfaceIdRef.current = null
    dragCleanupRef.current?.()

    const draggedSurface = event.operation.source
      ? surfacesRef.current.find(surface => surface.id === event.operation.source?.id)
      : null
    const draggedRoute = draggedSurface?.route ?? null

    const publishPointer = (pointer: ClientCoordinates | null) => {
      publishSurfaceDrag({
        clientX: pointer?.clientX ?? null,
        clientY: pointer?.clientY ?? null,
        route: draggedRoute,
        allowExisting: grouped,
      })
    }
    publishPointer(startClientPointer)

    const updateReleasePointer = (pointerEvent: MouseEvent | PointerEvent | TouchEvent) => {
      dragReleasePointerRef.current = getEventScreenCoordinates(pointerEvent, window)
      dragReleaseClientPointerRef.current = getEventClientCoordinates(pointerEvent)
      publishPointer(dragReleaseClientPointerRef.current)
    }

    window.addEventListener('mousemove', updateReleasePointer, true)
    window.addEventListener('pointermove', updateReleasePointer, true)
    window.addEventListener('touchmove', updateReleasePointer, true)
    window.addEventListener('mouseup', updateReleasePointer, true)
    window.addEventListener('pointerup', updateReleasePointer, true)
    window.addEventListener('touchend', updateReleasePointer, true)
    const unsubscribePointerOutsideWindow = subscribePointerOutsideWindow((screenX, screenY) => {
      dragReleasePointerRef.current = { screenX, screenY }
      dragReleaseClientPointerRef.current = null
      if (draggedSurface) {
        checkTearOff(draggedSurface.id)
      }
    })
    void nativeIpc?.window.startPointerMonitor().catch(() => {})
    dragCleanupRef.current = () => {
      window.removeEventListener('mousemove', updateReleasePointer, true)
      window.removeEventListener('pointermove', updateReleasePointer, true)
      window.removeEventListener('touchmove', updateReleasePointer, true)
      window.removeEventListener('mouseup', updateReleasePointer, true)
      window.removeEventListener('pointerup', updateReleasePointer, true)
      window.removeEventListener('touchend', updateReleasePointer, true)
      unsubscribePointerOutsideWindow()
      void nativeIpc?.window.stopPointerMonitor().catch(() => {})
    }
  }, [checkTearOff, previewCard, grouped])

  useEffect(() => releaseCurrentDrag, [releaseCurrentDrag])

  const handleDragEnd = useCallback((event: { operation: { source: { id: string | number } | null, target: { id: string | number } | null }, canceled: boolean }) => {
    const { operation, canceled } = event
    const { source, target } = operation
    if (source && dragTearOffSurfaceIdRef.current === String(source.id)) {
      releaseCurrentDrag()
      return
    }
    if (canceled) {
      if (source) {
        checkTearOff(source.id)
      }
      releaseCurrentDrag()
      return
    }
    if (grouped && activeSurfaceId && source) {
      const api = getSplitDockviewApi(activeSurfaceId)
      const panel = api?.getPanel(String(source.id))
      const pointer = dragReleaseClientPointerRef.current
      if (api && panel && pointer) {
        const before = captureSplitLayout(api)
        const groupElement = document.elementsFromPoint(pointer.clientX, pointer.clientY)
          .map(element => element.closest<HTMLElement>('[data-split-tab-group]'))
.find(Boolean)
        const targetGroup = api.groups.find(group => group.id === groupElement?.dataset.splitTabGroup)
        if (targetGroup && groupElement) {
          const tabs = [...groupElement.querySelectorAll<HTMLElement>('[data-surface-id]')].filter(element => element.dataset.surfaceId !== panel.id)
          const beforeIndex = tabs.findIndex(element => pointer.clientX < element.getBoundingClientRect().left + element.offsetWidth / 2)
          panel.api.moveTo({ group: targetGroup, position: 'center', index: beforeIndex < 0 ? tabs.length : beforeIndex })
          panel.api.setActive()
        }
        else {
          const route = splitWorkspace?.panes[panel.id]?.route
          const drop = route ? resolveSplitDropTarget({ ...pointer, route, allowExisting: true }) : null
          if (drop) {
            panel.api.moveTo({ group: drop.referenceGroup, position: directionToPosition(drop.direction) })
            panel.api.setActive()
          }
        }
        animateSplitLayout(api, before)
      }
      releaseCurrentDrag()
      return
    }
    if (!source || checkTearOff(source.id)) {
      releaseCurrentDrag()
      return
    }
    if (!target) {
      const sourceSurface = useSurfaceStore.getState().surfaces.find(surface => surface.id === source.id)
      const releasePointer = dragReleaseClientPointerRef.current
      if (sourceSurface && releasePointer) {
        dropSurfaceRouteAtPoint({
          ...releasePointer,
          route: sourceSurface.route,
        })
      }
      releaseCurrentDrag()
      return
    }
    if (source.id === target.id) {
      releaseCurrentDrag()
      return
    }
    const currentSurfaces = sortSurfaces(useSurfaceStore.getState().surfaces)
    const oldIndex = currentSurfaces.findIndex(surface => surface.id === source.id)
    const newIndex = currentSurfaces.findIndex(surface => surface.id === target.id)
    if (oldIndex === -1 || newIndex === -1) {
      releaseCurrentDrag()
      return
    }
    const reordered = [...currentSurfaces]
    const [moved] = reordered.splice(oldIndex, 1)
    reordered.splice(newIndex, 0, moved!)
    reorderSurfaces(reordered.map(surface => surface.id))
    releaseCurrentDrag()
  }, [checkTearOff, releaseCurrentDrag, reorderSurfaces, grouped, activeSurfaceId, splitWorkspace])

  return (
    <DragDropProvider
      sensors={defaults => [
        ...defaults.filter(sensor => sensor !== PointerSensor),
        PointerSensor.configure({
          activationConstraints: () => [new PointerActivationConstraints.Distance({ value: 5 })],
        }),
      ]}
      onDragStart={handleDragStart}
      onDragOver={(event) => {
        // Optimistic sorting may reorder siblings, but must not reparent a
        // tab's DOM across React-owned group boundaries. Dockview commits
        // that move at drop; otherwise the old node survives as a duplicate.
        if (grouped && isSortableOperation(event.operation)
          && event.operation.source?.initialGroup !== event.operation.target?.group) {
          event.preventDefault()
        }
      }}
      onDragEnd={handleDragEnd}
    >
      {grouped
? (
        <SplitSurfaceBarView
          className={className}
          groups={groupedSurfaces}
          onNewTab={(groupId) => {
            const group = activeSurfaceId ? getSplitDockviewApi(activeSurfaceId)?.groups.find(group => group.id === groupId) : undefined
            group?.api.setActive()
            openNewChat()
          }}
          onDragOver={(event) => {
            if (hasSurfaceRouteDrag(event.dataTransfer)) { event.preventDefault() }
          }}
          onDrop={(event, groupId) => {
            const route = readSurfaceRouteDrag(event.dataTransfer)
            const group = activeSurfaceId ? getSplitDockviewApi(activeSurfaceId)?.groups.find(group => group.id === groupId) : undefined
            if (!route || !group || !activeSurfaceId) { return }
            event.preventDefault()
            openRouteInSplit(activeSurfaceId, { route, direction: 'within', referenceGroup: group })
          }}
          renderTab={(surface, index, group) => {
            const sessionId = readChatSessionId(surface)
            return (
              <SortableSurfacePill
                key={surface.id}
                surface={surface}
                index={index}
                group={group.id}
                isActive={surface.id === group.activePaneId}
                shortcutHint={displayedSurfaces.indexOf(surface) < 9 ? displayedSurfaces.indexOf(surface) + 1 : undefined}
                showShortcutHint={showMetaTabHints}
                running={!!sessionId && (serverRunningSessionIds.has(sessionId) || locallyRunningSessionIds.has(sessionId))}
                unread={!!sessionId && unreadSessionIds.has(sessionId)}
                onActivate={handleActivate}
                onClose={handleClose}
                onHoverStart={handlePillHoverStart}
                onHoverEnd={handlePillHoverEnd}
              />
            )
          }}
        />
      )
: (
<div
  className={cn('flex items-center overflow-hidden px-0.5', className)}
  style={{ WebkitAppRegion: 'drag' } as React.CSSProperties}
  data-testid="surface-bar"
>
        {surfaces.map((surface, index) => {
          const sessionId = readChatSessionId(surface)
          return (
            <SortableSurfacePill
              key={surface.id}
              surface={surface}
              index={index}
              isActive={surface.id === activeSurfaceId}
              shortcutHint={index < 9 ? index + 1 : undefined}
              showShortcutHint={showMetaTabHints}
              running={sessionId ? serverRunningSessionIds.has(sessionId) || locallyRunningSessionIds.has(sessionId) : false}
              unread={sessionId ? unreadSessionIds.has(sessionId) : false}
              onActivate={handleActivate}
              onClose={handleClose}
              onHoverStart={handlePillHoverStart}
              onHoverEnd={handlePillHoverEnd}
            />
          )
        })}

        {!sessionScoped && (
          <button
            type="button"
            aria-label="New tab"
            onClick={() => openNewChat()}
            style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
            data-testid="surface-new-btn"
            className={cn(
              'flex size-7 shrink-0 items-center justify-center rounded-md',
              'text-muted-foreground/30 transition-colors hover:bg-foreground/4 hover:text-foreground/60',
            )}
          >
            <PlusIcon className="size-3" />
          </button>
        )}
</div>
)}
        <DragOverlay dropAnimation={null}>
          {(source) => {
            const surface = displayedSurfaces.find(s => s.id === source.id)
            if (!surface) { return null }
            return (
              <div
                className={cn(
                  'pointer-events-none mx-0.5 flex h-7.5 max-w-44 cursor-grabbing items-center justify-start gap-1.5 overflow-hidden rounded-md border border-border/50 bg-background text-[11px] font-medium opacity-90 shadow-lg',
                  surface.closable ? 'pl-3 pr-7' : 'px-3',
                )}
              >
                <span className="shrink-0">
                  <SurfaceIcon surface={surface} />
                </span>
                <span className="truncate select-none">{surface.title}</span>
              </div>
            )
          }}
        </DragOverlay>

    </DragDropProvider>
  )
})
SurfaceBarInner.displayName = 'SurfaceBarInner'
