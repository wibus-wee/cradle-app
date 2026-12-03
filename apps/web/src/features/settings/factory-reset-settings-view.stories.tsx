import type { Meta, StoryObj } from '@storybook/react-vite'

import { FactoryResetSettingsView } from './factory-reset-settings-view'

const meta = {
  title: 'Features/Settings/FactoryResetSettingsView',
  component: FactoryResetSettingsView,
  args: {
    copy: {
      label: 'Reset Cradle to factory defaults',
      description: 'Erase Cradle-owned local data and return the app to its first-run state.',
      action: 'Reset Cradle…',
      unavailable: 'Factory reset is available only when this desktop app owns the local server.',
      dialogTitle: 'Reset Cradle to factory defaults?',
      dialogDescription: 'This permanently removes the Cradle-owned data listed below from these local locations.',
      affectedTitle: 'The following data will be deleted:',
      affectedDatabase: 'Cradle database: chat history, workspace registrations, agent and provider settings, credentials, integrations, plugins, automations, preferences and diagnostics.',
      affectedFiles: 'Cradle-managed attachments, assets, artifacts, runtimes, imported sessions, Chronicle data, shared and agent-scoped skills, terminal history, logs and downloads.',
      affectedDesktop: 'Installed plugins, download records, local settings, captures and app web storage.',
      preserved: 'Project, worktree and non-skill agent workspace files are left untouched; project records and links in Cradle are removed. Provider-owned configuration, external browser profiles, exported backups and the selected data-directory location are preserved.',
      serverDataPathLabel: 'Cradle data directory',
      desktopDataPathLabel: 'Desktop app profile',
      cradleHomePathLabel: 'Cradle shared data',
      confirmationLabel: 'Type RESET to confirm',
      confirmationPlaceholder: 'RESET',
      cancel: 'Cancel',
      confirmAction: 'Erase all Cradle data',
      unknownPath: 'the Cradle data directory',
    },
    available: true,
    busy: false,
    statusMessage: null,
    serverDataPath: '/tmp/cradle-factory-reset-fixture/data',
    desktopDataPath: '/tmp/cradle-factory-reset-fixture/profile',
    homePath: '/tmp/cradle-factory-reset-fixture/home',
    onReset: () => {},
  },
} satisfies Meta<typeof FactoryResetSettingsView>

export default meta

type Story = StoryObj<typeof meta>

export const Default: Story = {}
