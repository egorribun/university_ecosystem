/**
 * activityExport.ts — Multi-format export utilities for Activity page.
 * Follows scheduleExport.ts pattern. Dynamic imports only.
 */
import { logError } from "@/app/logger"
import i18n from "@/i18n/config"
import { formatDate } from "./date"
import {
  loadImageWithTimeout,
  resolveExportLocale,
  type ExportResult,
  type PdfExportOptions,
} from "./exportHelpers"
import { registerPdfFont } from "./pdfFont"

export type { ExportResult, PdfExportOptions }

function shouldIncludeExportNode(node: Node): boolean {
  return !(node instanceof Element) || !node.classList.contains("print:hidden")
}

export async function exportActivityAsPng(
  element: HTMLElement,
  filename = "activity.png"
): Promise<ExportResult> {
  try {
    const { toPng } = await import("html-to-image")
    const dataUrl = await toPng(element, { pixelRatio: 2, filter: shouldIncludeExportNode })
    const a = document.createElement("a")
    a.href = dataUrl
    a.download = filename
    a.click()
    return { success: true }
  } catch (err) {
    const message = err instanceof Error ? err.message : "PNG export failed"
    logError("[activityExport] PNG export failed:", message)
    return { success: false, error: message }
  }
}

export async function exportActivityAsPdf(
  element: HTMLElement,
  title = i18n.t("activity:title"),
  filename = "activity.pdf",
  options?: PdfExportOptions
): Promise<ExportResult> {
  try {
    const [{ toPng }, { jsPDF }] = await Promise.all([import("html-to-image"), import("jspdf")])

    const dataUrl = await toPng(element, { pixelRatio: 2, filter: shouldIncludeExportNode })
    const img = await loadImageWithTimeout(dataUrl)

    const pdf = new jsPDF({
      orientation: img.width > img.height ? "landscape" : "portrait",
      unit: "mm",
      format: "a4",
    })

    const pageWidth = pdf.internal.pageSize.getWidth()
    const pageHeight = pdf.internal.pageSize.getHeight()

    await registerPdfFont(pdf)

    pdf.setFontSize(14)
    pdf.text(title, 10, 12)
    pdf.setFontSize(8)
    const headerDate = formatDate(
      new Date(),
      options?.timeZone ? { timeZone: options.timeZone } : {},
      resolveExportLocale(options?.language)
    )
    pdf.text(headerDate, 10, 17)

    const margin = 10
    const availableWidth = pageWidth - margin * 2
    const availableHeight = pageHeight - 25 - margin
    const scale = Math.min(availableWidth / img.width, availableHeight / img.height)
    const scaledWidth = img.width * scale
    const scaledHeight = img.height * scale

    pdf.addImage(dataUrl, "PNG", margin, 22, scaledWidth, scaledHeight)
    pdf.save(filename)
    return { success: true }
  } catch (err) {
    const message = err instanceof Error ? err.message : "PDF export failed"
    logError("[activityExport] PDF export failed:", message)
    return { success: false, error: message }
  }
}
