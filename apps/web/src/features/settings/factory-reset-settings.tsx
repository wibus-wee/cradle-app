import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import { isElectron, nativeIpc } from '~/lib/electron'

import { FactoryResetSettingsView } from './factory-reset-settings-view'

interface FactoryResetSettingsProps {
  available: boolean
  serverDataPath: string | null
  desktopDataPath: string | null
  homePath: string | null
}

export function FactoryResetSettings({
  available,
  serverDataPath,
  desktopDataPath,
  homePath,
}: FactoryResetSettingsProps) {
  const { t } = useTranslation('settings')
  const [busy, setBusy] = useState(false)
  const [statusMessage, setStatusMessage] = useState<string | null>(null)

  const reset = async (confirmation: 'RESET') => {
    if (!nativeIpc || !isElectron) {
      return
    }
    setBusy(true)
    setStatusMessage(null)
    try {
      await nativeIpc.native.resetCradleToFactoryDefaults(confirmation)
      setStatusMessage(t('support.factoryReset.success'))
    }
    catch (error) {
      setStatusMessage(error instanceof Error ? error.message : String(error))
    }
    finally {
      setBusy(false)
    }
  }

  return (
    <FactoryResetSettingsView
      copy={{
        label: t('support.factoryReset.label'),
        description: t('support.factoryReset.description'),
        action: t('support.factoryReset.action'),
        unavailable: t('support.factoryReset.unavailable'),
        dialogTitle: t('support.factoryReset.dialogTitle'),
        dialogDescription: t('support.factoryReset.dialogDescription'),
        affectedTitle: t('support.factoryReset.affectedTitle'),
        affectedDatabase: t('support.factoryReset.affectedDatabase'),
        affectedFiles: t('support.factoryReset.affectedFiles'),
        affectedDesktop: t('support.factoryReset.affectedDesktop'),
        preserved: t('support.factoryReset.preserved'),
        serverDataPathLabel: t('support.factoryReset.serverDataPathLabel'),
        desktopDataPathLabel: t('support.factoryReset.desktopDataPathLabel'),
        cradleHomePathLabel: t('support.factoryReset.cradleHomePathLabel'),
        confirmationLabel: t('support.factoryReset.confirmationLabel'),
        confirmationPlaceholder: t('support.factoryReset.confirmationPlaceholder'),
        cancel: t('support.dataDirectory.cancel'),
        confirmAction: t('support.factoryReset.confirmAction'),
        unknownPath: t('support.factoryReset.unknownPath'),
      }}
      available={available && isElectron && !!nativeIpc}
      busy={busy}
      statusMessage={statusMessage}
      serverDataPath={serverDataPath}
      desktopDataPath={desktopDataPath}
      homePath={homePath}
      onReset={confirmation => void reset(confirmation)}
    />
  )
}
