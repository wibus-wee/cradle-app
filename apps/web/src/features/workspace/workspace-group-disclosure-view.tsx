import {
  AlertLine as CircleAlertIcon,
  FolderLine as FolderClosedIcon,
  FolderOpenLine as FolderOpenIcon,
  LoadingLine,
  More2Line as MoreHorizontalIcon,
  PinLine as PinIcon,
} from '@mingcute/react'
import { FolderSymlink as FolderSymlinkIcon } from 'lucide-react'
import type { MouseEvent, PointerEvent, ReactNode } from 'react'
import { Fragment, useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { RepoOwnerAvatar } from '~/components/common/repo-owner-avatar'
import { Button } from '~/components/ui/button'
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from '~/components/ui/context-menu'
import {
  Menu,
  MenuItem,
  MenuPopup,
  MenuSeparator,
  MenuTrigger,
} from '~/components/ui/menu'
import type { Workspace } from '~/features/workspace/types'
import { isLocalWorkspace } from '~/features/workspace/types'
import { cn } from '~/lib/cn'

const WORKSPACE_HOVER_PREVIEW_DELAY_MS = 450
// Exit grace period (hover-intent hysteresis): absorb small pointer slips
// instead of collapsing the content out from under the user's cursor.
const WORKSPACE_HOVER_PREVIEW_EXIT_DELAY_MS = 400

export interface WorkspaceMenuAction {
  key: string
  label: string
  icon: ReactNode
  testId: string
  invoke: () => void | Promise<void>
  variant?: 'default' | 'destructive'
  separatorBefore?: boolean
}

export interface WorkspaceRepoDisplay {
  owner: string
  /** Display label, usually `owner/repo`. */
  name: string
  avatarUrl: string | null
}

export interface WorkspaceGroupDisclosureViewProps {
  workspace: Workspace
  workspacePinned: boolean
  workspaceActions: WorkspaceMenuAction[]
  expanded: boolean
  runningSessionCount: number
  /** Git origin display (owner avatar + `owner/repo`); replaces the folder icon. */
  repo?: WorkspaceRepoDisplay | null
  overlays: ReactNode
  children: ReactNode
  onToggleExpanded: () => void
  onOpenWorkspace: () => void
}

function renderWorkspaceMenuActions(
  actions: WorkspaceMenuAction[],
  surface: 'button' | 'context',
) {
  return actions.map((action) => {
    const content = (
      <>
        {action.icon}
        {action.label}
      </>
    )

    if (surface === 'context') {
      return (
        <Fragment key={action.key}>
          {action.separatorBefore ? <ContextMenuSeparator /> : null}
          <ContextMenuItem
            variant={action.variant}
            onSelect={() => {
              void action.invoke()
            }}
            data-testid={`${action.testId}-context`}
          >
            {content}
          </ContextMenuItem>
        </Fragment>
      )
    }

    return (
      <Fragment key={action.key}>
        {action.separatorBefore ? <MenuSeparator /> : null}
        <MenuItem
          variant={action.variant}
          onClick={() => {
            void action.invoke()
          }}
          data-testid={action.testId}
        >
          {content}
        </MenuItem>
      </Fragment>
    )
  })
}

export function WorkspaceGroupDisclosureView({
  workspace,
  workspacePinned,
  workspaceActions,
  expanded,
  runningSessionCount,
  repo = null,
  overlays,
  children,
  onToggleExpanded,
  onOpenWorkspace,
}: WorkspaceGroupDisclosureViewProps) {
  const { t } = useTranslation('workspace')
  const [hoverPreview, setHoverPreview] = useState(false)
  const hoverPreviewTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const hoverExitTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  // Once the pointer has moved into the expanded content, the user is
  // reading or interacting with it; the preview must not auto-collapse.
  const hoverEngagedRef = useRef(false)

  const clearHoverPreviewTimeout = useCallback(() => {
    if (hoverPreviewTimeoutRef.current !== null) {
      clearTimeout(hoverPreviewTimeoutRef.current)
      hoverPreviewTimeoutRef.current = null
    }

    if (hoverExitTimeoutRef.current !== null) {
      clearTimeout(hoverExitTimeoutRef.current)
      hoverExitTimeoutRef.current = null
    }
  }, [])

  useEffect(() => {
    if (expanded) {
      clearHoverPreviewTimeout()
      setHoverPreview(false)
    }

    return clearHoverPreviewTimeout
  }, [clearHoverPreviewTimeout, expanded])

  const handlePointerEnter = (event: PointerEvent<HTMLDivElement>) => {
    if (event.pointerType !== 'mouse') {
      return
    }

    if (hoverExitTimeoutRef.current !== null) {
      clearTimeout(hoverExitTimeoutRef.current)
      hoverExitTimeoutRef.current = null
    }

    if (expanded || hoverPreview) {
      return
    }

    if (hoverPreviewTimeoutRef.current !== null) {
      return
    }

    clearHoverPreviewTimeout()
    hoverPreviewTimeoutRef.current = setTimeout(() => {
      hoverPreviewTimeoutRef.current = null
      hoverEngagedRef.current = false
      setHoverPreview(true)
    }, WORKSPACE_HOVER_PREVIEW_DELAY_MS)
  }

  const handlePointerLeave = (event: PointerEvent<HTMLDivElement>) => {
    if (event.pointerType !== 'mouse') {
      return
    }

    if (hoverPreviewTimeoutRef.current !== null) {
      clearHoverPreviewTimeout()
      return
    }

    if (!hoverPreview) {
      return
    }

    hoverExitTimeoutRef.current = setTimeout(() => {
      hoverExitTimeoutRef.current = null
      if (!hoverEngagedRef.current) {
        setHoverPreview(false)
      }
    }, WORKSPACE_HOVER_PREVIEW_EXIT_DELAY_MS)
  }

  const handleChildrenPointerEnter = (event: PointerEvent<HTMLDivElement>) => {
    if (event.pointerType === 'mouse' && hoverPreview) {
      hoverEngagedRef.current = true
    }
  }

  const toggleExpanded = (event: MouseEvent<HTMLButtonElement>) => {
    event.preventDefault()
    event.stopPropagation()
    onToggleExpanded()
  }

  const visibleExpanded = expanded || hoverPreview

  const headerContent = (
    <div className="group flex min-w-0 items-center gap-2 rounded-lg px-2.5 py-1.5 hover:bg-accent/50">
      <button
        type="button"
        onClick={toggleExpanded}
        onPointerDown={event => event.stopPropagation()}
        aria-label={t('workspace.aria.toggleExpanded')}
        aria-expanded={visibleExpanded}
        className="-ml-1 flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground/70 hover:bg-fill/70 hover:text-sidebar-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
        data-testid={`workspace-toggle-${workspace.id}`}
      >
        {repo
          ? (
              <RepoOwnerAvatar
                owner={repo.owner}
                avatarUrl={repo.avatarUrl}
                className="size-3.5"
              />
            )
          : isLocalWorkspace(workspace)
            ? visibleExpanded
              ? <FolderOpenIcon className="size-3.5" aria-hidden="true" />
              : <FolderClosedIcon className="size-3.5" aria-hidden="true" />
            : <FolderSymlinkIcon className="size-3.5" aria-hidden="true" />}
      </button>

      <button
        type="button"
        onClick={onOpenWorkspace}
        data-testid={`workspace-open-${workspace.id}`}
        className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
      >
        {workspacePinned
          ? (
              <PinIcon
                className="size-3 shrink-0 !text-primary/60"
                aria-label={t('workspace.aria.pinned')}
                data-testid={`workspace-pin-indicator-${workspace.id}`}
              />
            )
          : null}
        <span className="truncate text-xs font-medium text-sidebar-foreground/80">
          {repo ? repo.name : workspace.name}
        </span>
        {workspace.availability === 'missing'
          ? (
              <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-destructive/10 px-1.5 py-0.5 text-[9px] font-medium text-destructive">
                <CircleAlertIcon className="size-2.5" aria-hidden="true" />
                {t('workspace.state.missing')}
              </span>
            )
          : null}
      </button>

      {!visibleExpanded && runningSessionCount > 0
        ? (
            <span
              className="flex shrink-0 items-center gap-1 rounded-full bg-fill/70 px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground tabular-nums"
              aria-label={t('workspace.aria.runningSessions', { count: runningSessionCount })}
              role="status"
              data-testid={`workspace-running-badge-${workspace.id}`}
            >
              <LoadingLine
                className="size-2.5 animate-spin motion-reduce:animate-none"
                aria-hidden="true"
              />
              {runningSessionCount}
            </span>
          )
        : null}

      <Menu>
        <MenuTrigger
          render={(
            <Button
              variant="ghost"
              size="icon-xs"
              className="-mr-1 opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 focus-visible:opacity-100"
              onClick={event => event.stopPropagation()}
              aria-label={t('workspace.aria.menu')}
              data-testid={`workspace-menu-trigger-${workspace.id}`}
            />
          )}
        >
          <MoreHorizontalIcon />
        </MenuTrigger>
        <MenuPopup align="start" side="bottom" sideOffset={4}>
          {renderWorkspaceMenuActions(workspaceActions, 'button')}
        </MenuPopup>
      </Menu>
    </div>
  )

  return (
    <div
      className="flex min-w-0 flex-col"
      onPointerEnter={handlePointerEnter}
      onPointerLeave={handlePointerLeave}
      data-testid={`workspace-group-${workspace.id}`}
      data-workspace-pinned={workspacePinned ? 'true' : 'false'}
      data-workspace-hover-preview={hoverPreview ? 'true' : 'false'}
    >
      <ContextMenu>
        <ContextMenuTrigger asChild>{headerContent}</ContextMenuTrigger>
        <ContextMenuContent className="w-48">
          {renderWorkspaceMenuActions(workspaceActions, 'context')}
        </ContextMenuContent>
      </ContextMenu>
      {overlays}
      {visibleExpanded
        ? (
            <div
              className={cn(
                hoverPreview && 'motion-safe:animate-in motion-safe:fade-in-0 motion-safe:slide-in-from-top-1 motion-safe:duration-150',
              )}
              onPointerEnter={handleChildrenPointerEnter}
            >
              {children}
            </div>
          )
        : null}
    </div>
  )
}
