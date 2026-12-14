import {
  AlertLine as AlertIcon,
  BrainLine as BrainIcon,
  CheckLine as CheckIcon,
  DownSmallLine as ChevronDownIcon,
  EyeCloseLine as EyeCloseIcon,
  HammerLine as HammerIcon,
  RobotLine as BotIcon,
  RouteLine as RouteIcon,
  Scan2Line as ScanEyeIcon,
  Search2Line as SearchIcon,
  ServerLine as ServerIcon,
} from '@mingcute/react'
import type { ReactNode } from 'react'
import { useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { ProviderIcon, RuntimeIcon } from '~/components/common/provider-icons'
import { Button } from '~/components/ui/button'
import { Popover, PopoverContent, PopoverTrigger } from '~/components/ui/popover'
import type { ProviderExtensionViewModel } from '~/features/agent-management/provider-extensions/provider-extensions-contract'
import { AgentAvatar } from '~/features/agent-runtime/agent-avatar'
import type { ModelDescriptor, RuntimeKind } from '~/features/agent-runtime/types'
import { isRuntimeOwnedProviderTarget } from '~/features/agent-runtime/use-agent-models'
import type { Agent } from '~/features/agent-runtime/use-agents'
import type { AcpInstalledAgent } from '~/features/agent-runtimes/use-acp-registry'
import { BROWSER_NATIVE_SURFACE_OCCLUSION_PROPS } from '~/features/browser/native-surface-occlusion'
import { cn } from '~/lib/cn'

import { presetForProviderKind, providerTargetDisplayIconSlug } from '../agent-management/provider-settings-utils'
import type { RuntimeKindOption } from './constants'
import { AGENTS_RUNTIME_SELECTOR_VALUE } from './constants'
import { filterModelsBySearch } from './provider-model-filter'
import type { ThinkingOption } from './provider-model-menu'
import type { ComposerContext, ComposerSelection, ProviderModelOption, ThinkingEffort } from './types'

type ProviderExtensionStatusTone = 'success' | 'warning' | 'error' | 'neutral' | 'info'

export interface ExecutionTargetPickerViewProps {
  context: ComposerContext
  selection: ComposerSelection
  runtimeOptions: RuntimeKindOption[]
  agents: Agent[]
  acpAgents: AcpInstalledAgent[]
  profiles: ProviderModelOption[]
  models: ModelDescriptor[]
  extensions: ProviderExtensionViewModel[]
  loadingProfileIds: Set<string>
  isLoadingModels: boolean
  catalogNodeId?: string | null
  leadingContent?: ReactNode
  occludeNativeBrowserSurface?: boolean
  getThinkingOptionsForModel: (model: ModelDescriptor | null) => Array<ThinkingOption<ThinkingEffort>>
  requestProfileModels: (id: string, options?: { refresh?: boolean }) => void
  onRuntimeChange: (kind: RuntimeKind) => void
  onSelectAgent: (id: string) => void
  onSelectAcpAgent: (id: string) => void
  onSelectProfile: (id: string) => void
  onSelectModel: (id: string, profileId?: string | null) => void
  onSelectThinking: (effort: ThinkingEffort) => void
}

function normalizedMatches(value: string | null | undefined, search: string): boolean {
  return !!value && value.toLowerCase().includes(search)
}

function readRuntimeLabel(options: RuntimeKindOption[], kind: RuntimeKind): string {
  return options.find(option => option.value === kind)?.label ?? kind
}

function contextWindowLabel(model: ModelDescriptor): string | null {
  const contextWindow = model.capabilities?.contextWindow
  if (!contextWindow) {
    return null
  }
  return contextWindow >= 1000000
    ? `${Math.round(contextWindow / 1000000)}M`
    : `${Math.round(contextWindow / 1000)}K`
}

function readHiddenBoundModel(profile: ProviderModelOption | null, modelId: string | null): boolean {
  if (!profile?.enabledModelsJson || !modelId) {
    return false
  }
  try {
    const parsed: unknown = JSON.parse(profile.enabledModelsJson)
    if (!Array.isArray(parsed) || parsed.length === 0) {
      return false
    }
    if (parsed.length === 1 && parsed[0] === '__all_disabled__') {
      return true
    }
    return !parsed.includes(modelId)
  }
  catch {
    return false
  }
}

function extensionStatusTone(status: string | null): ProviderExtensionStatusTone {
  switch (status) {
    case 'enabled':
      return 'success'
    case 'enabling':
    case 'disabling':
      return 'info'
    case 'suspended':
      return 'warning'
    case 'error':
      return 'error'
    default:
      return 'neutral'
  }
}

function StatusDot({ tone }: { tone: ProviderExtensionStatusTone }) {
  return (
    <span
      aria-hidden="true"
      className={cn('size-1.5 shrink-0 rounded-full', {
        'bg-success': tone === 'success',
        'bg-warning': tone === 'warning',
        'bg-destructive': tone === 'error',
        'bg-info': tone === 'info',
        'bg-text-dim': tone === 'neutral',
      })}
    />
  )
}

function StatusBadge({
  tone,
  label,
}: {
  tone: ProviderExtensionStatusTone
  label: string
}) {
  return (
    <span
      className={cn(
        'inline-flex h-5 shrink-0 items-center gap-1 rounded-full px-1.5 text-[10.5px] font-medium',
        {
          'bg-success/10 text-success': tone === 'success',
          'bg-warning/10 text-warning': tone === 'warning',
          'bg-destructive/10 text-destructive': tone === 'error',
          'bg-info/10 text-info': tone === 'info',
          'bg-fill text-text-secondary': tone === 'neutral',
        },
      )}
    >
      <StatusDot tone={tone} />
      {label}
    </span>
  )
}

function SectionLabel({ children }: { children: ReactNode }) {
  return <div className="px-1.5 pb-1 pt-2 text-[11px] font-medium text-text-dim first:pt-1">{children}</div>
}

function TargetRow({
  selected,
  disabled,
  icon,
  title,
  meta,
  testId,
  onClick,
}: {
  selected?: boolean
  disabled?: boolean
  icon: ReactNode
  title: string
  meta?: string | null
  testId?: string
  onClick: () => void
}) {
  return (
    <button
      type="button"
      data-testid={testId}
      disabled={disabled}
      onClick={onClick}
      className={cn(
        'grid min-h-9 w-full grid-cols-[16px_minmax(0,1fr)_12px] items-center gap-1.5 rounded-md px-1.5 py-1 text-left text-[12px] text-text-secondary transition-colors duration-[var(--duration-quick)]',
        selected ? 'bg-fill text-foreground shadow-[var(--shadow-inset-ring)]' : 'hover:bg-fill/70 hover:text-foreground',
        disabled && 'cursor-default opacity-60 hover:bg-transparent hover:text-text-secondary',
      )}
    >
      <span className="flex size-4 items-center justify-center text-text-dim">{icon}</span>
      <span className="min-w-0">
        <span className="block truncate font-medium">{title}</span>
        {meta && <span className="block truncate text-[10.5px] font-normal text-text-dim">{meta}</span>}
      </span>
      <CheckIcon className={cn('size-3', selected ? 'text-foreground opacity-100' : 'opacity-0')} />
    </button>
  )
}

function modelMeta(model: ModelDescriptor): string {
  const parts = [model.id]
  const contextWindow = contextWindowLabel(model)
  if (contextWindow) {
    parts.push(contextWindow)
  }
  return parts.join(' · ')
}

function ModelRow({
  model,
  selected,
  thinkingValue,
  thinkingOptions,
  onSelectModel,
  onSelectThinking,
}: {
  model: ModelDescriptor
  selected: boolean
  thinkingValue: ThinkingEffort
  thinkingOptions: Array<ThinkingOption<ThinkingEffort>>
  onSelectModel: () => void
  onSelectThinking: (effort: ThinkingEffort) => void
}) {
  const { t } = useTranslation('common')
  const capabilities = model.capabilities
  const adjustableOptions = thinkingOptions.filter(option => option.value !== null)
  return (
    <div
      className={cn(
        'rounded-md px-1.5 py-1 text-left transition-colors duration-[var(--duration-quick)]',
        selected ? 'bg-fill shadow-[var(--shadow-inset-ring)]' : 'hover:bg-fill/60',
      )}
    >
      <button
        type="button"
        data-testid={`execution-target-model-${model.id}`}
        onClick={onSelectModel}
        className="grid w-full grid-cols-[14px_minmax(0,1fr)_auto] items-start gap-1.5 text-left"
      >
        <CheckIcon className={cn('mt-0.5 size-3.5', selected ? 'text-foreground opacity-100' : 'opacity-0')} />
        <span className="min-w-0">
          <span className="flex min-w-0 items-center gap-1.5">
            <span className="truncate text-[12.5px] font-medium text-foreground">{model.label}</span>
            {capabilities?.registryMatch === 'fuzzy' && (
              <span className="shrink-0 text-[9px] text-text-dim" title={t('model.fuzzyMatchTitle')}>≈</span>
            )}
          </span>
          <span className="mt-0.5 flex min-w-0 items-center gap-1 truncate text-[10.5px] text-text-secondary">
            <span className="truncate">{modelMeta(model)}</span>
            {(capabilities?.reasoning || capabilities?.inputModalities?.includes('image') || capabilities?.toolCall) && (
              <span className="flex shrink-0 items-center gap-0.5 text-text-dim">
                {capabilities?.reasoning && <BrainIcon className="size-2.5" />}
                {capabilities?.inputModalities?.includes('image') && <ScanEyeIcon className="size-2.5" />}
                {capabilities?.toolCall && <HammerIcon className="size-2.5" />}
              </span>
            )}
          </span>
        </span>
        {thinkingValue && selected && (
          <span className="pt-0.5 text-[10.5px] text-text-dim">
            {thinkingOptions.find(option => option.value === thinkingValue)?.label}
          </span>
        )}
      </button>
      {selected && adjustableOptions.length > 0 && (
        <div className="ml-5 mt-1.5 flex flex-wrap items-center gap-1">
          <span className="mr-0.5 text-[10.5px] text-text-dim">{t('executionTarget.thinking')}</span>
          {adjustableOptions.map(option => (
            <button
              key={option.value ?? 'none'}
              type="button"
              title={option.description}
              onClick={(event) => {
                event.stopPropagation()
                onSelectThinking(option.value)
              }}
              className={cn(
                'h-5 rounded-full px-2 text-[10.5px] transition-colors duration-[var(--duration-quick)]',
                thinkingValue === option.value
                  ? 'bg-background text-foreground shadow-[var(--shadow-xs)]'
                  : 'bg-background/60 text-text-secondary shadow-[var(--shadow-inset-ring)] hover:text-foreground',
              )}
            >
              {option.label}
            </button>
          ))}
        </div>
      )}
    </div>
  )
}

function RouteSummary({
  provider,
  runtimeLabel,
  extensionLabel,
  statusLabel,
  statusTone,
  description,
}: {
  provider: ProviderModelOption
  runtimeLabel: string
  extensionLabel: string | null
  statusLabel: string
  statusTone: ProviderExtensionStatusTone
  description: string
}) {
  const { t } = useTranslation('common')
  return (
    <div className="grid grid-cols-[20px_minmax(0,1fr)_auto] items-center gap-2 rounded-lg bg-fill/60 px-2 py-1.5 shadow-[var(--shadow-inset-ring)]">
      <span className="flex size-5 items-center justify-center text-text-secondary">
        {extensionLabel ? <RouteIcon className="size-3.5" /> : <ServerIcon className="size-3.5" />}
      </span>
      <span className="min-w-0">
        <span className="block truncate text-[12px] font-medium text-foreground">{t('executionTarget.runtimeRoute')}</span>
        <span className="block break-words text-[11px] leading-4 text-text-secondary">
          {extensionLabel
            ? `${provider.name} → ${extensionLabel} → ${runtimeLabel}`
            : `${provider.name} → ${runtimeLabel}`}
          {' · '}
          {description}
        </span>
      </span>
      <StatusBadge tone={statusTone} label={statusLabel} />
    </div>
  )
}

export function ExecutionTargetPickerView({
  context,
  selection,
  runtimeOptions,
  agents,
  acpAgents,
  profiles,
  models,
  extensions,
  loadingProfileIds,
  isLoadingModels,
  catalogNodeId = null,
  leadingContent,
  occludeNativeBrowserSurface = false,
  getThinkingOptionsForModel,
  requestProfileModels,
  onRuntimeChange,
  onSelectAgent,
  onSelectAcpAgent,
  onSelectProfile,
  onSelectModel,
  onSelectThinking,
}: ExecutionTargetPickerViewProps) {
  const { t } = useTranslation('common')
  const [open, setOpen] = useState(false)
  const [search, setSearch] = useState('')
  const selectedProfile = profiles.find(profile => profile.id === selection.profileId) ?? null
  const selectedModel = models.find(model => model.id === selection.modelId) ?? null
  const runtimeLabel = readRuntimeLabel(runtimeOptions, selection.runtimeKind)
  const runtimeOption = runtimeOptions.find(option => option.value === selection.runtimeKind) ?? null
  const activeExtension = extensions.find(extension =>
    extension.desiredEnabled || ['enabled', 'enabling', 'disabling', 'suspended', 'error'].includes(extension.status)) ?? null
  const runtimeOwned = !!selectedProfile && isRuntimeOwnedProviderTarget({
    id: selectedProfile.id,
    sourceKey: selectedProfile.sourceKey,
  })
  const routeTone = activeExtension ? extensionStatusTone(activeExtension.status) : 'neutral'
  const routeStatusLabels = {
    disabled: t('executionTarget.routeStatus.disabled'),
    enabling: t('executionTarget.routeStatus.enabling'),
    enabled: t('executionTarget.routeStatus.enabled'),
    disabling: t('executionTarget.routeStatus.disabling'),
    suspended: t('executionTarget.routeStatus.suspended'),
    error: t('executionTarget.routeStatus.error'),
  } as const
  const routeStatusLabel = activeExtension
    ? routeStatusLabels[activeExtension.status]
    : runtimeOwned
      ? t('executionTarget.runtimeNative')
      : catalogNodeId
        ? t('executionTarget.remote')
        : t('executionTarget.routeStatus.native')
  const routeDescription = activeExtension
    ? activeExtension.credentialOwner === 'extension'
      ? t('executionTarget.credential.exclusiveRefreshable')
      : t('executionTarget.credential.borrowedStatic')
    : runtimeOwned
      ? t('executionTarget.route.runtimeOwned')
      : catalogNodeId
        ? t('executionTarget.route.remote')
        : t('executionTarget.route.native')

  const searchNeedle = search.trim().toLowerCase()
  const filteredRuntimeOptions = useMemo(() => {
    const concreteRuntimeOptions = runtimeOptions.filter(option => option.value !== AGENTS_RUNTIME_SELECTOR_VALUE)
    if (!searchNeedle) {
      return concreteRuntimeOptions
    }
    return concreteRuntimeOptions.filter(option =>
      normalizedMatches(option.label ?? option.value, searchNeedle)
      || normalizedMatches(option.value, searchNeedle)
      || normalizedMatches(option.description, searchNeedle))
  }, [runtimeOptions, searchNeedle])
  const filteredAgents = useMemo(() => {
    if (!searchNeedle) {
      return agents
    }
    return agents.filter(agent =>
      normalizedMatches(agent.name, searchNeedle)
      || normalizedMatches(agent.description, searchNeedle)
      || normalizedMatches(readRuntimeLabel(runtimeOptions, agent.runtimeKind), searchNeedle))
  }, [agents, runtimeOptions, searchNeedle])
  const filteredAcpAgents = useMemo(() => {
    if (!searchNeedle) {
      return acpAgents
    }
    return acpAgents.filter(agent =>
      normalizedMatches(agent.name, searchNeedle)
      || normalizedMatches(agent.id, searchNeedle))
  }, [acpAgents, searchNeedle])
  const filteredProfiles = useMemo(() => {
    if (!searchNeedle) {
      return profiles
    }
    return profiles.filter(profile => normalizedMatches(profile.name, searchNeedle) || normalizedMatches(profile.providerKind, searchNeedle))
  }, [profiles, searchNeedle])
  const visibleModels = useMemo(
    () => filterModelsBySearch(models, search),
    [models, search],
  )
  const selectedModelIsHidden = readHiddenBoundModel(selectedProfile, selection.modelId)
  const showOrphanSelection = !!selection.modelId && !selectedModel && !isLoadingModels
  const modelLabel = selectedModel?.label
    ?? selection.modelId
    ?? (isLoadingModels ? t('status.loading') : t('model.emptySelection'))

  const closeAnd = (action: () => void) => {
    action()
    setOpen(false)
  }

  const routeSummary = selectedProfile
    ? (
        <RouteSummary
          provider={selectedProfile}
          runtimeLabel={runtimeLabel}
          extensionLabel={activeExtension?.label ?? null}
          statusLabel={routeStatusLabel}
          statusTone={routeTone}
          description={routeDescription}
        />
      )
    : null

  return (
    <>
      <Popover
        open={open}
        onOpenChange={(nextOpen) => {
          setOpen(nextOpen)
          if (nextOpen && selection.profileId) {
            requestProfileModels(selection.profileId)
          }
        }}
      >
        <PopoverTrigger
          render={(
            <Button
              variant="ghost"
              size="xs"
              data-testid="execution-target-picker"
              data-selected-provider-target-id={selection.profileId ?? ''}
              data-selected-model-id={selection.modelId ?? ''}
              className="min-w-0 max-w-full shrink"
            >
              {runtimeOption?.iconKey === 'agents'
                ? <BotIcon className="size-3.5 shrink-0" />
                : <RuntimeIcon icon={runtimeOption?.icon} className="size-3.5 shrink-0" />}
              <span className="min-w-0 max-w-32 truncate">{runtimeLabel}</span>
              <span className="shrink-0 text-text-dim">·</span>
              <span className="min-w-0 max-w-40 truncate">{modelLabel}</span>
              <ChevronDownIcon className="size-2.5 shrink-0 !text-muted-foreground/50" />
            </Button>
          )}
        />
        <PopoverContent
          side="top"
          align="start"
          sideOffset={6}
          className="w-[42rem] max-w-[calc(100vw-2rem)] gap-0 overflow-hidden rounded-xl p-1"
          {...(occludeNativeBrowserSurface ? BROWSER_NATIVE_SURFACE_OCCLUSION_PROPS : {})}
        >
          <div className="flex h-8 items-center gap-2 rounded-md bg-fill/70 px-2 shadow-[var(--shadow-inset-ring)]">
            <SearchIcon className="size-3.5 shrink-0 text-text-dim" />
            <input
              value={search}
              onChange={event => setSearch(event.target.value)}
              placeholder={t('executionTarget.searchPlaceholder')}
              className="min-w-0 flex-1 bg-transparent text-[12.5px] text-foreground outline-none placeholder:text-text-dim"
            />
          </div>
          <div className="mt-1 grid grid-cols-[12rem_minmax(0,1fr)] gap-1">
            <div className="max-h-[26rem] overflow-y-auto rounded-lg bg-fill/35 p-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
              {(filteredRuntimeOptions.length > 0 || filteredAgents.length > 0 || filteredAcpAgents.length > 0) && (
                <>
                  <SectionLabel>{t('executionTarget.executionTargets')}</SectionLabel>
                  {filteredRuntimeOptions.map(option => (
                    <TargetRow
                      key={option.value}
                      testId={`execution-target-runtime-${option.value}`}
                      selected={selection.targetMode === 'provider' && selection.runtimeKind === option.value}
                      disabled={context === 'chat'}
                      icon={option.iconKey === 'agents'
                        ? <BotIcon className="size-3.5" />
                        : <RuntimeIcon icon={option.icon} className="size-3.5" />}
                      title={option.label ?? option.value}
                      meta={option.description ?? option.value}
                      onClick={() => closeAnd(() => onRuntimeChange(option.value))}
                    />
                  ))}
                  {filteredAgents.length > 0 && (
                    <>
                      <SectionLabel>{t('runtime.agents.label')}</SectionLabel>
                      {filteredAgents.map(agent => (
                        <TargetRow
                          key={agent.id}
                          testId={`execution-target-agent-${agent.id}`}
                          selected={selection.targetMode === 'agent' && selection.agentId === agent.id}
                          disabled={context === 'chat'}
                          icon={(
                            <AgentAvatar
                              name={agent.name}
                              avatarUrl={agent.avatarUrl}
                              avatarStyle={agent.avatarStyle}
                              avatarSeed={agent.avatarSeed}
                              size={16}
                            />
                          )}
                          title={agent.name}
                          meta={agent.description ?? readRuntimeLabel(runtimeOptions, agent.runtimeKind)}
                          onClick={() => closeAnd(() => onSelectAgent(agent.id))}
                        />
                      ))}
                    </>
                  )}
                  {filteredAcpAgents.length > 0 && (
                    <>
                      <SectionLabel>{t('acpAgent.selector.label')}</SectionLabel>
                      {filteredAcpAgents.map(agent => (
                        <TargetRow
                          key={agent.id}
                          testId={`execution-target-acp-agent-${agent.id}`}
                          selected={selection.targetMode === 'acp-agent' && selection.acpAgentId === agent.id}
                          disabled={context === 'chat'}
                          icon={<BotIcon className="size-3.5" />}
                          title={agent.name}
                          meta={agent.version ?? agent.id}
                          onClick={() => closeAnd(() => onSelectAcpAgent(agent.id))}
                        />
                      ))}
                    </>
                  )}
                </>
              )}
            </div>

            <div className="max-h-[26rem] overflow-y-auto rounded-lg p-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
              <div className="flex h-7 items-center justify-between px-1">
                <div className="min-w-0 text-[13px] font-medium text-foreground">
                  {runtimeLabel}
                  <span className="font-normal text-text-dim">
{' '}
·
{t('executionTarget.runtime')}
                  </span>
                </div>
              </div>

              {profiles.length > 0 && (
                <>
                  <SectionLabel>{t('executionTarget.endpoint')}</SectionLabel>
                  <div className="flex flex-wrap gap-1 px-1 pb-1.5">
                    {filteredProfiles.map((profile) => {
                      const active = profile.id === selection.profileId
                      const loading = loadingProfileIds.has(profile.id)
                      return (
                        <button
                          key={profile.id}
                          type="button"
                          data-testid={`execution-target-endpoint-${profile.id}`}
                          onClick={() => {
                            onSelectProfile(profile.id)
                            requestProfileModels(profile.id)
                          }}
                          className={cn(
                            'flex h-7 max-w-44 items-center gap-1.5 rounded-md px-2 text-[12px] transition-colors duration-[var(--duration-quick)]',
                            active
                              ? 'bg-fill text-foreground shadow-[var(--shadow-inset-ring)]'
                              : 'text-text-secondary hover:bg-fill/60 hover:text-foreground',
                          )}
                        >
                          <ProviderIcon
                            iconSlug={providerTargetDisplayIconSlug(profile)}
                            presetId={presetForProviderKind(profile.providerKind).id}
                            className="size-3.5 shrink-0"
                          />
                          <span className="truncate">{profile.name}</span>
                          {loading && <span className="size-1 rounded-full bg-info" />}
                        </button>
                      )
                    })}
                  </div>
                </>
              )}

              {routeSummary}

              {leadingContent && <div className="mt-1">{leadingContent}</div>}

              <SectionLabel>{t('executionTarget.models')}</SectionLabel>
              <div className="flex flex-col gap-0.5 px-0.5 pb-1">
                {isLoadingModels && models.length === 0 && (
                  <div className="px-2 py-2 text-[12px] text-text-secondary">{t('status.loading')}</div>
                )}
                {visibleModels.map(model => (
                  <ModelRow
                    key={model.id}
                    model={model}
                    selected={model.id === selection.modelId}
                    thinkingValue={selection.thinkingEffort}
                    thinkingOptions={getThinkingOptionsForModel(model)}
                    onSelectModel={() => closeAnd(() => onSelectModel(model.id, selection.profileId))}
                    onSelectThinking={onSelectThinking}
                  />
                ))}
                {!isLoadingModels && visibleModels.length === 0 && models.length > 0 && (
                  <div className="px-2 py-2 text-[12px] text-text-secondary">{t('model.noMatchingModels')}</div>
                )}
                {!isLoadingModels && models.length === 0 && !showOrphanSelection && (
                  <div className="px-2 py-2 text-[12px] text-text-secondary">{t('model.noModelsAvailable')}</div>
                )}
                {showOrphanSelection && (
                  <>
                    <div className="px-1.5 pb-1 pt-2 text-[11px] font-medium text-text-dim">
                      {selectedModelIsHidden ? t('executionTarget.currentButHidden') : t('executionTarget.currentButUnavailable')}
                    </div>
                    <div className="grid grid-cols-[14px_minmax(0,1fr)_auto] items-start gap-1.5 rounded-md px-1.5 py-1">
                      <CheckIcon className="mt-0.5 size-3.5 text-foreground" />
                      <span className="min-w-0">
                        <span className="block truncate text-[12.5px] font-medium text-foreground">{selection.modelId}</span>
                        <span className="mt-0.5 block truncate text-[10.5px] text-text-secondary">
                          {selectedModelIsHidden
                            ? t('executionTarget.hiddenBoundDescription')
                            : t('executionTarget.unavailableBoundDescription')}
                        </span>
                      </span>
                      {selectedModelIsHidden
                        ? <EyeCloseIcon className="mt-0.5 size-3.5 text-text-dim" />
                        : <AlertIcon className="mt-0.5 size-3.5 text-warning" />}
                    </div>
                  </>
                )}
              </div>
            </div>
          </div>
        </PopoverContent>
      </Popover>

      {selectedProfile && (
        <Popover>
          <PopoverTrigger
            render={(
              <Button
                variant="ghost"
                size="xs"
                data-testid="provider-route-status"
                className="min-w-0 max-w-64 shrink"
              >
                <ServerIcon className="size-3.5 shrink-0 text-muted-foreground/70" />
                <span className="min-w-0 max-w-32 truncate">{selectedProfile.name}</span>
                <span className="shrink-0 text-text-dim">
                  ·
                  {' '}
                  {activeExtension ? `via ${activeExtension.label}` : runtimeOwned ? t('executionTarget.runtimeNative') : catalogNodeId ? t('executionTarget.remote') : t('executionTarget.direct')}
                </span>
                <StatusDot tone={routeTone} />
                <ChevronDownIcon className="size-2.5 shrink-0 !text-muted-foreground/50" />
              </Button>
            )}
          />
          <PopoverContent
            side="top"
            align="start"
            sideOffset={6}
            className="w-80 gap-2 rounded-xl p-2"
            {...(occludeNativeBrowserSurface ? BROWSER_NATIVE_SURFACE_OCCLUSION_PROPS : {})}
          >
            {routeSummary}
            {activeExtension?.unavailableReason && (
              <p className="text-pretty px-1 text-[11.5px] leading-5 text-warning">{activeExtension.unavailableReason}</p>
            )}
            {activeExtension?.lastError && (
              <p className="text-pretty px-1 text-[11.5px] leading-5 text-destructive">{activeExtension.lastError}</p>
            )}
          </PopoverContent>
        </Popover>
      )}
    </>
  )
}
