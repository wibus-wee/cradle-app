import { Given, Then, When } from '@cucumber/cucumber'
import { expect } from '@playwright/test'

import { anthropicScenario, anthropicTextExchange, asConcurrent, CLAUDE_TITLE_PROMPT_MARKER } from '../support/scenarios/anthropic'
import type { CradleWorld } from '../support/world'

const FIRST_RUN_PROVIDER = 'E2E First Run Claude'

Given('我已为首次启动准备 Claude Agent Simulator', async function (this: CradleWorld) {
  const simulator = await this.ensureSimulator()
  simulator.reset()
  this.enqueue(anthropicScenario([
    anthropicTextExchange({
      label: 'first-run-first-chat',
      text: '首次启动链路已完成',
      bodyTextIncludes: '首次启动后的第一条消息',
    }),
    asConcurrent(anthropicTextExchange({
      label: 'first-run-chat-title',
      text: 'First Cradle task',
      bodyTextIncludes: CLAUDE_TITLE_PROMPT_MARKER,
    })),
  ]))
})

Then('我应该看到品牌首次启动页', async function (this: CradleWorld) {
  await expect(this.firstRunPage.onboarding()).toBeVisible({ timeout: 30_000 })
})

When('我完成品牌首次启动页', async function (this: CradleWorld) {
  await this.firstRunPage.completeBrandOnboarding()
})

When('我在首次设置中以错误的端点保存 Simulator Provider', async function (this: CradleWorld) {
  const simulator = await this.ensureSimulator()
  await this.firstRunPage.createAnthropicProvider({
    name: FIRST_RUN_PROVIDER,
    baseUrl: `${simulator.anthropicBaseUrl}/invalid-endpoint`,
    apiKey: 'sk-ant-e2e-first-run',
  })
})

Then('首次设置应显示连接失败并允许重新测试', async function (this: CradleWorld) {
  await this.firstRunPage.expectProviderConnectionFailure()
})

When('我在首次设置中替换 Simulator Provider 的 API Key 并重新测试', async function (this: CradleWorld) {
  await this.firstRunPage.replaceProviderKey('sk-ant-e2e-first-run-replacement')
})

Then('Simulator Provider 应仅保留新的 API Key', async function (this: CradleWorld) {
  const response = await this.page.request.get(`${this.params.serverUrl}/secrets`)
  expect(response.ok()).toBe(true)
  expect(await response.json()).toEqual([
    expect.objectContaining({ label: FIRST_RUN_PROVIDER, maskedSecret: 'sk-...ment' }),
  ])
})

When('我在首次设置中保存 Bedrock Provider', async function (this: CradleWorld) {
  await this.firstRunPage.createBedrockProvider()
})

Then('首次设置应提示无法验证而不是连接失败', async function (this: CradleWorld) {
  await this.firstRunPage.expectVerificationUnavailable()
})

When('我选择保留未经验证的 Provider', async function (this: CradleWorld) {
  await this.firstRunPage.keepUnverifiedProvider()
})

When('我在首次设置中修正 Simulator Provider 的端点并重新测试', async function (this: CradleWorld) {
  const simulator = await this.ensureSimulator()
  await this.firstRunPage.retryAnthropicProvider(simulator.anthropicBaseUrl)
})

When('我跳过 GitHub 并完成首次设置', async function (this: CradleWorld) {
  await this.firstRunPage.skipGithubAndFinish()
})

When('我选择首次启动创建的 Claude Agent Provider', async function (this: CradleWorld) {
  await this.newChat.selectRuntime('Claude Agent')
  await this.newChat.selectProvider(new RegExp(FIRST_RUN_PROVIDER, 'i'))
})

Then('品牌首次启动页和首次设置对话框应保持关闭', async function (this: CradleWorld) {
  await expect(this.firstRunPage.onboarding()).toHaveCount(0)
  await expect(this.firstRunPage.setupDialog()).toHaveCount(0)
})

Then('首次启动设置应保持完成', async function (this: CradleWorld) {
  await expect(this.firstRunPage.onboarding()).toHaveCount(0)
  await expect(this.firstRunPage.setupDialog()).toHaveCount(0)
  await this.chat.expectUserMessage('首次启动后的第一条消息')
  await this.chat.expectAssistantContains('首次启动链路已完成')
})
