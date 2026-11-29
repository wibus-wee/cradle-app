import {
  AddLine as AddIcon,
  DeleteLine as RemoveIcon,
  InformationLine as InfoIcon,
  Refresh1Line as RefreshIcon,
} from '@mingcute/react'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Alert, AlertDescription, AlertTitle } from '~/components/ui/alert'
import { Button } from '~/components/ui/button'
import { Input } from '~/components/ui/input'
import { Spinner } from '~/components/ui/spinner'
import { Switch } from '~/components/ui/switch'
import { SettingsGroup } from '~/features/settings/settings-container'
import { SettingsRow } from '~/features/settings/settings-row'
import { cn } from '~/lib/cn'
import { formatCompactBytes, formatUptimeSeconds } from '~/lib/number-format'

import type {
  PeerRelayDonorAccounting,
  PeerRelayDonorCaps,
  PeerRelayDonorDocument,
} from './use-peer-relay-donor'

export interface PeerRelayDonorViewProps {
  document: PeerRelayDonorDocument | null
  accounting: PeerRelayDonorAccounting | null
  loading: boolean
  loadError: string | null
  saving: boolean
  saveError: string | null
  saved: boolean
  /** True when this device cannot donate at all, e.g. it has no Fabric yet. */
  readOnly: boolean
  /** Unix milliseconds used to place report times and allocation expiries. */
  nowMs?: number
  onSave: (document: PeerRelayDonorDocument) => void
  onRetry: () => void
}

/** relayd's own concurrency ceiling; `PATCH /fabric/relay` accepts 1 through 64. */
const MAX_ALLOCATIONS_LIMIT = 64
/** `PATCH /fabric/relay` accepts at most eight endpoints per donation. */
const MAX_ENDPOINTS = 8
/** How many allocation rows the bounded accounting list renders. */
const VISIBLE_ALLOCATIONS = 5

const GIB = 1024 ** 3
const MIB = 1024 ** 2

/**
 * The server's `host:port` rule, restated so the form fails before the request
 * does: a name, an IPv4 address, or a bracketed IPv6 address plus port 1–65535.
 */
const ENDPOINT_PATTERN = /^(?:\[[\dA-Fa-f:.]+\]|[\dA-Za-z][\dA-Za-z.-]*):(\d{1,5})$/u

/** Whether peers could dial this `host:port`, matching the server's validation. */
function isDialableRelayEndpoint(value: string): boolean {
  const match = ENDPOINT_PATTERN.exec(value.trim())
  if (!match) {
    return false
  }
  const port = Number(match[1])
  return port >= 1 && port <= 65_535
}

interface DonorEndpointDraft {
  /** Stable row identity so editing one address does not remount the others. */
  id: string
  value: string
}

interface DonorDraft {
  volunteer: boolean
  endpoints: DonorEndpointDraft[]
  byteCapGib: string
  durationMinutes: string
  rateMib: string
  maxAllocations: string
}

interface DonorDraftValidation {
  document: PeerRelayDonorDocument | null
  endpointErrors: boolean[]
  byteCapInvalid: boolean
  durationInvalid: boolean
  rateInvalid: boolean
  maxAllocationsInvalid: boolean
}

const EMPTY_DRAFT: DonorDraft = {
  volunteer: false,
  endpoints: [{ id: 'endpoint-initial', value: '' }],
  byteCapGib: '',
  durationMinutes: '',
  rateMib: '',
  maxAllocations: '',
}

let endpointRowCounter = 0

function createEndpointDraft(value: string): DonorEndpointDraft {
  endpointRowCounter += 1
  return { id: `endpoint-${endpointRowCounter}`, value }
}

/** Render a stored number in the unit the field shows, without trailing zeros. */
function formatInputNumber(value: number): string {
  if (!Number.isFinite(value) || value <= 0) {
    return ''
  }
  const fixed = value.toFixed(3).replace(/\.?0+$/u, '')
  return fixed === '' ? '0' : fixed
}

function parsePositiveNumber(raw: string): number | null {
  const trimmed = raw.trim()
  if (!/^\d+(?:\.\d+)?$/u.test(trimmed)) {
    return null
  }
  const value = Number(trimmed)
  return Number.isFinite(value) && value > 0 ? value : null
}

function parsePositiveInteger(raw: string): number | null {
  const trimmed = raw.trim()
  if (!/^\d+$/u.test(trimmed)) {
    return null
  }
  const value = Number(trimmed)
  return Number.isSafeInteger(value) && value > 0 ? value : null
}

function toDraft(document: PeerRelayDonorDocument): DonorDraft {
  return {
    volunteer: document.volunteer,
    endpoints: document.endpoints.length > 0
      ? document.endpoints.map(endpoint => createEndpointDraft(endpoint))
      : [createEndpointDraft('')],
    byteCapGib: formatInputNumber(document.caps.byteCap / GIB),
    durationMinutes: formatInputNumber(document.caps.durationSeconds / 60),
    rateMib: formatInputNumber(document.caps.maxBytesPerSecond / MIB),
    maxAllocations: String(document.caps.maxAllocations),
  }
}

function validateDraft(draft: DonorDraft): DonorDraftValidation {
  const trimmed = draft.endpoints.map(endpoint => endpoint.value.trim())
  const endpoints = trimmed.filter(value => value.length > 0)
  const endpointErrors = trimmed.map(value => value.length > 0 && !isDialableRelayEndpoint(value))

  const byteCapGib = parsePositiveNumber(draft.byteCapGib)
  const durationMinutes = parsePositiveNumber(draft.durationMinutes)
  const rateMib = parsePositiveNumber(draft.rateMib)
  const maxAllocations = parsePositiveInteger(draft.maxAllocations)
  const maxAllocationsInvalid = maxAllocations === null || maxAllocations > MAX_ALLOCATIONS_LIMIT

  const caps: PeerRelayDonorCaps | null
    = byteCapGib === null || durationMinutes === null || rateMib === null || maxAllocations === null || maxAllocationsInvalid
      ? null
      : {
          byteCap: Math.round(byteCapGib * GIB),
          durationSeconds: Math.round(durationMinutes * 60),
          maxBytesPerSecond: Math.round(rateMib * MIB),
          maxAllocations,
        }

  // A volunteer with nothing to advertise is refused by the server, so the form
  // cannot save it either rather than storing a posture nobody can dial.
  const endpointsValid = endpointErrors.every(error => !error) && (!draft.volunteer || endpoints.length > 0)

  return {
    endpointErrors,
    byteCapInvalid: byteCapGib === null,
    durationInvalid: durationMinutes === null,
    rateInvalid: rateMib === null,
    maxAllocationsInvalid,
    document: caps && endpointsValid ? { volunteer: draft.volunteer, endpoints, caps } : null,
  }
}

function sameDocument(left: PeerRelayDonorDocument, right: PeerRelayDonorDocument): boolean {
  return left.volunteer === right.volunteer
    && left.endpoints.length === right.endpoints.length
    && left.endpoints.every((value, index) => value === right.endpoints[index])
    && left.caps.byteCap === right.caps.byteCap
    && left.caps.durationSeconds === right.caps.durationSeconds
    && left.caps.maxBytesPerSecond === right.caps.maxBytesPerSecond
    && left.caps.maxAllocations === right.caps.maxAllocations
}

function formatReportAge(observedAt: number, nowMs: number): string {
  return formatUptimeSeconds(Math.max(0, Math.floor(nowMs / 1000 - observedAt)))
}

function formatAllocationExpiry(expiresAt: number, nowMs: number, expiredLabel: string): string {
  const remaining = Math.floor(expiresAt - nowMs / 1000)
  if (remaining <= 0) {
    return expiredLabel
  }
  return formatUptimeSeconds(remaining)
}

interface NumberFieldProps {
  label: string
  description: string
  unit: string
  hint: string | null
  value: string
  invalid: boolean
  disabled: boolean
  invalidMessage: string
  onChange: (value: string) => void
}

/** One cap row: the number a person recognizes, next to the unit it is stored in. */
function NumberField({
  label,
  description,
  unit,
  hint,
  value,
  invalid,
  disabled,
  invalidMessage,
  onChange,
}: NumberFieldProps) {
  return (
    <SettingsRow
      label={label}
      description={invalid ? invalidMessage : description}
      vertical
    >
      <div className="flex items-center gap-2">
        <Input
          value={value}
          onChange={event => onChange(event.target.value)}
          disabled={disabled}
          inputMode="decimal"
          aria-invalid={invalid ? true : undefined}
          aria-label={label}
          className={cn('w-28 text-right font-mono text-[12px] tabular-nums', invalid && 'border-destructive')}
        />
        <span className="text-[12px] text-muted-foreground">{unit}</span>
        {hint && <span className="text-[11px] text-muted-foreground tabular-nums">{hint}</span>}
      </div>
    </SettingsRow>
  )
}

/**
 * Peer-relay donation surface: the saved donor posture and the counters this
 * device's relay agent reported.
 *
 * Typed props only — the query, the mutation and the no-op save guard live in
 * `PeerRelayDonorContainer`. The form keeps numbers in the units a person
 * reasons about (GiB, minutes, MiB/s) and converts them back to bytes and
 * seconds before handing a document to the container.
 */
export function PeerRelayDonorView({
  document,
  accounting,
  loading,
  loadError,
  saving,
  saveError,
  saved,
  readOnly,
  nowMs = Date.now(),
  onSave,
  onRetry,
}: PeerRelayDonorViewProps) {
  const { t } = useTranslation('nodes')
  const [draft, setDraft] = useState<DonorDraft>(() => (document ? toDraft(document) : EMPTY_DRAFT))

  // A saved document or a refetch is the new baseline; local edits follow it.
  useEffect(() => {
    if (document) {
      setDraft(toDraft(document))
    }
  }, [document])

  const validation = validateDraft(draft)
  const next = validation.document
  const dirty = next !== null && document !== null && !sameDocument(document, next)
  const disabled = readOnly || saving || document === null
  const requiresEndpoint = draft.volunteer && draft.endpoints.every(endpoint => endpoint.value.trim().length === 0)
  const visibleAllocations = accounting ? accounting.allocations.slice(0, VISIBLE_ALLOCATIONS) : []
  const hiddenAllocations = accounting ? Math.max(0, accounting.allocations.length - visibleAllocations.length) : 0

  const statusMessage = saving
    ? t('settings.peerRelay.save.saving')
    // A confirmation describes the last save, so it stops describing anything
    // once the form has moved on from what was saved.
    : saveError ?? (saved && !dirty ? t('settings.peerRelay.save.saved') : null)

  const updateEndpoint = (index: number, value: string) => {
    setDraft(current => ({
      ...current,
      endpoints: current.endpoints.map((endpoint, position) => (position === index ? { ...endpoint, value } : endpoint)),
    }))
  }

  const addEndpoint = () => {
    setDraft(current => ({ ...current, endpoints: [...current.endpoints, createEndpointDraft('')] }))
  }

  const removeEndpoint = (index: number) => {
    setDraft(current => ({
      ...current,
      endpoints: current.endpoints.length > 1
        ? current.endpoints.filter((_endpoint, position) => position !== index)
        : [createEndpointDraft('')],
    }))
  }

  if (loading) {
    return (
      <SettingsGroup>
        <div className="flex items-center gap-2 py-3 text-xs text-muted-foreground">
          <Spinner className="size-3.5" />
          {t('settings.peerRelay.loading')}
        </div>
      </SettingsGroup>
    )
  }

  if (loadError || document === null) {
    return (
      <SettingsGroup label={t('settings.peerRelay.title')}>
        <Alert variant="destructive">
          <AlertTitle>{t('settings.peerRelay.loadError')}</AlertTitle>
          <AlertDescription className="flex items-center justify-between gap-3">
            <span className="break-words">{loadError ?? t('settings.peerRelay.loadError')}</span>
            <Button type="button" size="xs" variant="outline" onClick={onRetry}>
              <RefreshIcon className="size-3.5" aria-hidden="true" />
              {t('settings.peerRelay.retry')}
            </Button>
          </AlertDescription>
        </Alert>
      </SettingsGroup>
    )
  }

  return (
    <div className="flex flex-col gap-4" data-testid="peer-relay-donor">
      <SettingsGroup
        label={t('settings.peerRelay.title')}
        description={t('settings.peerRelay.description')}
      >
        {readOnly && (
          <Alert>
            <InfoIcon className="size-4" aria-hidden="true" />
            <AlertTitle>{t('settings.peerRelay.readOnly.title')}</AlertTitle>
            <AlertDescription>{t('settings.peerRelay.readOnly.description')}</AlertDescription>
          </Alert>
        )}

        <SettingsRow
          label={t('settings.peerRelay.volunteer.label')}
          description={requiresEndpoint
            ? t('settings.peerRelay.volunteer.requiresEndpoint')
            : t('settings.peerRelay.volunteer.description')}
        >
          <Switch
            size="sm"
            checked={draft.volunteer}
            disabled={disabled}
            onCheckedChange={volunteer => setDraft(current => ({ ...current, volunteer }))}
            aria-label={t('settings.peerRelay.volunteer.label')}
          />
        </SettingsRow>

        <SettingsRow
          label={t('settings.peerRelay.endpoints.label')}
          description={t('settings.peerRelay.endpoints.description')}
          vertical
        >
          <div className="flex flex-col gap-2">
            {draft.endpoints.map((endpoint, index) => (
              <div key={endpoint.id} className="flex flex-col gap-1">
                <div className="flex items-center gap-2">
                  <Input
                    value={endpoint.value}
                    onChange={event => updateEndpoint(index, event.target.value)}
                    disabled={disabled}
                    placeholder={t('settings.peerRelay.endpoints.placeholder')}
                    aria-invalid={validation.endpointErrors[index] ? true : undefined}
                    aria-label={t('settings.peerRelay.endpoints.row', { index: index + 1 })}
                    className={cn('font-mono text-[12px]', validation.endpointErrors[index] && 'border-destructive')}
                  />
                  <Button
                    type="button"
                    size="icon-xs"
                    variant="ghost"
                    disabled={disabled}
                    onClick={() => removeEndpoint(index)}
                    aria-label={t('settings.peerRelay.endpoints.remove')}
                  >
                    <RemoveIcon className="size-3.5" aria-hidden="true" />
                  </Button>
                </div>
                {validation.endpointErrors[index] && (
                  <p className="text-[11px] text-destructive">{t('settings.peerRelay.endpoints.invalid')}</p>
                )}
              </div>
            ))}

            <div className="flex items-center justify-between gap-3">
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={disabled || draft.endpoints.length >= MAX_ENDPOINTS}
                onClick={addEndpoint}
              >
                <AddIcon className="size-3.5" aria-hidden="true" />
                {t('settings.peerRelay.endpoints.add')}
              </Button>
              <span className="text-[11px] text-muted-foreground">
                {t('settings.peerRelay.endpoints.limit', { limit: MAX_ENDPOINTS })}
              </span>
            </div>
          </div>
        </SettingsRow>
      </SettingsGroup>

      <SettingsGroup
        label={t('settings.peerRelay.caps.title')}
        description={t('settings.peerRelay.caps.description')}
      >
        <NumberField
          label={t('settings.peerRelay.caps.byteCap.label')}
          description={t('settings.peerRelay.caps.byteCap.description')}
          unit={t('settings.peerRelay.units.gib')}
          hint={byteCapHint(draft.byteCapGib)}
          value={draft.byteCapGib}
          invalid={validation.byteCapInvalid}
          disabled={disabled}
          invalidMessage={t('settings.peerRelay.caps.invalid')}
          onChange={value => setDraft(current => ({ ...current, byteCapGib: value }))}
        />

        <NumberField
          label={t('settings.peerRelay.caps.duration.label')}
          description={t('settings.peerRelay.caps.duration.description')}
          unit={t('settings.peerRelay.units.minutes')}
          hint={durationHint(draft.durationMinutes)}
          value={draft.durationMinutes}
          invalid={validation.durationInvalid}
          disabled={disabled}
          invalidMessage={t('settings.peerRelay.caps.invalid')}
          onChange={value => setDraft(current => ({ ...current, durationMinutes: value }))}
        />

        <NumberField
          label={t('settings.peerRelay.caps.rate.label')}
          description={t('settings.peerRelay.caps.rate.description')}
          unit={t('settings.peerRelay.units.mibPerSecond')}
          hint={rateHint(draft.rateMib)}
          value={draft.rateMib}
          invalid={validation.rateInvalid}
          disabled={disabled}
          invalidMessage={t('settings.peerRelay.caps.invalid')}
          onChange={value => setDraft(current => ({ ...current, rateMib: value }))}
        />

        <NumberField
          label={t('settings.peerRelay.caps.maxAllocations.label')}
          description={t('settings.peerRelay.caps.maxAllocations.description')}
          unit={t('settings.peerRelay.units.slots')}
          hint={null}
          value={draft.maxAllocations}
          invalid={validation.maxAllocationsInvalid}
          disabled={disabled}
          invalidMessage={t('settings.peerRelay.caps.maxAllocations.invalid', { max: MAX_ALLOCATIONS_LIMIT })}
          onChange={value => setDraft(current => ({ ...current, maxAllocations: value }))}
        />
      </SettingsGroup>

      {!readOnly && (
        <div className="flex min-h-8 items-center justify-between gap-3 px-1">
          <p
            className={cn('text-[12px] text-muted-foreground', saveError && 'text-destructive')}
            aria-live="polite"
          >
            {statusMessage}
          </p>
          <Button
            type="button"
            size="sm"
            disabled={!dirty || saving || next === null}
            onClick={() => next && onSave(next)}
          >
            {saving && <Spinner className="size-3.5" />}
            {t('settings.peerRelay.save.action')}
          </Button>
        </div>
      )}

      <SettingsGroup
        label={t('settings.peerRelay.accounting.title')}
        description={t('settings.peerRelay.accounting.description')}
      >
        {accounting === null
          ? (
              <div className="px-4 py-3">
                <p className="text-[13px] font-medium text-foreground">{t('settings.peerRelay.accounting.idle.title')}</p>
                <p className="mt-0.5 text-[12px] leading-5 text-muted-foreground text-pretty">
                  {t('settings.peerRelay.accounting.idle.description')}
                </p>
              </div>
            )
          : accounting.stale
            ? (
                <div className="px-4 py-3">
                  <p className="text-[13px] font-medium text-foreground">{t('settings.peerRelay.accounting.stale.title')}</p>
                  <p className="mt-0.5 text-[12px] leading-5 text-muted-foreground text-pretty">
                    {t('settings.peerRelay.accounting.stale.description', { ago: formatReportAge(accounting.observedAt, nowMs) })}
                  </p>
                </div>
              )
            : (
                <>
                  <div className="px-4 py-3">
                    <p className="text-[11px] text-muted-foreground">
                      {t('settings.peerRelay.accounting.reported', { ago: formatReportAge(accounting.observedAt, nowMs) })}
                    </p>
                    <dl className="mt-2 grid grid-cols-2 gap-x-4 gap-y-2 sm:grid-cols-3">
                      <div>
                        <dt className="text-[11px] text-muted-foreground">{t('settings.peerRelay.accounting.active')}</dt>
                        <dd className="font-mono text-[13px] tabular-nums text-foreground">{accounting.active}</dd>
                      </div>
                      <div>
                        <dt className="text-[11px] text-muted-foreground">{t('settings.peerRelay.accounting.expired')}</dt>
                        <dd className="font-mono text-[13px] tabular-nums text-foreground">{accounting.expired}</dd>
                      </div>
                      <div>
                        <dt className="text-[11px] text-muted-foreground">{t('settings.peerRelay.accounting.rejected')}</dt>
                        <dd className="font-mono text-[13px] tabular-nums text-foreground">{accounting.rejected}</dd>
                      </div>
                      <div>
                        <dt className="text-[11px] text-muted-foreground">{t('settings.peerRelay.accounting.bytes')}</dt>
                        <dd className="font-mono text-[13px] tabular-nums text-foreground">{formatCompactBytes(accounting.bytesForwarded)}</dd>
                      </div>
                      <div>
                        <dt className="text-[11px] text-muted-foreground">{t('settings.peerRelay.accounting.dropped')}</dt>
                        <dd className="font-mono text-[13px] tabular-nums text-foreground">{accounting.datagramsDropped}</dd>
                      </div>
                      <div>
                        <dt className="text-[11px] text-muted-foreground">{t('settings.peerRelay.accounting.uptime')}</dt>
                        <dd className="font-mono text-[13px] tabular-nums text-foreground">{formatUptimeSeconds(accounting.uptimeSeconds)}</dd>
                      </div>
                    </dl>
                  </div>

                  <div className="px-4 py-3">
                    <p className="text-[12px] font-medium text-foreground">{t('settings.peerRelay.accounting.allocations.title')}</p>
                    {visibleAllocations.length === 0
                      ? (
                          <p className="mt-1 text-[12px] text-muted-foreground">{t('settings.peerRelay.accounting.allocations.empty')}</p>
                        )
                      : (
                          <ul className="mt-2 flex flex-col gap-1.5">
                            {visibleAllocations.map(allocation => (
                              <li key={allocation.allocationId} className="flex items-center justify-between gap-3 text-[12px]">
                                <span className="truncate font-mono text-[11px] text-muted-foreground" title={allocation.linkId}>
                                  {allocation.linkId}
                                </span>
                                <span className="shrink-0 font-mono text-[11px] tabular-nums text-foreground">
                                  {formatCompactBytes(allocation.bytes)}
                                  {' / '}
                                  {formatCompactBytes(allocation.byteCap)}
                                </span>
                                <span className="w-16 shrink-0 text-right font-mono text-[11px] tabular-nums text-muted-foreground">
                                  {formatAllocationExpiry(allocation.expiresAt, nowMs, t('settings.peerRelay.accounting.allocations.expired'))}
                                </span>
                              </li>
                            ))}
                          </ul>
                        )}
                    {hiddenAllocations > 0 && (
                      <p className="mt-1.5 text-[11px] text-muted-foreground">
                        {t('settings.peerRelay.accounting.allocations.more', { remaining: hiddenAllocations })}
                      </p>
                    )}
                  </div>
                </>
              )}
      </SettingsGroup>
    </div>
  )
}

function byteCapHint(raw: string): string | null {
  const value = parsePositiveNumber(raw)
  return value === null ? null : formatCompactBytes(Math.round(value * GIB))
}

function durationHint(raw: string): string | null {
  const value = parsePositiveNumber(raw)
  return value === null ? null : formatUptimeSeconds(value * 60)
}

function rateHint(raw: string): string | null {
  const value = parsePositiveNumber(raw)
  return value === null ? null : `${formatCompactBytes(Math.round(value * MIB))}/s`
}
