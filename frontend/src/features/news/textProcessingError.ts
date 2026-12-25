import { isAxiosError } from "axios"
import type { TFunction } from "i18next"

/**
 * The reader's-language message for a news text the server could not process,
 * or null for any other failure. The server's own wording is English only.
 */
export const textProcessingError = (error: unknown, t: TFunction): string | null =>
  isAxiosError(error) &&
  (error.response?.data as { code?: unknown } | undefined)?.code === "text_processing_failed"
    ? t("news:notifications.textProcessingFailed")
    : null
