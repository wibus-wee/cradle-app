import type { DockviewApi } from 'dockview-react'

/** Capture before an intentional split/move, never during live sash resizing. */
export function captureSplitLayout(api: DockviewApi): Map<HTMLElement, DOMRect> {
  return new Map(api.groups.map(group => [group.element, group.element.getBoundingClientRect()]))
}

/** FLIP the existing groups into their new slots without changing Dockview's geometry. */
export function animateSplitLayout(api: DockviewApi, before: Map<HTMLElement, DOMRect>): void {
  if (globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches) { return }
  requestAnimationFrame(() => {
    for (const group of api.groups) {
      const element = group.element
      if (!element.animate) { continue }
      const previous = before.get(element)
      const next = element.getBoundingClientRect()
      if (!previous || !next.width || !next.height) {
        element.animate([{ opacity: 0, transform: 'translateY(4px)' }, { opacity: 1, transform: 'none' }], { duration: 200, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' })
        continue
      }
      element.animate([
        { transformOrigin: 'top left', transform: `translate(${previous.left - next.left}px, ${previous.top - next.top}px) scale(${previous.width / next.width}, ${previous.height / next.height})` },
        { transformOrigin: 'top left', transform: 'none' },
      ], { duration: 220, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' })
    }
  })
}
