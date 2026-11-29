import type { Meta, StoryObj } from '@storybook/react-vite'

import { cn } from '~/lib/cn'
import { SurfaceIcon } from '~/navigation/surface-icon'

import { SplitSurfaceBarView } from './split-surface-bar-view'

const meta = {
  title: 'Navigation/Split surface bar',
  component: SplitSurfaceBarView,
  decorators: [Story => <div className="h-10 w-full bg-sidebar"><Story /></div>],
  args: {
    groups: [
      {
        id: 'left',
        paneIds: ['home', 'new-chat'],
        activePaneId: 'home',
        focused: true,
        left: 0,
        width: 500,
        tabs: [
          { id: 'home', kind: 'home', title: 'Home', route: { to: '/' }, closable: false, order: 0 },
          { id: 'new-chat', kind: 'new-chat', title: 'New chat', route: { to: '/chat/new' }, closable: true, order: 1 },
        ],
      },
      {
        id: 'right',
        paneIds: ['usage', 'automation'],
        activePaneId: 'usage',
        focused: false,
        left: 500,
        width: 500,
        tabs: [
          { id: 'usage', kind: 'usage', title: 'Usage', route: { to: '/usage' }, closable: true, order: 2 },
          { id: 'automation', kind: 'automation', title: 'Automations', route: { to: '/automation' }, closable: true, order: 3 },
        ],
      },
    ],
    renderTab: (surface, _index, group) => (
      <div role="tab" aria-selected={surface.id === group.activePaneId} className={cn('mx-0.5 flex h-7.5 min-w-8 max-w-44 flex-1 items-center gap-1.5 rounded-md bg-background px-3 text-[11px] font-medium', surface.id === group.activePaneId ? 'text-foreground shadow-xs' : 'text-muted-foreground opacity-70')}>
        <SurfaceIcon surface={surface} />
        <span className="truncate">{surface.title}</span>
      </div>
    ),
    onNewTab: () => {},
    onDragOver: () => {},
    onDrop: () => {},
  },
} satisfies Meta<typeof SplitSurfaceBarView>

export default meta
type Story = StoryObj<typeof meta>
export const TwoGroups: Story = {}
export const StackedPanes: Story = {
  args: {
    groups: [
      meta.args.groups[0],
      { ...meta.args.groups[1], paneIds: ['usage'], tabs: [meta.args.groups[1].tabs[0]] },
      { ...meta.args.groups[1], id: 'right-below', paneIds: ['automation'], activePaneId: 'automation', tabs: [meta.args.groups[1].tabs[1]] },
    ],
  },
}
export const Narrow: Story = { decorators: [Story => <div className="w-80"><Story /></div>] }
