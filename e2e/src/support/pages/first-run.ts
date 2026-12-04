import type { Locator, Page } from '@playwright/test'
import { expect } from '@playwright/test'

const TIMEOUT = 30_000

export class FirstRunPage {
  constructor(private readonly page: Page) {}

  onboarding(): Locator {
    return this.page.locator('[data-testid="onboarding-page"]')
  }

  setupDialog(): Locator {
    return this.page.locator('[data-testid="first-run-setup-dialog"]')
  }

  private providerEndpoint(): Locator {
    return this.page.locator('[data-testid="provider-baseurl"], [data-testid="provider-anthropic-baseurl"]').first()
  }

  private providerSubmit(): Locator {
    return this.page.getByTestId('provider-submit')
  }

  async completeBrandOnboarding(): Promise<void> {
    await expect(this.onboarding()).toBeVisible({ timeout: TIMEOUT })
    await this.onboarding().click()
    await expect(this.onboarding()).toHaveCount(0, { timeout: TIMEOUT })
  }

  async waitForSetupStep(step: 'provider' | 'github' | 'done'): Promise<void> {
    await expect(this.setupDialog()).toBeVisible({ timeout: TIMEOUT })
    await expect(this.setupDialog()).toHaveAttribute('data-setup-step', step, { timeout: TIMEOUT })
  }

  async createAnthropicProvider(input: {
    name: string
    baseUrl: string
    apiKey: string
  }): Promise<void> {
    await this.waitForSetupStep('provider')
    await this.page.locator('[data-testid="provider-preset-anthropic"]').click()

    const name = this.page.locator('[data-testid="provider-name"]')
    const apiKey = this.page.locator('[data-testid="provider-apikey"]')
    await expect(name).toBeVisible({ timeout: TIMEOUT })
    await name.fill(input.name)
    await this.providerEndpoint().fill(input.baseUrl)
    await apiKey.fill(input.apiKey)

    await this.providerSubmit().click()
  }

  async expectProviderConnectionFailure(): Promise<void> {
    const status = this.page.getByTestId('provider-status')
    await expect(status).toHaveAttribute('data-status-ok', 'false', { timeout: TIMEOUT })
    await expect(status).toContainText('Check the endpoint and credentials')
    await expect(this.providerSubmit()).toHaveText('Save and test again')
    await expect(this.providerSubmit()).toBeInViewport({ ratio: 1 })
    await expect(this.providerEndpoint()).toBeEditable()
    await expect(this.page.getByTestId('provider-apikey')).toHaveValue('')
    const keep = this.setupDialog().getByRole('button', { name: 'Keep without verification' })
    await expect(keep).toBeEnabled()
    await expect(keep).toBeInViewport({ ratio: 1 })
    await this.waitForSetupStep('provider')
  }

  async retryAnthropicProvider(baseUrl: string): Promise<void> {
    await this.providerEndpoint().fill(baseUrl)
    await expect(this.setupDialog().getByRole('button', { name: 'Keep without verification' })).toBeDisabled()
    await this.providerSubmit().click()
    await expect(this.page.getByTestId('provider-status')).toHaveAttribute('data-status-ok', 'true', { timeout: TIMEOUT })
    await this.waitForSetupStep('github')
  }

  async replaceProviderKey(apiKey: string): Promise<void> {
    await this.page.getByTestId('provider-apikey').fill(apiKey)
    await this.providerSubmit().click()
  }

  async createBedrockProvider(): Promise<void> {
    await this.waitForSetupStep('provider')
    await this.page.getByTestId('provider-preset-openai').click()
    await this.page.getByTestId('provider-auth-mode-bedrockApiKey').click()
    await this.page.getByTestId('provider-apikey').fill('e2e-bedrock-test-key')
    await this.page.getByTestId('provider-bedrock-region').fill('us-east-1')
    await this.providerSubmit().click()
  }

  async expectVerificationUnavailable(): Promise<void> {
    await this.waitForSetupStep('provider')
    await expect(this.page.getByTestId('provider-status')).toContainText(
      'Cradle can’t verify the connection during setup.',
      { timeout: TIMEOUT },
    )
    await expect(this.providerSubmit()).toHaveCount(0)
    await expect(this.setupDialog().getByRole('button', { name: 'Keep without verification' })).toBeEnabled()
  }

  async keepUnverifiedProvider(): Promise<void> {
    await this.setupDialog().getByRole('button', { name: 'Keep without verification' }).click()
    await this.waitForSetupStep('github')
  }

  async skipGithubAndFinish(): Promise<void> {
    await this.waitForSetupStep('github')
    await this.page.locator('[data-testid="first-run-github-continue"]').click()
    await this.waitForSetupStep('done')
    await this.page.locator('[data-testid="first-run-finish"]').click()
    await expect(this.setupDialog()).toHaveCount(0, { timeout: TIMEOUT })
  }
}
