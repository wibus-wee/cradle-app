import type { Locator, Page } from '@playwright/test'
import { expect } from '@playwright/test'

import { dismissTransientOverlays } from '../overlays'
import {
  fillPromptEditor,
  newChatSendButton,
  newChatTextBox,
  newChatWorkspaceSelector,
  waitForNewChatReady,
} from '../ui'

const READY_TIMEOUT = 30_000
const CHAT_TIMEOUT = 30_000

export class NewChatPage {
  constructor(private readonly page: Page) {}

  private owner() {
    return { page: this.page }
  }

  async openFromNav(): Promise<void> {
    await dismissTransientOverlays(this.page)
    const navItem = this.page.locator('[data-testid="nav-new-chat"]')
    await expect(navItem).toBeVisible({ timeout: 15_000 })
    await navItem.click()
    await waitForNewChatReady(this.owner())
  }

  async waitReady() {
    return waitForNewChatReady(this.owner())
  }

  entry(): Locator {
    return this.page
      .locator('[data-testid="new-chat-page"], [data-testid="home-dashboard"], [data-testid="new-work-page"]')
      .filter({ visible: true })
      .first()
  }

  textBox(): Locator {
    return newChatTextBox(this.entry())
  }

  sendButton(): Locator {
    return newChatSendButton(this.entry())
  }

  workspaceSelector(): Locator {
    return newChatWorkspaceSelector(this.entry())
  }

  async fill(text: string): Promise<void> {
    await fillPromptEditor(this.textBox(), text)
  }

  async send(): Promise<void> {
    const button = this.sendButton()
    await expect(button).toBeEnabled({ timeout: READY_TIMEOUT })
    await button.click()
  }

  /**
   * Provider targets drive the composer through the unified execution target
   * picker: runtime, endpoint, and model live in one popover and the
   * standalone runtime selector is not rendered at all.
   */
  private executionTargetPicker(): Locator {
    return this.page.locator('[data-testid="execution-target-picker"]').filter({ visible: true }).first()
  }

  private async openExecutionTargetPicker(): Promise<Locator> {
    const picker = this.executionTargetPicker()
    await expect(picker).toBeVisible({ timeout: 10_000 })
    await picker.click()
    const content = this.page.locator('[data-slot="popover-content"]').filter({ visible: true }).last()
    await expect(content).toBeVisible({ timeout: 10_000 })
    return content
  }

  async selectRuntime(label: string | RegExp): Promise<void> {
    const expected = typeof label === 'string' ? new RegExp(label, 'i') : label
    if (await this.executionTargetPicker().isVisible().catch(() => false)) {
      const picker = this.executionTargetPicker()
      const current = (await picker.textContent())?.trim() ?? ''
      if (!expected.test(current)) {
        const content = await this.openExecutionTargetPicker()
        await content.locator('[data-testid^="execution-target-runtime-"]').filter({ hasText: label }).first().click()
        await expect(picker).toContainText(expected, { timeout: 10_000 })
      }
      if (process.getuid?.() === 0 && /Claude Agent/i.test((await picker.textContent()) ?? '')) {
        await this.selectPermissionMode(/Accept edits|接受编辑|Aceptar ediciones|編集を承認/i)
      }
      return
    }
    const selector = this.page.locator('[data-testid="runtime-selector"]').filter({ visible: true }).first()
    await expect(selector).toBeVisible({ timeout: 10_000 })
    const current = (await selector.textContent())?.trim() ?? ''
    if (expected.test(current)) {
      if (process.getuid?.() === 0 && /Claude Agent/i.test(current)) {
        await this.selectPermissionMode(/Accept edits|接受编辑|Aceptar ediciones|編集を承認/i)
      }
      return
    }
    await selector.click()
    const menu = this.page.locator('[role="menu"]').last()
    await expect(menu).toBeVisible({ timeout: 10_000 })
    await menu.locator('[role="menuitem"]', { hasText: label }).first().click()
    await expect(selector).toContainText(expected, { timeout: 10_000 })
    if (process.getuid?.() === 0 && /Claude Agent/i.test((await selector.textContent()) ?? '')) {
      await this.selectPermissionMode(/Accept edits|接受编辑|Aceptar ediciones|編集を承認/i)
    }
  }

  async selectProvider(label: string | RegExp): Promise<void> {
    if (await this.executionTargetPicker().isVisible().catch(() => false)) {
      const content = await this.openExecutionTargetPicker()
      await content.locator('[data-testid^="execution-target-endpoint-"]').filter({ hasText: label }).first().click()
      const routeStatus = this.page.locator('[data-testid="provider-route-status"]').filter({ visible: true }).first()
      await expect(routeStatus).toContainText(label, { timeout: 10_000 })
      await this.page.keyboard.press('Escape')
      await expect(this.page.locator('[data-slot="popover-content"]').filter({ visible: true })).toHaveCount(0, {
        timeout: 10_000,
      })
      return
    }
    const providerSelector = this.page.locator('[data-testid="provider-model-selector"]').filter({ visible: true }).first()
    const agentSelector = this.page.locator('[data-testid="agent-selector"]').filter({ visible: true }).first()
    const selector = await providerSelector.count() > 0 && await providerSelector.isVisible()
      ? providerSelector
      : agentSelector
    await expect(selector).toBeVisible({ timeout: 10_000 })
    await selector.click()
    const menu = this.page.locator('[role="menu"]').last()
    await expect(menu).toBeVisible({ timeout: 10_000 })
    await menu.locator('[role="menuitem"]', { hasText: label }).first().click()
    await this.page.keyboard.press('Escape')
    if (await menu.isVisible().catch(() => false)) {
      await this.page.keyboard.press('Escape')
    }
    await expect(menu).toBeHidden({ timeout: 10_000 })
  }

  /** Asserts a provider target is not offered by the composer's target picker. */
  async expectProviderNotOffered(name: string): Promise<void> {
    if (await this.executionTargetPicker().isVisible().catch(() => false)) {
      const content = await this.openExecutionTargetPicker()
      await expect(content.locator('[data-testid^="execution-target-endpoint-"]').filter({ hasText: name })).toHaveCount(0)
      await this.page.keyboard.press('Escape')
      return
    }
    const selector = this.page.locator('[data-testid="provider-model-selector"], [data-testid="agent-selector"]')
      .filter({ visible: true })
      .first()
    await selector.click()
    const menu = this.page.locator('[role="menu"]').last()
    await expect(menu).toBeVisible({ timeout: 10_000 })
    await expect(menu.locator('[role="menuitem"]', { hasText: name })).toHaveCount(0)
  }

  async selectPermissionMode(label: string | RegExp): Promise<void> {
    const control = this.entry().getByRole('button', {
      name: /Full access|完全访问|Acceso completo|フルアクセス|Accept edits|接受编辑|Aceptar ediciones|編集を承認|Approval required|需要审批|Requiere aprobación|承認が必要/i,
    }).first()
    await expect(control).toBeVisible({ timeout: 10_000 })
    await control.click()
    const menu = this.page.locator('[role="menu"]').last()
    await expect(menu).toBeVisible({ timeout: 10_000 })
    await menu.locator('[role="menuitemradio"]', { hasText: label }).first().click()
    await expect(control).toContainText(label, { timeout: 10_000 })
  }
}

export class ChatPage {
  constructor(private readonly page: Page) {}

  view(): Locator {
    return this.page.locator('[data-testid="chat-view"]').filter({ visible: true }).first()
  }

  async waitVisible(timeout = CHAT_TIMEOUT): Promise<Locator> {
    const view = this.view()
    await expect(view).toBeVisible({ timeout })
    return view
  }

  async waitStatus(status: string, timeout = CHAT_TIMEOUT): Promise<Locator> {
    const view = await this.waitVisible(timeout)
    await expect(view).toHaveAttribute('data-chat-status', status, { timeout })
    return view
  }

  async sessionId(): Promise<string> {
    const view = await this.waitVisible()
    const id = await view.getAttribute('data-chat-session-id')
    if (!id) {
      throw new Error('Expected chat view to expose data-chat-session-id')
    }
    return id
  }

  lastAssistantBubble(): Locator {
    return this.page.locator('[data-testid="message-bubble-assistant"]').last()
  }

  async expectAssistantVisible(timeout = CHAT_TIMEOUT): Promise<Locator> {
    const bubble = this.lastAssistantBubble()
    await expect(bubble).toBeVisible({ timeout })
    return bubble
  }

  async expectAssistantContains(text: string | RegExp, timeout = CHAT_TIMEOUT): Promise<void> {
    await expect(await this.expectAssistantVisible(timeout)).toContainText(text, { timeout })
  }

  async expectQuickQuestionContains(text: string | RegExp, timeout = CHAT_TIMEOUT): Promise<void> {
    const slot = this.page.locator('[data-testid="quick-question-slot"]').filter({ visible: true }).first()
    await expect(slot).toBeVisible({ timeout })
    await expect(slot).toContainText(text, { timeout })
  }

  async expectQuickQuestionGone(timeout = CHAT_TIMEOUT): Promise<void> {
    await expect(this.page.locator('[data-testid="quick-question-slot"]')).toHaveCount(0, { timeout })
  }

  async expectUserMessage(text: string | RegExp, timeout = CHAT_TIMEOUT): Promise<void> {
    await expect(this.page.locator('[data-testid="message-bubble-user"]').filter({ hasText: text }).last())
      .toBeVisible({ timeout })
  }

  async editLastUserMessage(): Promise<void> {
    const userBubble = this.page.locator('[data-testid="message-bubble-user"]').last()
    await expect(userBubble).toBeVisible({ timeout: CHAT_TIMEOUT })
    await userBubble.hover()
    const edit = userBubble.locator('[data-testid="chat-edit-previous-btn"]')
    await expect(edit).toBeVisible({ timeout: CHAT_TIMEOUT })
    await expect(edit).toBeEnabled()
    await edit.click()
    await expect(this.page.locator('[data-testid="chat-edit-last-message-indicator"]')).toBeVisible({ timeout: CHAT_TIMEOUT })
  }

  async expectComposerContains(text: string | RegExp): Promise<void> {
    await expect(this.composer()).toContainText(text, { timeout: CHAT_TIMEOUT })
  }

  async expectNoUserMessage(text: string | RegExp): Promise<void> {
    await expect(this.page.locator('[data-testid="message-bubble-user"]').filter({ hasText: text })).toHaveCount(0, { timeout: CHAT_TIMEOUT })
  }

  async expectNoAssistantMessage(text: string | RegExp): Promise<void> {
    await expect(this.page.locator('[data-testid="message-bubble-assistant"]').filter({ hasText: text })).toHaveCount(0, { timeout: CHAT_TIMEOUT })
  }

  errorBanner(): Locator {
    return this.page.locator('[data-testid="chat-error-banner"]')
  }

  async expectNoError(): Promise<void> {
    await expect(this.errorBanner()).toHaveCount(0)
  }

  /**
   * Prefer exact failure string in the chat error banner / transcript.
   */
  async expectErrorContains(
    text: string,
    options: { timeout?: number } = {},
  ): Promise<void> {
    const timeout = options.timeout ?? CHAT_TIMEOUT
    const view = await this.waitVisible(timeout)
    await expect.poll(async () => {
      const bannerText = (await this.errorBanner().textContent().catch(() => '')) ?? ''
      const viewText = (await view.textContent().catch(() => '')) ?? ''
      const combined = `${bannerText}\n${viewText}`
      return combined.includes(text)
    }, { timeout }).toBe(true)
  }

  stopButton(): Locator {
    return this.view().locator('[data-testid="chat-stop-btn"]')
  }

  async stop(): Promise<void> {
    const btn = this.stopButton()
    await expect(btn).toBeVisible({ timeout: CHAT_TIMEOUT })
    await btn.click()
  }

  async expectStopGone(timeout = CHAT_TIMEOUT): Promise<void> {
    await expect(this.stopButton()).toHaveCount(0, { timeout })
  }

  /**
   * Stop must fully settle — not "chrome looks stopped while the Query keeps thrashing".
   * Old Claude Agent cancel left `data-chat-status=error`, flooded
   * `[ede_diagnostic] … stop_reason=null` / `No active run stream`, and left Send disabled.
   */
  async expectStopSettledConsistent(timeout = CHAT_TIMEOUT): Promise<void> {
    const view = await this.waitVisible(timeout)

    // Explicitly reject the old stop-path failure mode (`error` limbo), not only "not streaming".
    await expect
      .poll(async () => view.getAttribute('data-chat-status'), { timeout })
      .toBe('idle')
    await expect(view).not.toHaveAttribute('data-chat-status', 'error')
    await expect(view).not.toHaveAttribute('data-chat-status', 'streaming')
    await expect(this.stopButton()).toHaveCount(0, { timeout })

    const sessionId = await view.getAttribute('data-chat-session-id')
    if (!sessionId) {
      throw new Error('Expected chat view to expose data-chat-session-id after stop')
    }

    // Sidebar must not keep a running spinner for this session.
    await expect(this.page.locator(`[data-testid="session-running-indicator-${sessionId}"]`))
      .toHaveCount(0, { timeout })

    // Assistant bubble (if any) must not still claim streaming.
    const assistant = this.page.locator('[data-testid="message-bubble-assistant"]').last()
    if (await assistant.count() > 0) {
      await expect(assistant).toHaveAttribute('data-message-streaming', 'false', { timeout })
    }

    // Session must be usable again — old stop left the session in `error` limbo where
    // further prompts could not start. Empty composer keeps Send disabled by design,
    // so probe with a single character.
    await this.fillComposer('x')
    await expect(this.sendButton()).toBeEnabled({ timeout })
    await this.fillComposer('')
  }

  /**
   * Watch console during Stop. A clean abort must not flood stop-path diagnostics
   * that mean the Claude Query is still emitting broken empty results.
   */
  beginStopPathConsoleWatch(): { stopPathErrors: string[], dispose: () => void } {
    const stopPathErrors: string[] = []
    const onConsole = (msg: { text: () => string }) => {
      const text = msg.text()
      if (
        /\[ede_diagnostic\]/i.test(text)
        || /No active run stream was found for this session/i.test(text)
        || /failed to cancel server chat response/i.test(text)
      ) {
        stopPathErrors.push(text.slice(0, 300))
      }
    }
    this.page.on('console', onConsole)
    return {
      stopPathErrors,
      dispose: () => {
        this.page.off('console', onConsole)
      },
    }
  }

  async expectNoStopPathConsoleErrors(errors: readonly string[]): Promise<void> {
    expect(
      errors,
      `Stop must fully abort the Claude Query; got stop-path console errors:\n${errors.join('\n')}`,
    ).toEqual([])
  }

  composer(): Locator {
    return this.page.locator('[data-testid="chat-composer-textarea"], [data-testid="chat-textarea"]')
      .filter({ visible: true })
      .first()
  }

  sendButton(): Locator {
    return this.page.locator('[data-testid="chat-send-btn"]').filter({ visible: true }).first()
  }

  async fillComposer(text: string): Promise<void> {
    await fillPromptEditor(this.composer(), text)
  }

  async sendFromComposer(): Promise<void> {
    const button = this.sendButton()
    await expect(button).toBeEnabled({ timeout: READY_TIMEOUT })
    await button.click()
  }

  async fillAndSend(text: string): Promise<void> {
    await this.fillComposer(text)
    await this.sendFromComposer()
  }

  queueList(): Locator {
    return this.page.locator('[data-testid="chat-queue-list"]')
  }

  queueItem(text: string): Locator {
    return this.queueList().locator('[data-testid="chat-queue-item"]').filter({ hasText: text })
  }

  async expectQueued(text: string): Promise<void> {
    await expect(this.queueItem(text)).toBeVisible({ timeout: CHAT_TIMEOUT })
  }

  async expectNotQueued(text: string): Promise<void> {
    await expect(this.queueItem(text)).toHaveCount(0, { timeout: CHAT_TIMEOUT })
  }

  async expectQueueOrder(texts: readonly string[]): Promise<void> {
    const items = this.queueList().locator('[data-testid="chat-queue-item"]')
    await expect(items).toHaveCount(texts.length, { timeout: CHAT_TIMEOUT })
    for (const [index, text] of texts.entries()) {
      await expect(items.nth(index)).toContainText(text, { timeout: CHAT_TIMEOUT })
    }
  }

  async editQueuedMessage(currentText: string, nextText: string): Promise<void> {
    const item = this.queueItem(currentText)
    await expect(item).toBeVisible({ timeout: CHAT_TIMEOUT })
    await item.locator('[data-testid="chat-queue-item-edit"]').click()
    await this.expectComposerContains(currentText)
    await this.fillComposer(nextText)
    await this.sendFromComposer()
    await this.expectNotQueued(currentText)
    await this.expectQueued(nextText)
  }

  async moveQueuedMessageUp(text: string): Promise<void> {
    const item = this.queueItem(text)
    await expect(item).toBeVisible({ timeout: CHAT_TIMEOUT })
    await item.locator('[data-testid="chat-queue-item-move-up"]').click()
  }

  async cancelQueuedMessage(text: string): Promise<void> {
    const item = this.queueItem(text)
    await expect(item).toBeVisible({ timeout: CHAT_TIMEOUT })
    await item.locator('[data-testid="chat-queue-item-cancel"]').click()
    await this.expectNotQueued(text)
  }

  sessionItem(sessionId: string): Locator {
    return this.page.locator(`[data-testid="session-item-${sessionId}"]`)
  }

  async waitForSessionInSidebar(sessionId: string, timeout = 10_000): Promise<void> {
    await expect(this.sessionItem(sessionId)).toBeVisible({ timeout })
  }

  async expectSessionTitle(sessionId: string, title: string, timeout = CHAT_TIMEOUT): Promise<void> {
    await expect(this.page.locator(`[data-testid="session-title-${sessionId}"]`)).toHaveText(title, { timeout })
  }

  async openSession(sessionId: string): Promise<void> {
    const item = this.sessionItem(sessionId)
    await expect(item).toBeVisible({ timeout: CHAT_TIMEOUT })
    await item.click()
    await expect(this.view()).toHaveAttribute('data-chat-session-id', sessionId, { timeout: CHAT_TIMEOUT })
  }

  async openSessionMenu(sessionId: string): Promise<void> {
    await dismissTransientOverlays(this.page)
    const item = this.sessionItem(sessionId)
    await expect(item).toBeVisible({ timeout: 10_000 })
    await item.hover()
    const trigger = this.page.locator(`[data-testid="session-menu-trigger-${sessionId}"]`)
    await expect(trigger).toBeVisible({ timeout: 10_000 })
    await trigger.click()
  }

  async clickSessionMenuAction(
    sessionId: string,
    action: 'toggle-pin' | 'copy-markdown' | 'export-zip' | 'archive' | 'rename' | 'regenerate-title',
  ): Promise<void> {
    const locator = this.page.locator(`[data-testid="session-menu-${action}-${sessionId}-context"]`)
    await expect(locator).toBeVisible({ timeout: 10_000 })
    await locator.click()
  }

  async expandExecutionDetails(assistantBubble?: Locator): Promise<Locator> {
    const bubble = assistantBubble ?? await this.expectAssistantVisible()
    let foldButton = bubble.getByRole('button', { name: 'Show execution details' })
    if (await foldButton.count() === 0) {
      foldButton = this.view().getByRole('button', { name: 'Show execution details' }).last()
    }
    if (await foldButton.count() > 0) {
      await foldButton.click()
    }
    let worked = bubble.getByRole('button').filter({ hasText: /^Worked/ }).first()
    if (await worked.count() === 0) {
      worked = this.view().getByRole('button').filter({ hasText: /^Worked/ }).last()
    }
    if (await worked.count() > 0) {
      const expanded = await worked.getAttribute('aria-expanded')
      if (expanded !== 'true') {
        await worked.click()
      }
    }
    return bubble
  }

  async openReasoningEntry(): Promise<Locator> {
    const bubble = await this.expandExecutionDetails()
    let legacy = bubble.locator('[data-testid="chat-reasoning-toggle"]').last()
    if (await legacy.count() === 0) {
      legacy = this.view().locator('[data-testid="chat-reasoning-toggle"]').last()
    }
    if (await legacy.count() > 0) {
      await expect(legacy).toBeVisible({ timeout: 10_000 })
      await legacy.click()
      return bubble
    }
    const feed = this.view().locator('[data-testid="chat-activity-feed"]').last()
    await expect(feed).toBeVisible({ timeout: 10_000 })
    const feedSummary = feed.locator('button').first()
    if (await feedSummary.count() > 0) {
      const expanded = await feedSummary.getAttribute('aria-expanded')
      if (expanded !== 'true') {
        await feedSummary.click()
      }
    }
    const reasoningRow = feed.getByRole('button').filter({ hasText: /Thought|Thinking|Reasoning/i }).first()
    await expect(reasoningRow).toBeVisible({ timeout: 10_000 })
    await reasoningRow.click()
    return bubble
  }

  async expectThoughtEntryVisible(): Promise<void> {
    await this.expandExecutionDetails()
    const feed = this.view().locator('[data-testid="chat-activity-feed"]').last()
    await expect(feed).toBeVisible({ timeout: 10_000 })
    await expect(feed).toContainText(/Thought|Thinking|Reasoning/i, { timeout: 10_000 })
  }

  async expectReasoningContains(text: string): Promise<void> {
    const bubble = await this.expectAssistantVisible()
    await this.expandExecutionDetails(bubble)
    const legacy = bubble.locator('[data-testid="chat-reasoning-content"]').last()
    if (await legacy.count() > 0) {
      await expect(legacy).toBeVisible({ timeout: 10_000 })
      await expect(legacy).toContainText(text, { timeout: 10_000 })
      return
    }
    const feed = this.view().locator('[data-testid="chat-activity-feed"]').last()
    await expect(feed).toContainText(text, { timeout: 10_000 })
  }

  async expectActivityContains(text: string | RegExp, timeout = CHAT_TIMEOUT): Promise<void> {
    await this.waitStatus('idle', timeout)
    const bubble = await this.expectAssistantVisible(timeout)
    await this.expandExecutionDetails(bubble)
    const feed = this.view().locator('[data-testid="chat-activity-feed"]').last()
    await expect(feed).toBeVisible({ timeout })
    // Collapsed feed only shows the summary verb (e.g. "Explored 1 file").
    const feedSummary = feed.locator('button').first()
    if (await feedSummary.count() > 0) {
      const expanded = await feedSummary.getAttribute('aria-expanded')
      if (expanded !== 'true') {
        await feedSummary.click()
      }
    }
    await expect(feed).toContainText(text, { timeout })
  }

  /** Expand one tool entry row inside the activity feed so its details render. */
  async expandActivityEntry(entryText: string | RegExp): Promise<void> {
    const bubble = await this.expectAssistantVisible()
    await this.expandExecutionDetails(bubble)
    const feed = this.view().locator('[data-testid="chat-activity-feed"]').last()
    const row = feed.getByRole('button').filter({ hasText: entryText }).first()
    await expect(row).toBeVisible({ timeout: 10_000 })
    if (await row.getAttribute('aria-expanded') === 'false') {
      await row.click()
    }
  }

  async toolCallBlock(toolName: string): Promise<Locator> {
    const bubble = await this.expectAssistantVisible()
    let block = this.page.locator(`[data-testid^="chat-tool-call-"][data-tool-name="${toolName}"]`).first()
    if (await block.count() === 0) {
      await this.expandExecutionDetails(bubble)
      block = this.page.locator(`[data-testid^="chat-tool-call-"][data-tool-name="${toolName}"]`).first()
    }
    await expect(block).toBeVisible({ timeout: 10_000 })
    return block
  }

  artifactPreview(title: string, revision: number): Locator {
    return this.view()
      .locator('[data-testid="chat-artifact-preview"]')
      .filter({ hasText: title })
      .filter({ hasText: `rev ${revision}` })
      .last()
  }

  async expectArtifactPreview(title: string, artifactId: string, revision: number): Promise<void> {
    const preview = this.artifactPreview(title, revision)
    await expect(preview).toBeVisible({ timeout: CHAT_TIMEOUT })
    await expect(preview).toContainText(artifactId)
  }

  async openArtifact(title: string, revision: number): Promise<void> {
    const preview = this.artifactPreview(title, revision)
    await expect(preview).toBeVisible({ timeout: CHAT_TIMEOUT })
    await preview.click()
    await expect(this.page.locator('[data-testid="browser-panel"]')).toBeVisible({ timeout: CHAT_TIMEOUT })
  }

  async expectArtifactPanel(input: {
    title: string
    artifactId: string
    revision: number
    content: string
  }): Promise<void> {
    const panel = this.page.locator('[data-testid="browser-panel"]')
    await expect(panel).toBeVisible({ timeout: CHAT_TIMEOUT })
    await expect(panel).toContainText(input.title, { timeout: CHAT_TIMEOUT })
    await expect(panel).toContainText(input.artifactId, { timeout: CHAT_TIMEOUT })
    await expect(panel).toContainText(`rev ${input.revision}`, { timeout: CHAT_TIMEOUT })
    await expect(panel).toContainText(input.content, { timeout: CHAT_TIMEOUT })
  }

  async expectArtifactPanelExcludes(content: string): Promise<void> {
    await expect(this.page.locator('[data-testid="browser-panel"]')).not.toContainText(content, {
      timeout: CHAT_TIMEOUT,
    })
  }
}

export class ApprovalPage {
  constructor(private readonly page: Page) {}

  card(): Locator {
    return this.page.locator('[data-testid="approval-card"]')
  }

  async waitVisible(timeout = 20_000): Promise<void> {
    await expect(this.card()).toBeVisible({ timeout })
  }

  async allow(): Promise<void> {
    await this.clickResponse('[data-testid="approval-allow-btn"]')
  }

  async deny(): Promise<void> {
    await this.clickResponse('[data-testid="approval-deny-btn"]')
  }

  private async clickResponse(selector: string): Promise<void> {
    const button = this.page.locator(selector)
    await expect(button).toBeVisible()
    try {
      await button.click()
    }
    catch (error) {
      if (await this.card().isVisible()) {
        throw error
      }
    }
  }

  async expectHidden(timeout = 20_000): Promise<void> {
    await expect(this.card()).toBeHidden({ timeout })
  }

  async expectContains(text: string | RegExp, timeout = 10_000): Promise<void> {
    await expect(this.card()).toContainText(text, { timeout })
  }
}
