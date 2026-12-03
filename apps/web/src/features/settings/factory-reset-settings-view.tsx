import { WarningLine as WarningIcon } from '@mingcute/react'
import { useState } from 'react'

import { Alert, AlertDescription } from '~/components/ui/alert'
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from '~/components/ui/alert-dialog'
import { Button } from '~/components/ui/button'
import { Input } from '~/components/ui/input'
import { Spinner } from '~/components/ui/spinner'

import { SettingsGroup } from './settings-container'
import { SettingsRow } from './settings-row'

export interface FactoryResetSettingsViewCopy {
  label: string
  description: string
  action: string
  unavailable: string
  dialogTitle: string
  dialogDescription: string
  affectedTitle: string
  affectedDatabase: string
  affectedFiles: string
  affectedDesktop: string
  preserved: string
  serverDataPathLabel: string
  desktopDataPathLabel: string
  cradleHomePathLabel: string
  confirmationLabel: string
  confirmationPlaceholder: string
  cancel: string
  confirmAction: string
  unknownPath: string
}

interface FactoryResetSettingsViewProps {
  copy: FactoryResetSettingsViewCopy
  available: boolean
  busy: boolean
  statusMessage: string | null
  serverDataPath: string | null
  desktopDataPath: string | null
  homePath: string | null
  onReset: (confirmation: 'RESET') => void
}

export function FactoryResetSettingsView({
  copy,
  available,
  busy,
  statusMessage,
  serverDataPath,
  desktopDataPath,
  homePath,
  onReset,
}: FactoryResetSettingsViewProps) {
  const [dialogOpen, setDialogOpen] = useState(false)
  const [confirmation, setConfirmation] = useState('')

  const setOpen = (open: boolean) => {
    setDialogOpen(open)
    if (!open) {
      setConfirmation('')
    }
  }

  return (
    <>
      <SettingsGroup>
        <SettingsRow label={copy.label} description={copy.description}>
          <Button
            type="button"
            size="sm"
            variant="destructive"
            disabled={!available || busy}
            onClick={() => setOpen(true)}
          >
            {busy && <Spinner className="size-3.5" />}
            {copy.action}
          </Button>
        </SettingsRow>

        {!available && (
          <Alert variant="warning">
            <WarningIcon className="size-4" aria-hidden="true" />
            <AlertDescription>{copy.unavailable}</AlertDescription>
          </Alert>
        )}

        {statusMessage && (
          <p className="text-[12px] text-muted-foreground" role="status">
            {statusMessage}
          </p>
        )}
      </SettingsGroup>

      <AlertDialog open={dialogOpen} onOpenChange={setOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{copy.dialogTitle}</AlertDialogTitle>
            <AlertDialogDescription>{copy.dialogDescription}</AlertDialogDescription>
          </AlertDialogHeader>

          <div className="space-y-3 text-sm">
            <p className="font-medium">{copy.affectedTitle}</p>
            <ul className="list-disc space-y-1 pl-5 text-muted-foreground">
              <li>{copy.affectedDatabase}</li>
              <li>{copy.affectedFiles}</li>
              <li>{copy.affectedDesktop}</li>
            </ul>
            <ul className="space-y-1 break-all font-mono text-xs text-muted-foreground">
              <li>{`${copy.serverDataPathLabel}: ${serverDataPath ?? copy.unknownPath}`}</li>
              <li>{`${copy.desktopDataPathLabel}: ${desktopDataPath ?? copy.unknownPath}`}</li>
              <li>{`${copy.cradleHomePathLabel}: ${homePath ? `${homePath}/.cradle` : copy.unknownPath}`}</li>
            </ul>
            <p className="text-muted-foreground">{copy.preserved}</p>
            <label className="block space-y-2 font-medium" htmlFor="factory-reset-confirmation">
              <span>{copy.confirmationLabel}</span>
              <Input
                id="factory-reset-confirmation"
                autoComplete="off"
                value={confirmation}
                placeholder={copy.confirmationPlaceholder}
                onChange={event => setConfirmation(event.target.value)}
              />
            </label>
          </div>

          <AlertDialogFooter>
            <AlertDialogCancel onClick={() => setConfirmation('')}>
              {copy.cancel}
            </AlertDialogCancel>
            <AlertDialogAction
              disabled={!available || busy || confirmation !== 'RESET'}
              onClick={() => onReset('RESET')}
            >
              {busy && <Spinner className="size-3.5" />}
              {copy.confirmAction}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}
