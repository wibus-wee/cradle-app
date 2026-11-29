import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { I18nProvider } from '~/i18n/client'

import {
  remoteWorkspaceDetailFixture,
  remoteWorkspaceHostNameFixture,
} from './fixtures/workspace-detail'
import type { WorkspaceDetailPageViewProps } from './workspace-detail-page-view'
import { WorkspaceDetailPageView } from './workspace-detail-page-view'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const baseProps: WorkspaceDetailPageViewProps = {
  workspace: remoteWorkspaceDetailFixture,
  workspaceHostName: remoteWorkspaceHostNameFixture,
  activeTab: 'overview',
  agentsDocument: {
    content: null,
    loading: false,
    saving: false,
    save: vi.fn(),
  },
  headings: [],
  showWorkflowRules: false,
  workflowRulesContent: null,
  skillsContent: null,
  composer: null,
  onRename: vi.fn(),
  onTabChange: vi.fn(),
}

function renderPage(initialLocale: 'en-US' | 'zh-CN' = 'en-US') {
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    disconnect() {}
  })
  vi.stubGlobal('requestAnimationFrame', () => 1)
  vi.stubGlobal('cancelAnimationFrame', () => {})

  return render(
    <I18nProvider initialLocale={initialLocale}>
      <WorkspaceDetailPageView {...baseProps} />
    </I18nProvider>,
  )
}

describe('workspace detail page view', () => {
  it('shows the remote host and keeps technical location in collapsed details', async () => {
    renderPage()

    const title = await screen.findByTestId('workspace-detail-title-trigger')
    expect(title.textContent).toContain('Product Documentation')
    expect(screen.getByTestId('workspace-detail-host').textContent).toBe('On Studio Mac')

    const details = screen.getByTestId('workspace-detail-location-details') as HTMLDetailsElement
    expect(details.open).toBe(false)
    expect(screen.getByTestId('workspace-detail-node-id').textContent).toBe('studio-mac')
    expect(screen.getByTestId('workspace-detail-path').textContent).toBe('/Volumes/Projects/product-docs')

    fireEvent.click(screen.getByText('Technical details'))
    expect(details.open).toBe(true)
  })

  it('localizes the remote host and details labels in Chinese', async () => {
    renderPage('zh-CN')

    const host = await screen.findByTestId('workspace-detail-host')
    expect(host.textContent).toBe('位于 Studio Mac')
    expect(screen.getByTestId('workspace-detail-location-details').textContent).toContain('技术信息')
    expect(screen.getByText('节点 ID')).toBeTruthy()
    expect(screen.getByText('路径')).toBeTruthy()
  })
})
