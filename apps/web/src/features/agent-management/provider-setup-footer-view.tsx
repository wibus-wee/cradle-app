import {
  AlertLine as CircleAlertIcon,
  CheckCircleLine as CircleCheckIcon,
  CheckLine as CheckIcon,
} from '@mingcute/react'

import { Button } from '~/components/ui/button'
import { Spinner } from '~/components/ui/spinner'
import { cn } from '~/lib/cn'

export type ProviderSetupFeedback
  = | { kind: 'connected' | 'error' | 'info', text: string }
    | { kind: 'unverified' | 'verification-unavailable', text: string, detail?: string }

export function ProviderSetupFooterView({
  feedback,
  busy,
  submitDisabled,
  submitLabel,
  keepLabel,
  keepDisabled,
  onSubmit,
  onKeepUnverified,
}: {
  feedback: ProviderSetupFeedback | null
  busy: boolean
  submitDisabled: boolean
  submitLabel: string
  keepLabel: string
  keepDisabled: boolean
  onSubmit?: () => void
  onKeepUnverified?: () => void
}) {
  const positive = feedback?.kind === 'connected' || feedback?.kind === 'info'
  const unavailable = feedback?.kind === 'verification-unavailable'

  return (
    <div className={cn(
      'flex shrink-0 gap-3 border-t border-border/60 bg-muted/30 px-5 py-3',
      onKeepUnverified ? 'flex-col' : 'items-center',
    )}
    >
      <div role="status" className="min-w-0 flex-1">
        {feedback && (
          <p
            data-testid="provider-status"
            data-status-ok={positive ? 'true' : 'false'}
            title={'detail' in feedback ? feedback.detail : undefined}
            className={cn(
              'flex items-start gap-1.5 text-[12px] font-medium text-pretty',
              positive ? 'text-emerald-600 dark:text-emerald-400' : unavailable ? 'text-muted-foreground' : 'text-destructive',
            )}
          >
            {positive
              ? <CircleCheckIcon className="size-3.5 shrink-0" aria-hidden="true" />
              : <CircleAlertIcon className="size-3.5 shrink-0" aria-hidden="true" />}
            <span>{feedback.text}</span>
          </p>
        )}
      </div>
      <div className="flex flex-wrap justify-end gap-2">
        {onKeepUnverified && (
          <Button type="button" variant="ghost" size="sm" disabled={keepDisabled} onClick={onKeepUnverified}>
            {keepLabel}
          </Button>
        )}
        {onSubmit && (
          <Button type="button" data-testid="provider-submit" size="sm" onClick={onSubmit} disabled={submitDisabled}>
            {busy ? <Spinner className="size-3" /> : <CheckIcon aria-hidden="true" />}
            {submitLabel}
          </Button>
        )}
      </div>
    </div>
  )
}
