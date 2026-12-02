import { PeerRelayDonorView } from './peer-relay-donor-view'
import { useFabricMembership } from './use-nodes'
import type { PeerRelayDonorDocument } from './use-peer-relay-donor'
import { diffPeerRelayDonor, usePeerRelayDonor, useUpdatePeerRelayDonor } from './use-peer-relay-donor'

function errorMessage(error: unknown): string | null {
  if (error === null || error === undefined) {
    return null
  }
  return error instanceof Error ? error.message : String(error)
}

/**
 * Container for the peer-relay donor surface.
 *
 * A Node only relays for a Fabric it belongs to, so membership decides whether
 * the form is editable at all. Everything else the surface shows — the saved
 * posture, the applied state, and the counters the donor agent reported — comes
 * from `GET /fabric/relay`, which is the only place the Server records a
 * donation.
 */
export function PeerRelayDonorContainer() {
  const membership = useFabricMembership()
  const relay = usePeerRelayDonor()
  const update = useUpdatePeerRelayDonor()

  const handleSave = (next: PeerRelayDonorDocument) => {
    const current = relay.document
    if (!current) {
      return
    }
    const body = diffPeerRelayDonor(current, next)
    if (!body) {
      // The form matched what is already saved: a save that changes nothing is
      // not a write, so no request leaves this device.
      return
    }
    update.mutate(body)
  }

  return (
    <PeerRelayDonorView
      document={relay.document}
      accounting={relay.accounting}
      loading={relay.isPending}
      loadError={relay.isError ? errorMessage(relay.error) : null}
      saving={update.isPending}
      saveError={errorMessage(update.error)}
      saved={update.isSuccess && !update.isPending}
      readOnly={membership.data === null}
      onSave={handleSave}
      onRetry={() => void relay.refetch()}
    />
  )
}
