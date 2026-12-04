import {
  ComputerLine as ComputerIcon,
} from '@mingcute/react'

import { Button } from '~/components/ui/button'
import { Menu, MenuGroup, MenuGroupLabel, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from '~/components/ui/menu'

import type { NewChatMachineOption } from './new-chat-selection-model'

export interface NewChatMachineSelectorViewProps {
  options: NewChatMachineOption[]
  selectedWorkspaceId: string | null
  groupLabel: string
  fallbackLabel: string
  onSelectWorkspaceReplica: (workspaceId: string) => void
}

/**
 * Props-only machine picker used by the New Chat composer context bar, shown
 * next to the workspace selector when the selected repository has several
 * workspace locations, including multiple locations on one machine.
 */
export function NewChatMachineSelectorView({
  options,
  selectedWorkspaceId,
  groupLabel,
  fallbackLabel,
  onSelectWorkspaceReplica,
}: NewChatMachineSelectorViewProps) {
  const selected = options.find(option => option.workspaceId === selectedWorkspaceId) ?? null

  return (
    <Menu>
      <MenuTrigger
        render={<Button variant="ghost" size="xs" className="text-foreground hover:text-foreground" />}
        data-testid="new-chat-machine-selector"
      >
        <ComputerIcon className="size-3 shrink-0" aria-hidden="true" />
        <span className="max-w-24 truncate">{selected?.label ?? fallbackLabel}</span>
      </MenuTrigger>
      <MenuPopup>
        <MenuGroup>
          <MenuGroupLabel>{groupLabel}</MenuGroupLabel>
          <MenuSeparator />
          {options.map(option => (
            <MenuItem
              key={option.workspaceId}
              onClick={() => onSelectWorkspaceReplica(option.workspaceId)}
              data-testid={`new-chat-machine-option-${option.workspaceId}`}
            >
              <ComputerIcon className="size-3" aria-hidden="true" />
              <span className="flex-1">{option.label}</span>
            </MenuItem>
          ))}
        </MenuGroup>
      </MenuPopup>
    </Menu>
  )
}
