import type { TrustedHTML, TrustedTypePolicyFactory } from "trusted-types/lib"
import { logWarning } from "@/app/logger"
import { escapeTextAngles } from "@/utils/htmlTags"
import { htmlToPlainText } from "@/utils/htmlText"
import { ensureWasmSanitizerInitialized } from "@/utils/wasmSanitizer"

import { sanitize_rich_text, strip_html } from "wasm-sanitizer"

type TrustedPolicy = ReturnType<TrustedTypePolicyFactory["createPolicy"]>

// Configuration handled entirely in Wasm Rust code

type TrustedTypesWindow = Window & {
  trustedTypes?: TrustedTypePolicyFactory
  __dompurifyNewsPolicy?: TrustedPolicy | false
}

const createPolicy = async (windowInstance: TrustedTypesWindow): Promise<TrustedPolicy | null> => {
  if (!windowInstance.trustedTypes) return null
  if (windowInstance.__dompurifyNewsPolicy === false) return null
  if (windowInstance.__dompurifyNewsPolicy) return windowInstance.__dompurifyNewsPolicy

  try {
    windowInstance.__dompurifyNewsPolicy = windowInstance.trustedTypes.createPolicy(
      "dompurify-news",
      {
        createHTML: (dirty: string) => sanitize_rich_text(dirty),
      }
    )
  } catch (error) {
    logWarning("Unable to create dompurify-news trusted types policy", { error })
    windowInstance.__dompurifyNewsPolicy = false
  }
  return windowInstance.__dompurifyNewsPolicy || null
}

const escapeHtml = (value: string): string =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;")

export const sanitizeNewsHtml = async (
  dirty: string | null | undefined
): Promise<string | TrustedHTML> => {
  const source = dirty ?? ""

  if (typeof window !== "undefined") {
    if (!(await ensureWasmSanitizerInitialized())) return escapeHtml(htmlToPlainText(source))
    const windowInstance = window as TrustedTypesWindow
    const policy = await createPolicy(windowInstance)
    if (policy) {
      try {
        return policy.createHTML(source)
      } catch {
        return escapeHtml(htmlToPlainText(source))
      }
    }
  }
  try {
    return sanitize_rich_text(source)
  } catch {
    // WASM fallback — render escaped text only when wasm-sanitizer unavailable.
    return escapeHtml(htmlToPlainText(source))
  }
}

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

const TELEGRAM_HOSTS = new Set(["t.me", "telegram.me"])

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

export const sanitizeEmailAddress = (raw: string | null | undefined): string => {
  // Runtime values are coerced; null and undefined become "null"/"undefined",
  // which the address pattern rejects like any other non-address.
  const email = String(raw).trim()
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : ""
}

export const sanitizeTelegramUrl = (raw: string | null | undefined): string => {
  if (!raw) return ""
  const trimmed = String(raw).trim()

  if (trimmed.startsWith("http")) {
    // URL.hostname is already lower-case.
    const parsed = parseHttpUrl(trimmed)
    return parsed && TELEGRAM_HOSTS.has(parsed.hostname) ? parsed.toString() : ""
  }

  const withoutPrefix = trimmed.replace(/^@+/, "")
  // Validate Telegram username format — [a-zA-Z0-9_]{5,32}
  // Rejects path-traversal attempts like "../../admin" or empty strings.
  if (!/^[a-zA-Z0-9_]{5,32}$/.test(withoutPrefix)) return ""
  return `https://t.me/${withoutPrefix}`
}
