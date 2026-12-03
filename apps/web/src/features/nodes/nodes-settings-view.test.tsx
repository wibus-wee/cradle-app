import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { I18nProvider } from '~/i18n/client'

import type { NodesSettingsViewProps } from './nodes-settings-view'
import { NodesSettingsView } from './nodes-settings-view'

afterEach(cleanup)

const baseProps: NodesSettingsViewProps = {
  membership: {
    fabricId: 'fabric-fixture',
    relayUrl: 'http://127.0.0.1:8787',
    localNodeId: 'node-owner',
    role: 'owner',
    ownerPubkey: 'owner-public-key',
    nodeCertificate: {},
    controllerCertificate: {},
    createdAt: 1,
    updatedAt: 1,
  },
  pendingEnrollment: null,
  pendingInviteCode: null,
  membershipLoading: false,
  membershipError: false,
  managedRelay: { relayUrl: 'http://127.0.0.1:8787', accessMode: 'network' },
  nodes: [],
  nodesLoading: false,
  nodesError: false,
  controllers: [],
  controllersLoading: false,
  controllersError: false,
  pendingRequests: [],
  pendingRequestsLoading: false,
  pendingRequestsError: false,
  pendingRequestAction: null,
  pendingControllerRequests: [],
  pendingControllerRequestsLoading: false,
  pendingControllerRequestsError: false,
  pendingControllerAction: null,
  networkCode: 'inert-network-code-fixture',
  canManageAccess: true,
  reconnectingNodeId: null,
  removingNodeId: null,
  cancellingEnrollment: false,
  leavingFabric: false,
  onLinkDevice: vi.fn(),
  onReconnect: vi.fn(),
  onManageAccess: vi.fn(),
  onRemoveNode: vi.fn(),
  onRefreshMembership: vi.fn(),
  onRefreshNodes: vi.fn(),
  onRefreshPendingRequests: vi.fn(),
  onRefreshAccessLists: vi.fn(),
  onApprovePendingRequest: vi.fn(),
  onRejectPendingRequest: vi.fn(),
  onReviewPendingController: vi.fn(),
  onRejectPendingController: vi.fn(),
  onCancelPendingEnrollment: vi.fn(),
  onLeaveFabric: vi.fn(),
  fabricSettings: null,
}

function renderSettings(props: Partial<NodesSettingsViewProps> = {}, initialLocale: 'en-US' | 'zh-CN' = 'en-US') {
  return render(
    <I18nProvider initialLocale={initialLocale}>
      <NodesSettingsView {...baseProps} {...props} />
    </I18nProvider>,
  )
}

describe('nodes settings view list failures', () => {
  it('shows one retry when every access list is unavailable', async () => {
    renderSettings({
      nodesError: true,
      controllersError: true,
      pendingRequestsError: true,
      pendingControllerRequestsError: false,
    })

    expect(await screen.findByText(/Device, controller, and approval lists are unavailable/i)).toBeTruthy()
    expect(screen.getAllByRole('button', { name: /retry|again/i })).toHaveLength(1)
  })

  it('keeps an individual retry for a partial list failure', async () => {
    renderSettings({ nodesError: true })

    expect(await screen.findByText(/Connected devices could not be loaded/i)).toBeTruthy()
    expect(screen.queryByText(/Device, controller, and approval lists are unavailable/i)).toBeNull()
    const retry = screen.getByRole('button', { name: /retry|again/i })
    fireEvent.click(retry)
    expect(baseProps.onRefreshNodes).toHaveBeenCalled()
  })

  it('localizes the shared availability notice in Chinese', async () => {
    renderSettings({
      nodesError: true,
      controllersError: true,
      pendingRequestsError: true,
      pendingControllerRequestsError: true,
    }, 'zh-CN')

    expect(await screen.findByText('设备、控制器和审批列表暂时无法加载，请重试。')).toBeTruthy()
  })
})
