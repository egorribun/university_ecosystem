import i18n from "@/i18n/config"
import { localeMeta } from "@/i18n/metadata"

export interface ExportResult {
  success: boolean
  error?: string
}

export interface PdfExportOptions {
  language?: string
  timeZone?: string | null
}

export function resolveExportLocale(language?: string): string {
  const active = (language ?? i18n.language).toLowerCase()
  return active.startsWith("ru") ? localeMeta.ru.formatterLocale : localeMeta.en.formatterLocale
}

const IMAGE_LOAD_TIMEOUT_MS = 10_000

/** Load an image from dataUrl with a timeout to prevent hangs. */
export function loadImageWithTimeout(
  src: string,
  timeoutMs = IMAGE_LOAD_TIMEOUT_MS
): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image()
    const timer = setTimeout(() => {
      img.onload = null
      img.onerror = null
      reject(new Error("Image load timed out"))
    }, timeoutMs)
    img.onload = () => {
      clearTimeout(timer)
      resolve(img)
    }
    img.onerror = () => {
      clearTimeout(timer)
      reject(new Error("Image load failed"))
    }
    img.src = src
  })
}
