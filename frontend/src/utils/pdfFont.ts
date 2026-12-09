import type { jsPDF } from "jspdf"
import i18n from "@/i18n/config"

const PDF_FONT_LOAD_TIMEOUT_MS = 10_000
const PDF_FONT_FILE = "onest-latin-cyrillic-400.ttf"
const PDF_FONT_FAMILY = "OnestLatinCyrillic"
const BASE64_CHUNK_SIZE = 0x4000

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer)
  let binary = ""

  for (let offset = 0; offset < bytes.length; offset += BASE64_CHUNK_SIZE) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + BASE64_CHUNK_SIZE))
  }

  return btoa(binary)
}

async function loadPdfFont(fontUrl: string, label: string): Promise<ArrayBuffer> {
  const controller = new AbortController()
  let rejectTimeout!: (reason: Error) => void
  const timeout = new Promise<never>((_resolve, reject) => {
    rejectTimeout = reject
  })
  const timeoutId = setTimeout(() => {
    rejectTimeout(new Error(i18n.t("common:errors.pdfFontTimeout", { label })))
    controller.abort()
  }, PDF_FONT_LOAD_TIMEOUT_MS)
  const request = async () => {
    const response = await fetch(fontUrl, { signal: controller.signal })
    if (controller.signal.aborted) {
      throw new Error(i18n.t("common:errors.pdfFontTimeout", { label }))
    }
    if (!response.ok) throw new Error(i18n.t("common:errors.pdfFontLoad", { label }))
    return response.arrayBuffer()
  }

  try {
    const reqPromise = request()
    void reqPromise.catch(() => undefined)
    return await Promise.race([reqPromise, timeout])
  } finally {
    clearTimeout(timeoutId)
  }
}

export async function registerPdfFont(pdf: jsPDF, label = i18n.t("activity:title")): Promise<void> {
  const { default: fontUrl } = await import("@/assets/fonts/onest-latin-cyrillic-400.ttf?url")
  const fontBase64 = arrayBufferToBase64(await loadPdfFont(fontUrl, label))
  pdf.addFileToVFS(PDF_FONT_FILE, fontBase64)
  pdf.addFont(PDF_FONT_FILE, PDF_FONT_FAMILY, "normal")
  pdf.setFont(PDF_FONT_FAMILY, "normal")
}
