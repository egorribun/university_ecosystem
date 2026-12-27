/**
 * scheduleExport.ts — Multi-format export utilities for schedule.
 * (Idea #9). Supports PDF, PNG, Google Calendar.
 *
 * EXPORT: Replaced html2canvas with html-to-image.
 * html2canvas can't parse CSS Color Level 4 `color()` function
 * (used by Tailwind v4). html-to-image uses SVG foreignObject
 * the browser renders CSS natively, no parser issues.
 */
import { logError } from "@/app/logger"
import i18n from "@/i18n/config"
import { localeMeta } from "@/i18n/metadata"
import { formatDate } from "./date"
import { registerPdfFont } from "./pdfFont"

export interface ExportResult {
  success: boolean
  error?: string
}

export interface PdfExportOptions {
  language?: string
  timeZone?: string | null
}

function resolveExportLocale(language?: string): string {
  const active = (language ?? i18n.language).toLowerCase()
  return active.startsWith("ru") ? localeMeta.ru.formatterLocale : localeMeta.en.formatterLocale
}

const IMAGE_LOAD_TIMEOUT_MS = 10_000

/** Load an image from dataUrl with a timeout to prevent hangs. */
function loadImageWithTimeout(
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

/**
 * Export schedule grid as PNG image.
 * Dynamically imports html-to-image to keep bundle size small.
 */
export async function exportScheduleAsPng(
  gridElement: HTMLElement,
  filename = "schedule.png"
): Promise<ExportResult> {
  try {
    const { toPng } = await import("html-to-image")
    const dataUrl = await toPng(gridElement, { pixelRatio: 2, skipFonts: true })
    const a = document.createElement("a")
    a.href = dataUrl
    a.download = filename
    a.click()
    return { success: true }
  } catch (err) {
    const message = err instanceof Error ? err.message : "PNG export failed"
    logError("[scheduleExport] PNG export failed:", message)
    return { success: false, error: message }
  }
}

/**
 * Export schedule grid as PDF document.
 * Dynamically imports html-to-image + jspdf.
 */
export async function exportScheduleAsPdf(
  gridElement: HTMLElement,
  title = i18n.t("schedule:title.default"),
  filename = "schedule.pdf",
  options?: PdfExportOptions
): Promise<ExportResult> {
  try {
    const [{ toPng }, { jsPDF }] = await Promise.all([import("html-to-image"), import("jspdf")])

    const dataUrl = await toPng(gridElement, { pixelRatio: 2, skipFonts: true })

    // Load image with timeout to prevent hangs
    const img = await loadImageWithTimeout(dataUrl)

    // A4 landscape for wide schedule grids
    const pdf = new jsPDF({
      orientation: img.width > img.height ? "landscape" : "portrait",
      unit: "mm",
      format: "a4",
    })

    const pageWidth = pdf.internal.pageSize.getWidth()
    const pageHeight = pdf.internal.pageSize.getHeight()

    await registerPdfFont(pdf, i18n.t("schedule:title.default"))

    // Title
    pdf.setFontSize(14)
    pdf.text(title, 10, 12)
    pdf.setFontSize(8)
    const headerDate = formatDate(
      new Date(),
      options?.timeZone ? { timeZone: options.timeZone } : {},
      resolveExportLocale(options?.language)
    )
    pdf.text(headerDate, 10, 17)

    // Scale image to fit page with margins
    const margin = 10
    const availableWidth = pageWidth - margin * 2
    const availableHeight = pageHeight - 25 - margin // 25mm for header
    const scale = Math.min(availableWidth / img.width, availableHeight / img.height)
    const scaledWidth = img.width * scale
    const scaledHeight = img.height * scale

    pdf.addImage(dataUrl, "PNG", margin, 22, scaledWidth, scaledHeight)
    pdf.save(filename)
    return { success: true }
  } catch (err) {
    const message = err instanceof Error ? err.message : "PDF export failed"
    logError("[scheduleExport] PDF export failed:", message)
    return { success: false, error: message }
  }
}

export { generateGoogleCalendarUrl, selectGoogleCalendarLesson } from "./scheduleCalendarExport"
