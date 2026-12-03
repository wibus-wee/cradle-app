export class CradleApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message)
    this.name = 'CradleApiError'
  }
}

export function errorMessage(error: Error, { hasAccessToken = true }: { hasAccessToken?: boolean } = {}): string {
  if (error instanceof CradleApiError && error.status === 401) {
    return hasAccessToken
      ? 'The server rejected this access token.'
      : 'This server requires an access token. Add one and try again.'
  }
  if (error instanceof TypeError) {
    return 'The server could not be reached from this device.'
  }
  return error.message
}
