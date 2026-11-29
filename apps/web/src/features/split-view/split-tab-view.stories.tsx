import type { Meta, StoryObj } from '@storybook/react-vite'

import { SplitTabView } from './split-tab-view'

const meta = {
  title: 'Split view/Tab',
  component: SplitTabView,
  args: {
    surface: { id: 'usage', kind: 'usage', title: 'Usage', route: { to: '/usage' }, closable: true },
    selected: true,
    closable: true,
    groupId: 'fixture',
    onClose: () => {},
  },
  decorators: [Story => <div className="h-9 w-44 bg-sidebar p-1"><Story /></div>],
} satisfies Meta<typeof SplitTabView>

export default meta
type Story = StoryObj<typeof meta>
export const Selected: Story = {}
export const Unselected: Story = { args: { selected: false } }
export const Primary: Story = { args: { closable: false } }
export const LongTitle: Story = { args: { surface: { ...meta.args.surface, title: 'A long running agent session with a descriptive title' } } }
