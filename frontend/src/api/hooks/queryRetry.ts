import { isAxiosError } from "axios"

/**
 * Exponential backoff for flaky mobile connections (capped at 10s).
 */
export const defaultQueryRetryDelay = (attempt: number): number =>
  Math.min(1_000 * 2 ** attempt, 10_000)

/**
 * Shared TanStack Query retry policy. Stops immediately on HTTP 401, 403, and
 * 429: auth failures need re-authentication or permission changes rather than
 * retries, and the Axios client interceptor already applies Retry-After backoff
 * for 429 so retrying on top of it multiplies request traffic.
 */
export const shouldRetryQuery =
  (maxRetries: number) =>
  (failureCount: number, error: unknown): boolean => {
    const status = isAxiosError(error) ? error.response?.status : undefined
    if (status === 401 || status === 403 || status === 429) {
      return false
    }
    return failureCount < maxRetries
  }
