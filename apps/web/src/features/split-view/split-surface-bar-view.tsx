import { PlusLine as PlusIcon } from '@mingcute/react'
import { motion, useReducedMotion } from 'motion/react'
import type { DragEvent, ReactNode } from 'react'
import { Fragment, useLayoutEffect, useRef, useState } from 'react'

import { cn } from '~/lib/cn'
import type { AppSurface } from '~/navigation/surface-identity'

import type { SplitTabGroup } from './runtime/split-dockview-registry'

export interface SplitSurfaceBarGroup extends SplitTabGroup {
  tabs: AppSurface[]
}

export interface SplitSurfaceBarViewProps {
  groups: SplitSurfaceBarGroup[]
  className?: string
  renderTab: (surface: AppSurface, index: number, group: SplitSurfaceBarGroup) => ReactNode
  onNewTab: (groupId: string) => void
  onDragOver: (event: DragEvent, groupId: string) => void
  onDrop: (event: DragEvent, groupId: string) => void
}

/** The original window tab row, partitioned by short, centered separators. */
export function SplitSurfaceBarView({ groups, className, renderTab, onNewTab, onDragOver, onDrop }: SplitSurfaceBarViewProps) {
  const reducedMotion = useReducedMotion()
  const barRef = useRef<HTMLDivElement>(null)
  const [bounds, setBounds] = useState({ left: 0, width: 0 })
  const columnLefts = [...new Set(groups.map(group => group.left))].sort((a, b) => a - b)

  useLayoutEffect(() => {
    const element = barRef.current
    if (!element) { return }
    const measure = () => {
      const { left, width } = element.getBoundingClientRect()
      setBounds(previous => previous.left === left && previous.width === width ? previous : { left, width })
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [groups])

  return (
    <div ref={barRef} className={cn('relative h-full min-w-0 overflow-hidden', className)} data-testid="surface-bar">
      {groups.map((group, index) => {
        // The header has leading/trailing window controls; scaling its usable
        // width by pane ratios shifts every divider. Intersect viewport bounds
        // instead, keeping the short line on the actual content boundary.
        const columnIndex = columnLefts.indexOf(group.left)
        const columnGroups = groups.filter(candidate => candidate.left === group.left)
        const slotIndex = columnGroups.indexOf(group)
        const columnLeft = Math.max(0, group.left - bounds.left)
        const columnRight = Math.min(bounds.width, (
          columnLefts[columnIndex + 1] ?? Math.max(...columnGroups.map(candidate => candidate.left + candidate.width))
        ) - bounds.left)
        // Above/below panes share their column's one-row header space. They
        // must not overlay each other or create fake content-column dividers.
        const width = Math.max(0, columnRight - columnLeft) / columnGroups.length
        const left = columnLeft + width * slotIndex
        return (
          <Fragment key={group.id}>
            <motion.div
              initial={{ opacity: reducedMotion ? 1 : 0 }}
              animate={{ opacity: 1 }}
              transition={{ type: 'spring', stiffness: 600, damping: 40 }}
              style={{ left, width }}
              className="absolute inset-y-0 flex min-w-0 items-center overflow-hidden px-1"
              data-split-tab-group={group.id}
              onDragOver={event => onDragOver(event, group.id)}
              onDrop={event => onDrop(event, group.id)}
            >
              <div className="flex min-w-0 flex-1 items-center overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden" role="tablist" aria-label={`Pane ${index + 1}`}>
                {group.tabs.map((surface, tabIndex) => renderTab(surface, tabIndex, group))}
              </div>
              <button
                type="button"
                aria-label="New tab in pane"
                title="New tab in pane"
                className="flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground/30 transition-colors hover:bg-foreground/4 hover:text-foreground/60"
                style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
                onClick={() => onNewTab(group.id)}
              >
                <PlusIcon className="size-3" />
              </button>
            </motion.div>
            {columnIndex > 0 && slotIndex === 0 && (
              <span
                aria-hidden="true"
                className="pointer-events-none absolute top-1/2 h-4 w-px -translate-y-1/2 rounded-full bg-foreground/15"
                style={{ left: group.left - bounds.left }}
                data-testid="split-tab-separator"
              />
            )}
          </Fragment>
        )
      })}
    </div>
  )
}
