import { useTranslation } from 'react-i18next'

import { Button } from '~/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '~/components/ui/dialog'
import { repoOriginDisplayLabel } from '~/lib/repo-identity'

import { isLocalWorkspace } from './types'
import type { WorkspaceProjectPrompt } from './workspace-add-state-machine'

export interface WorkspaceProjectTransitionDialogViewProps {
  prompt: WorkspaceProjectPrompt | null
  busy: boolean
  onOpenChange: (open: boolean) => void
  onAddAsWorkspace: () => Promise<void>
  onOpenExistingWorkspace: (workspaceId: string) => void
}

export function WorkspaceProjectTransitionDialogView({
  prompt,
  busy,
  onOpenChange,
  onAddAsWorkspace,
  onOpenExistingWorkspace,
}: WorkspaceProjectTransitionDialogViewProps) {
  const { t } = useTranslation('workspace')
  const isExistingProject = prompt?.kind === 'existing-project'
  const originLabel = prompt?.kind === 'existing-project'
    ? repoOriginDisplayLabel(prompt.originUrl)
    : null

  return (
    <Dialog open={prompt !== null} onOpenChange={onOpenChange}>
      <DialogContent data-testid="workspace-project-transition-dialog" className="sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>
            {isExistingProject
              ? t('workspace.dialog.projectAlreadyKnownTitle')
              : t('workspace.dialog.workspaceAlreadyMountedTitle')}
          </DialogTitle>
          <DialogDescription>
            {isExistingProject
              ? t('workspace.dialog.projectAlreadyKnownDescription')
              : t('workspace.dialog.workspaceAlreadyMountedDescription')}
          </DialogDescription>
        </DialogHeader>

        {prompt?.kind === 'existing-project'
          ? (
              <div className="grid gap-3">
                <div className="grid gap-1 rounded-lg bg-muted/40 p-3">
                  <span className="text-xs font-medium text-muted-foreground">
                    {t('workspace.dialog.projectOriginLabel')}
                  </span>
                  <span className="break-all font-mono text-xs">
                    {originLabel ?? t('workspace.dialog.projectOriginUnavailable')}
                  </span>
                </div>
                <div className="grid gap-2">
                  <span className="text-xs font-medium text-muted-foreground">
                    {t('workspace.dialog.projectLocationsLabel')}
                  </span>
                  <ul className="grid gap-1.5">
                    {prompt.workspaces.map(workspace => (
                      <li
                        key={workspace.id}
                        className="grid min-w-0 gap-1 rounded-lg border px-3 py-2"
                      >
                        <span className="text-sm font-medium">
                          {isLocalWorkspace(workspace)
                            ? t('workspace.dialog.projectThisDevice')
                            : t('workspace.dialog.projectRemoteDevice', { nodeId: workspace.locator.nodeId })}
                          {' · '}
                          {workspace.name}
                        </span>
                        <span className="break-all font-mono text-xs text-muted-foreground">
                          {workspace.locator.path}
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>
              </div>
            )
          : prompt?.kind === 'already-mounted'
            ? (
                <div className="grid gap-1 rounded-lg bg-muted/40 p-3">
                  <span className="text-xs font-medium text-muted-foreground">
                    {t('workspace.dialog.projectThisDevice')}
                  </span>
                  <span className="break-all font-mono text-xs">{prompt.path}</span>
                </div>
              )
            : null}

        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            disabled={busy}
            onClick={() => onOpenChange(false)}
          >
            {t('workspace.dialog.cancel')}
          </Button>
          {prompt?.kind === 'existing-project'
            ? (
                <Button
                  type="button"
                  disabled={busy}
                  onClick={() => void onAddAsWorkspace()}
                >
                  {t('workspace.dialog.projectAddLocation')}
                </Button>
              )
            : prompt?.kind === 'already-mounted'
              ? (
                  <Button
                    type="button"
                    disabled={busy}
                    onClick={() => onOpenExistingWorkspace(prompt.workspaceId)}
                  >
                    {t('workspace.dialog.workspaceOpenExisting')}
                  </Button>
                )
              : null}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
