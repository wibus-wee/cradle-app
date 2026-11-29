import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { FactoryResetSettingsViewCopy } from './factory-reset-settings-view'
import { FactoryResetSettingsView } from './factory-reset-settings-view'

const copy = {
  label: 'Factory reset',
  description: 'Erase Cradle-owned data.',
  action: 'Reset Cradle',
  unavailable: 'Only available for a local Cradle server.',
  dialogTitle: 'Reset Cradle to factory defaults?',
  dialogDescription: 'This removes the listed Cradle-owned data.',
  affectedTitle: 'The following data will be deleted:',
  affectedDatabase: 'Database, chat history, workspace registrations, settings and credentials.',
  affectedFiles: 'Cradle-managed attachments, artifacts, runtimes, logs and downloads.',
  affectedDesktop: 'Installed plugins, local settings and app web storage.',
  preserved: 'Project files and worktrees remain in place.',
  serverDataPathLabel: 'Cradle data directory',
  desktopDataPathLabel: 'Desktop app profile',
  cradleHomePathLabel: 'Cradle shared data',
  confirmationLabel: 'Type RESET to confirm',
  confirmationPlaceholder: 'RESET',
  cancel: 'Cancel',
  confirmAction: 'Erase all Cradle data',
  unknownPath: 'the Cradle data directory',
} satisfies FactoryResetSettingsViewCopy

afterEach(cleanup)

describe('factoryResetSettingsView', () => {
  it('discloses affected and preserved data before requiring typed confirmation', () => {
    const onReset = vi.fn()
    render(
      <FactoryResetSettingsView
        copy={copy}
        available
        busy={false}
        statusMessage={null}
        serverDataPath="/tmp/cradle-fixture/data"
        desktopDataPath="/tmp/cradle-fixture/app"
        homePath="/tmp/cradle-fixture/home"
        onReset={onReset}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: 'Reset Cradle' }))

    expect(screen.getByText('Project files and worktrees remain in place.')).toBeTruthy()
    expect(screen.getByText('Cradle data directory: /tmp/cradle-fixture/data')).toBeTruthy()
    const confirm = screen.getByRole('button', { name: 'Erase all Cradle data' })
    expect((confirm as HTMLButtonElement).disabled).toBe(true)
    fireEvent.change(screen.getByLabelText('Type RESET to confirm'), { target: { value: 'reset' } })
    expect((confirm as HTMLButtonElement).disabled).toBe(true)
    fireEvent.change(screen.getByLabelText('Type RESET to confirm'), { target: { value: 'RESET' } })
    expect((confirm as HTMLButtonElement).disabled).toBe(false)

    fireEvent.click(confirm)

    expect(onReset).toHaveBeenCalledOnce()
    expect(onReset).toHaveBeenCalledWith('RESET')
  })

  it('does not reset when the confirmation dialog is cancelled', () => {
    const onReset = vi.fn()
    render(
      <FactoryResetSettingsView
        copy={copy}
        available
        busy={false}
        statusMessage={null}
        serverDataPath="/tmp/cradle-fixture/data"
        desktopDataPath="/tmp/cradle-fixture/app"
        homePath="/tmp/cradle-fixture/home"
        onReset={onReset}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: 'Reset Cradle' }))
    fireEvent.change(screen.getByLabelText('Type RESET to confirm'), { target: { value: 'RESET' } })
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))

    expect(onReset).not.toHaveBeenCalled()
  })

  it('does not expose reset for an unmanaged server', () => {
    render(
      <FactoryResetSettingsView
        copy={copy}
        available={false}
        busy={false}
        statusMessage={null}
        serverDataPath="/tmp/cradle-fixture/data"
        desktopDataPath="/tmp/cradle-fixture/app"
        homePath="/tmp/cradle-fixture/home"
        onReset={vi.fn()}
      />,
    )

    expect((screen.getByRole('button', { name: 'Reset Cradle' }) as HTMLButtonElement).disabled).toBe(true)
    expect(screen.getByText('Only available for a local Cradle server.')).toBeTruthy()
  })
})
