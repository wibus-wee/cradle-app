import type { Meta, StoryObj } from '@storybook/react-vite'
import { fn } from 'storybook/test'

import { workspaceProjectPromptFixtures } from './fixtures/workspace-project-state'
import { WorkspaceProjectTransitionDialogView } from './workspace-project-transition-dialog-view'

const meta = {
  title: 'App/Workspace/Project Identity Transition',
  component: WorkspaceProjectTransitionDialogView,
  args: {
    prompt: workspaceProjectPromptFixtures.sameProject,
    busy: false,
    onOpenChange: fn(),
    onAddAsWorkspace: fn(async () => {}),
    onOpenExistingWorkspace: fn(),
  },
} satisfies Meta<typeof WorkspaceProjectTransitionDialogView>

export default meta
type Story = StoryObj<typeof meta>

export const SameRepositoryOnLocalAndRemote: Story = {}

export const AlreadyMountedAtThisPath: Story = {
  args: {
    prompt: workspaceProjectPromptFixtures.alreadyMounted,
  },
}
