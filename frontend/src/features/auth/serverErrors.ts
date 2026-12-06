import { isAxiosError } from "axios"

/**
 * Auth endpoints answer with RFC 7807 `detail` text whose wording and locale
 * the form does not control, so the public auth forms show their own
 * translated copy and only the response status selects which one.
 */
export const isRateLimitedAuthError = (error: unknown): boolean =>
  isAxiosError(error) && error.response?.status === 429
