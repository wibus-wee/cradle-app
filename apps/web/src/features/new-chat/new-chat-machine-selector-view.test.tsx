// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { Workspace } from '~/features/workspace/types'

import { NewChatMachineSelectorView } from './new-chat-machine-selector-view'
import { buildNewChatMachineOptions, formatNewChatRepoOptionName } from './new-chat-selection-model'

afterEach(cleanup)

describe('new Chat workspace location selection', () => {
  it('selects a same-Node replica by workspace ID and shows its distinct path', () => {
    const options = buildNewChatMachineOptions([
      { id: 'primary', name: 'Cradle App', locator: { nodeId: 'local', path: '/Users/me/code/cradle-app' } },
      { id: 'secondary', name: 'Cradle App', locator: { nodeId: 'local', path: '/Users/me/worktrees/cradle-app' } },
    ] satisfies Pick<Workspace, 'id' | 'name' | 'locator'>[], 'This device', nodeId => nodeId)
    const onSelectWorkspaceReplica = vi.fn()

    render(
      <NewChatMachineSelectorView
        options={options}
        selectedWorkspaceId="primary"
        groupLabel="Workspace location"
        fallbackLabel="This device"
        onSelectWorkspaceReplica={onSelectWorkspaceReplica}
      />,
    )

    fireEvent.click(screen.getByTestId('new-chat-machine-selector'))
    fireEvent.click(screen.getByTestId('new-chat-machine-option-secondary'))

    expect(options.map(option => option.label)).toEqual([
      'This device · Cradle App · /Users/me/code/cradle-app',
      'This device · Cradle App · /Users/me/worktrees/cradle-app',
    ])
    expect(onSelectWorkspaceReplica).toHaveBeenCalledWith('secondary')
  })

  it('qualifies node-scoped alias projects while leaving cross-node origin labels unchanged', () => {
    expect(formatNewChatRepoOptionName('team/app', 'node-origin:local:code/team/app', 'This device'))
      .toBe('team/app (This device)')
    expect(formatNewChatRepoOptionName('team/app', 'node-origin:macbook:code/team/app', 'MacBook'))
      .toBe('team/app (MacBook)')
    expect(formatNewChatRepoOptionName('team/app', 'origin:github.com/team/app', 'MacBook'))
      .toBe('team/app')
  })
})
