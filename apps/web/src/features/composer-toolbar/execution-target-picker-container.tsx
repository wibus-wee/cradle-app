import { useQuery } from '@tanstack/react-query'

import { getProviderTargetsByProviderTargetIdExtensionsOptions } from '~/api-gen/@tanstack/react-query.gen'
import { isRuntimeOwnedProviderTarget } from '~/features/agent-runtime/use-agent-models'

import type { ExecutionTargetPickerViewProps } from './execution-target-picker'
import { ExecutionTargetPickerView } from './execution-target-picker'

export type ExecutionTargetPickerProps = Omit<ExecutionTargetPickerViewProps, 'extensions'>

export function ExecutionTargetPicker(props: ExecutionTargetPickerProps) {
  const selectedProfile = props.profiles.find(profile => profile.id === props.selection.profileId) ?? null
  const canQueryExtensions = !!selectedProfile
    && !props.catalogNodeId
    && !isRuntimeOwnedProviderTarget({ id: selectedProfile.id, sourceKey: selectedProfile.sourceKey })
  const extensionsQuery = useQuery({
    ...getProviderTargetsByProviderTargetIdExtensionsOptions({
      path: { providerTargetId: selectedProfile?.id ?? '' },
    }),
    enabled: canQueryExtensions,
    staleTime: 10_000,
    retry: false,
  })

  return <ExecutionTargetPickerView {...props} extensions={extensionsQuery.data ?? []} />
}
