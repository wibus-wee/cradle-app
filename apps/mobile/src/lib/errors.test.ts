import { describe, expect, it } from 'vitest'

import { CradleApiError, errorMessage } from './errors'

describe('mobile API error messages', () => {
  it('distinguishes a missing access token from a rejected token', () => {
    const unauthorized = new CradleApiError('Unauthorized', 401)

    expect(errorMessage(unauthorized, { hasAccessToken: false }))
      .toBe('This server requires an access token. Add one and try again.')
    expect(errorMessage(unauthorized, { hasAccessToken: true }))
      .toBe('The server rejected this access token.')
  })
})
