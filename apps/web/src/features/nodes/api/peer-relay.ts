// Peer-relay donor transport for this Node.
//
// The saved posture and the donor accounting are Fabric-owned server state, so
// they enter the feature through this gateway rather than through `api-gen`
// directly. Every request throws on a non-2xx answer.
import {
  getFabricRelayOptions,
  getFabricRelayQueryKey,
  patchFabricRelayMutation,
} from '~/api-gen/@tanstack/react-query.gen'
import { patchFabricRelay } from '~/api-gen/sdk.gen'
import type { GetFabricRelayResponse, PatchFabricRelayData } from '~/api-gen/types.gen'

export type PeerRelaySettingsResponse = GetFabricRelayResponse
export type PeerRelaySettingsPatch = PatchFabricRelayData['body']

export const peerRelayGateway = {
  queryKey: getFabricRelayQueryKey(),
  queryOptions: getFabricRelayOptions,
  mutationOptions: patchFabricRelayMutation,
  update: async (body: PeerRelaySettingsPatch): Promise<PeerRelaySettingsResponse> => {
    const { data } = await patchFabricRelay({ body, throwOnError: true })
    return data
  },
} as const
