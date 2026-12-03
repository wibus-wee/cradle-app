import type { Meta, StoryObj } from '@storybook/react-vite'
import { fn } from 'storybook/test'

import { ConnectDeviceDialogView } from './connect-device-dialog-view'

const meta = {
  title: 'App/Nodes/Connect Device Dialog',
  component: ConnectDeviceDialogView,
  args: {
    open: true,
    busy: false,
    managedRelay: { relayUrl: 'http://192.168.1.20:8787', accessMode: 'network' },
    networkCode: null,
    inviteCode: null,
    awaitingApproval: false,
    cancellingEnrollment: false,
    connectionError: null,
    onOpenChange: fn(),
    onStart: fn(),
    onGetCode: fn(),
    onSubmitCode: fn(),
    onCancelEnrollment: fn(),
    onClearConnectionError: fn(),
  },
} satisfies Meta<typeof ConnectDeviceDialogView>

export default meta
type Story = StoryObj<typeof meta>

/** No network yet: two plain-language choices. */
export const Choose: Story = {
  args: { fabricExists: false },
}

/** Network exists: show my network code and accept another computer's invite. */
export const AddComputer: Story = {
  args: {
    fabricExists: true,
    networkCode: 'inert-network-code-fixture',
  },
}

/** This device generated its invite code and is waiting for approval. */
export const WaitingForApproval: Story = {
  args: {
    fabricExists: false,
    inviteCode: 'inert-invite-code-fixture',
    awaitingApproval: true,
  },
}

export const ConnectionFailure: Story = {
  args: {
    connectionError: 'Diagnostic fixture: the request could not be completed.',
    fabricExists: false,
  },
}
