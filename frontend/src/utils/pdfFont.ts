import type { jsPDF } from "jspdf"
import i18n from "@/i18n/config"

const PDF_FONT_LOAD_TIMEOUT_MS = 10_000
const PDF_FONT_FILE = "onest-latin-cyrillic-400.ttf"
const PDF_FONT_FAMILY = "OnestLatinCyrillic"
const BASE64_CHUNK_SIZE = 0x4000

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer)
  const chunks = Array.from({ length: Math.ceil(bytes.length / BASE64_CHUNK_SIZE) }, (_, chunk) =>
    String.fromCharCode(
      ...bytes.subarray(chunk * BASE64_CHUNK_SIZE, (chunk + 1) * BASE64_CHUNK_SIZE)
    )
  )

  return btoa(chunks.join(""))
}

async function loadPdfFont(fontUrl: string, label: string): Promise<ArrayBuffer> {
  const controller = new AbortController()
  const timeoutError = () => new Error(i18n.t("common:errors.pdfFontTimeout", { label }))
  let rejectTimeout!: (reason: Error) => void
  const timeout = new Promise<never>((_resolve, reject) => {
    rejectTimeout = reject
  })
  const timeoutId = setTimeout(() => {
    rejectTimeout(timeoutError())
    controller.abort()
  }, PDF_FONT_LOAD_TIMEOUT_MS)
  const request = async () => {
    const response = await fetch(fontUrl, { signal: controller.signal })
    if (controller.signal.aborted) throw timeoutError()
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
