import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { I18nProvider } from '~/i18n/client'

import { SettingsSidebar } from './settings-sidebar'

afterEach(cleanup)

describe('settings sidebar search', () => {
  it('opens Devices when searching for remote control', async () => {
    const onSetSection = vi.fn()

    render(
      <I18nProvider initialLocale="en-US">
        <SettingsSidebar activeSection="appearance" onClose={vi.fn()} onSetSection={onSetSection} />
      </I18nProvider>,
    )

    fireEvent.change(await screen.findByTestId('settings-search'), { target: { value: 'remote control' } })
    fireEvent.click(await screen.findByTestId('settings-nav-nodes'))

    expect(onSetSection).toHaveBeenCalledWith('nodes')
  })

  it('opens Devices when searching with a Chinese remote-control term', async () => {
    const onSetSection = vi.fn()

    render(
      <I18nProvider initialLocale="zh-CN">
        <SettingsSidebar activeSection="appearance" onClose={vi.fn()} onSetSection={onSetSection} />
      </I18nProvider>,
    )

    fireEvent.change(await screen.findByTestId('settings-search'), { target: { value: '远程控制' } })
    fireEvent.click(await screen.findByTestId('settings-nav-nodes'))

    expect(onSetSection).toHaveBeenCalledWith('nodes')
  })
})
