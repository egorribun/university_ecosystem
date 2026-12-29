import { isAxiosError } from "axios"

/**
 * Exponential backoff for flaky mobile connections (capped at 10s).
 */
export const defaultQueryRetryDelay = (attempt: number): number =>
  Math.min(1_000 * 2 ** attempt, 10_000)

/**
 * Shared TanStack Query retry policy. Stops immediately on HTTP 429 because the
 * Axios client interceptor already applies Retry-After backoff; retrying on top
 * of it multiplies request traffic during rate limiting.
 */
export const shouldRetryQuery =
  (maxRetries: number) =>
  (failureCount: number, error: unknown): boolean => {
    if (isAxiosError(error) && error.response?.status === 429) {
      return false
    }
    return failureCount < maxRetries
  }
