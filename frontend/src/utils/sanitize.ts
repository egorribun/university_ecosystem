import { escapeTextAngles } from "@/utils/htmlTags"
import { htmlToPlainText } from "@/utils/htmlText"
import { ensureWasmSanitizerInitialized } from "@/utils/wasmSanitizer"

import { strip_html } from "wasm-sanitizer"

export const sanitizeNewsText = async (dirty: string | null | undefined): Promise<string> => {
  const source = escapeTextAngles(dirty ?? "")
  if (typeof window !== "undefined" && !(await ensureWasmSanitizerInitialized())) {
    return htmlToPlainText(source)
  }
  try {
    return strip_html(source)
  } catch {
    // WASM fallback — render text only when wasm-sanitizer unavailable.
    return htmlToPlainText(source)
  }
}

/** Parse an absolute or same-origin http(s) URL without embedded credentials. */
const parseHttpUrl = (raw: string | null | undefined): URL | undefined => {
  const trimmed = typeof raw === "string" ? raw.trim() : ""
  if (!trimmed) return undefined
  try {
    // Without a window only absolute URLs parse; relative ones are rejected.
    const base = typeof window === "undefined" ? undefined : window.location.origin
    const parsed = new URL(trimmed, base)
    const protocol = parsed.protocol.toLowerCase()
    if (protocol !== "http:" && protocol !== "https:") return undefined
    if (parsed.username || parsed.password) return undefined
    return parsed
  } catch {
    // A malformed URL is rejected like any other unsafe one.
  }
  return undefined
}

export const sanitizeHttpUrl = (raw: string | null | undefined): string | null =>
  parseHttpUrl(raw)?.toString() ?? null
