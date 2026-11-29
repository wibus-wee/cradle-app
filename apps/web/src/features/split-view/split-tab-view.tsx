import { CloseLine as CloseIcon } from '@mingcute/react'
import { motion, useReducedMotion } from 'motion/react'

import { cn } from '~/lib/utils'
import { SurfaceIcon } from '~/navigation/surface-icon'
import type { SurfaceDraft } from '~/navigation/surface-identity'

export interface SplitTabViewProps {
  surface: SurfaceDraft
  selected: boolean
  closable: boolean
  groupId: string
  onClose: () => void
}

/** Fixture-driven tab chrome; Dockview owns selection, keyboard focus and dragging. */
export function SplitTabView({ surface, selected, closable, groupId, onClose }: SplitTabViewProps) {
  const reducedMotion = useReducedMotion()
  return (
    <div className="group relative flex h-full min-w-0 items-center gap-1.5 px-3 text-[11px]" title={surface.title}>
      {selected && (
        <motion.span
          layoutId={`split-tab-selection:${groupId}`}
          className="absolute inset-0 rounded-md bg-background shadow-xs"
          transition={reducedMotion ? { duration: 0 } : { type: 'spring', stiffness: 600, damping: 40 }}
        />
      )}
      <span className="relative flex min-w-0 flex-1 items-center gap-1.5">
        <SurfaceIcon surface={surface} />
        <span className="truncate select-none">{surface.title}</span>
      </span>
      {closable && (
        <button
          type="button"
          aria-label={`Close ${surface.title}`}
          className={cn('relative flex size-5 shrink-0 items-center justify-center rounded-sm text-muted-foreground transition-colors hover:bg-accent hover:text-foreground', !selected && 'opacity-0 group-hover:opacity-100 focus-visible:opacity-100')}
          onPointerDown={event => event.stopPropagation()}
          onClick={(event) => { event.stopPropagation(); onClose() }}
        >
          <CloseIcon className="size-3" />
        </button>
      )}
    </div>
  )
}
