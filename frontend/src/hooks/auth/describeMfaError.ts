import { isAxiosError } from "axios"
import type { TFunction } from "i18next"

import { describeRateLimit } from "@/features/auth/serverErrors"

/**
 * The localized message for a failed MFA request. The MFA endpoints answer with
 * fixed English `detail` text, so the UI never shows it: a 429 reads as on the
 * other auth forms (localized, with the Retry-After wait), a failure without a
 * response or with a 5xx status asks to try later, and any other rejection uses
 * the caller's own localized copy. An error raised by the client itself already
 * carries a localized message.
 */
export const describeMfaError = (error: unknown, t: TFunction, rejected: string): string => {
  if (!isAxiosError(error))
    return error instanceof Error && error.message ? error.message : rejected
  const rateLimited = describeRateLimit(error, t)
  if (rateLimited !== null) return rateLimited
  const status = error.response?.status
  return status === undefined || status >= 500 ? t("auth:messages.serviceUnavailable") : rejected
}
