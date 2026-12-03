import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { I18nProvider } from '~/i18n/client'

import type { ConnectDeviceDialogViewProps } from './connect-device-dialog-view'
import { ConnectDeviceDialogView } from './connect-device-dialog-view'

afterEach(cleanup)

const baseProps: ConnectDeviceDialogViewProps = {
  open: true,
  fabricExists: true,
  managedRelay: { relayUrl: 'http://127.0.0.1:8787', accessMode: 'network' },
  busy: false,
  connectionError: null,
  networkCode: 'inert-network-code-fixture',
  inviteCode: null,
  awaitingApproval: false,
  cancellingEnrollment: false,
  onOpenChange: vi.fn(),
  onClearConnectionError: vi.fn(),
  onStart: vi.fn(),
  onGetCode: vi.fn(),
  onSubmitCode: vi.fn(),
  onCancelEnrollment: vi.fn(),
}

function renderDialog(props: Partial<ConnectDeviceDialogViewProps> = {}, initialLocale: 'en-US' | 'zh-CN' = 'en-US') {
  return render(
    <I18nProvider initialLocale={initialLocale}>
      <ConnectDeviceDialogView {...baseProps} {...props} />
    </I18nProvider>,
  )
}

describe('connect device dialog view', () => {
  it('keeps the standard copy-and-approve flow ahead of collapsed manual entry', async () => {
    renderDialog()

    expect(await screen.findByText(/choose Join an existing network/i)).toBeTruthy()
    expect(screen.queryByTestId('connect-code-input')).toBeNull()

    fireEvent.click(screen.getByTestId('connect-manual-invite-toggle'))
    const input = await screen.findByTestId('connect-code-input')
    expect(document.activeElement).not.toBe(input)
  })

  it('shows diagnostics only after the user opens the disclosure', async () => {
    const diagnostic = 'Diagnostic fixture: request was declined.'
    renderDialog({ fabricExists: false, connectionError: diagnostic })

    expect(await screen.findByText(/We couldn’t complete this connection/i)).toBeTruthy()
    const details = screen.getByText(diagnostic).closest('details')
    expect(details?.open).toBe(false)

    fireEvent.click(screen.getByText('Diagnostic details'))
    expect(details?.open).toBe(true)
  })

  it('localizes the primary pairing steps and manual alternative in Chinese', async () => {
    renderDialog({}, 'zh-CN')

    expect(await screen.findByText(/在新电脑上选择“加入现有网络”/)).toBeTruthy()
    expect(await screen.findByText('手动输入邀请码（可选）')).toBeTruthy()
  })
})
