import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { CreateBoardDialog } from './kanban-sidebar'

const hoisted = vi.hoisted(() => ({
  workspaces: [] as Array<{ id: string, name: string }>,
  ready: true,
  createBoard: vi.fn(),
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}))

vi.mock('~/features/workspace/use-workspace', () => ({
  useWorkspaces: () => ({ workspaces: hoisted.workspaces, loading: !hoisted.ready, ready: hoisted.ready }),
}))

vi.mock('./use-kanban', () => ({
  useAllBoards: () => ({ data: [], isSuccess: true }),
  useCreateBoard: () => ({ mutate: hoisted.createBoard, isPending: false }),
  useDeleteBoard: () => ({ mutate: vi.fn() }),
  useUpdateBoard: () => ({ mutate: vi.fn() }),
}))

afterEach(() => {
  cleanup()
  hoisted.workspaces = []
  hoisted.ready = true
  hoisted.createBoard.mockReset()
})

function dialog() {
  return (
    <CreateBoardDialog
      open
      onOpenChange={() => {}}
      onCreated={() => {}}
    />
  )
}

function submitBoard(name: string): void {
  const input = screen.getByTestId('kanban-new-board-input')
  fireEvent.change(input, { target: { value: name } })
  fireEvent.keyDown(input, { key: 'Enter' })
}

describe('kanban create board dialog', () => {
  it('creates the board in a workspace that still exists after the previously picked one was removed', () => {
    hoisted.workspaces = [
      { id: 'ws-a', name: 'Workspace A' },
      { id: 'ws-b', name: 'Workspace B' },
      { id: 'ws-c', name: 'Workspace C' },
    ]
    const { rerender } = render(dialog())
    submitBoard('First board')
    expect(hoisted.createBoard).toHaveBeenCalledWith(
      { workspaceId: 'ws-a', name: 'First board' },
      expect.anything(),
    )

    rerender(
      <CreateBoardDialog open={false} onOpenChange={() => {}} onCreated={() => {}} />,
    )
    hoisted.workspaces = [
      { id: 'ws-b', name: 'Workspace B' },
      { id: 'ws-c', name: 'Workspace C' },
    ]
    rerender(dialog())
    submitBoard('Second board')

    expect(hoisted.createBoard).toHaveBeenLastCalledWith(
      { workspaceId: 'ws-b', name: 'Second board' },
      expect.anything(),
    )
  })

  it('opens the form only after the workspace list has loaded', () => {
    hoisted.ready = false
    hoisted.workspaces = []
    const { rerender } = render(dialog())
    expect(screen.queryByTestId('kanban-new-board-input')).toBeNull()

    hoisted.ready = true
    hoisted.workspaces = [{ id: 'ws-a', name: 'Workspace A' }]
    rerender(dialog())
    submitBoard('Late workspace board')

    expect(hoisted.createBoard).toHaveBeenCalledWith(
      { workspaceId: 'ws-a', name: 'Late workspace board' },
      expect.anything(),
    )
  })
})
