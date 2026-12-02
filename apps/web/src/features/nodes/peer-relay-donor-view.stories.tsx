import type { Meta, StoryObj } from '@storybook/react-vite'
import { fn } from 'storybook/test'

import { PeerRelayDonorView } from './peer-relay-donor-view'
import type {
  PeerRelayDonorAccounting,
  PeerRelayDonorDocument,
} from './use-peer-relay-donor'

/** Fixed clock so report ages and allocation expiries stay stable in stories. */
const NOW_MS = 1_767_225_600_000
const NOW_SECONDS = Math.floor(NOW_MS / 1000)

const volunteering: PeerRelayDonorDocument = {
  volunteer: true,
  endpoints: ['203.0.113.7:8787', 'relay.studio.example.net:8787'],
  caps: {
    byteCap: 10 * 1024 ** 3,
    durationSeconds: 7200,
    maxBytesPerSecond: 8 * 1024 ** 2,
    maxAllocations: 8,
  },
}

const idle: PeerRelayDonorDocument = {
  volunteer: false,
  endpoints: [],
  caps: {
    byteCap: 10 * 1024 ** 3,
    durationSeconds: 7200,
    maxBytesPerSecond: 8 * 1024 ** 2,
    maxAllocations: 8,
  },
}

const reporting: PeerRelayDonorAccounting = {
  nodeId: 'node-7f3c1a',
  uptimeSeconds: 5_520,
  active: 2,
  expired: 3,
  rejected: 1,
  bytesForwarded: 1_932_735_283,
  datagramsForwarded: 812_334,
  datagramsDropped: 4_212,
  observedAt: NOW_SECONDS - 4,
  stale: false,
  allocations: [
    {
      allocationId: 'alloc-01',
      linkId: 'link-9b1d-macbook-studio',
      bytes: 734_003_200,
      forwarded: 318_204,
      throttled: 0,
      byteCap: 10 * 1024 ** 3,
      maxBytesPerSecond: 8 * 1024 ** 2,
      expiresAt: NOW_SECONDS + 1_480,
    },
    {
      allocationId: 'alloc-02',
      linkId: 'link-4c8f-pixel-desk',
      bytes: 412_188_672,
      forwarded: 190_112,
      throttled: 4_212,
      byteCap: 10 * 1024 ** 3,
      maxBytesPerSecond: 8 * 1024 ** 2,
      expiresAt: NOW_SECONDS + 420,
    },
    {
      allocationId: 'alloc-03',
      linkId: 'link-77aa-office-mini',
      bytes: 88_080_384,
      forwarded: 41_003,
      throttled: 0,
      byteCap: 10 * 1024 ** 3,
      maxBytesPerSecond: 8 * 1024 ** 2,
      expiresAt: NOW_SECONDS + 3_180,
    },
    {
      allocationId: 'alloc-04',
      linkId: 'link-1e42-laptop-studio',
      bytes: 12_582_912,
      forwarded: 6_820,
      throttled: 0,
      byteCap: 10 * 1024 ** 3,
      maxBytesPerSecond: 8 * 1024 ** 2,
      expiresAt: NOW_SECONDS + 60,
    },
    {
      allocationId: 'alloc-05',
      linkId: 'link-6d01-ipad-kitchen',
      bytes: 2_097_152,
      forwarded: 1_204,
      throttled: 0,
      byteCap: 10 * 1024 ** 3,
      maxBytesPerSecond: 8 * 1024 ** 2,
      expiresAt: NOW_SECONDS + 2_400,
    },
    {
      allocationId: 'alloc-06',
      linkId: 'link-3ba9-workshop-pc',
      bytes: 8_388_608,
      forwarded: 4_102,
      throttled: 116,
      byteCap: 10 * 1024 ** 3,
      maxBytesPerSecond: 8 * 1024 ** 2,
      expiresAt: NOW_SECONDS + 900,
    },
  ],
}

const meta = {
  title: 'Nodes/PeerRelayDonorView',
  component: PeerRelayDonorView,
  parameters: {
    layout: 'fullscreen',
  },
  decorators: [
    Story => (
      <div className="mx-auto w-full max-w-4xl px-6 py-6">
        <Story />
      </div>
    ),
  ],
  args: {
    document: idle,
    accounting: null,
    loading: false,
    loadError: null,
    saving: false,
    saveError: null,
    saved: false,
    readOnly: false,
    nowMs: NOW_MS,
    onSave: fn(),
    onRetry: fn(),
  },
} satisfies Meta<typeof PeerRelayDonorView>

export default meta

type Story = StoryObj<typeof meta>

/** A member that has never volunteered: no agent has reported, nothing forwarded. */
export const Idle: Story = {}

/** Volunteering with live accounting reported four seconds ago. */
export const Volunteering: Story = {
  args: {
    document: volunteering,
    accounting: reporting,
  },
}

/** The agent stopped reporting, so the counters are withheld rather than frozen. */
export const StaleAccounting: Story = {
  args: {
    document: volunteering,
    accounting: { ...reporting, observedAt: NOW_SECONDS - 305, stale: true },
  },
}

/** A save in flight: the form stays editable-looking but the request owns the state. */
export const Saving: Story = {
  args: {
    document: volunteering,
    accounting: reporting,
    saving: true,
  },
}

/** The request was refused, e.g. the server rejected an endpoint it cannot dial. */
export const SaveError: Story = {
  args: {
    document: volunteering,
    accounting: reporting,
    saveError: 'A volunteering Node must publish at least one reachable host:port endpoint.',
  },
}

/** The settings request itself failed. */
export const LoadError: Story = {
  args: {
    document: null,
    loadError: 'The Fabric Relay rejected the request token.',
  },
}

/** No Fabric membership: the posture stays visible, the form cannot be edited. */
export const ReadOnly: Story = {
  args: {
    document: idle,
    readOnly: true,
  },
}
