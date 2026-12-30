/**
 * @fileoverview — i18n locale resolver for TanStack Router loaders.
 *
 * Loaders run in BOTH server (SSR / build-time prerender) and client (SPA
 * navigation) contexts. This helper resolves the user's language from the
 * appropriate source per environment:
 *
 *   SSR path: `globalThis.__ssrLangGetter__` (wired in
 *     `src/server.ts` from the client-readable `ue:language` cookie via AsyncLocalStorage).
 *   - Client path: `ue:language` cookie, then `localStorage.getItem("ue:language")`
 *     (mirror of the cookie set by `src/contexts/LanguageContext.tsx`), then
 *     `window.__UE_SELECTED_LANG__`. Cookie and storage reads are guarded for
 *     Safari private browsing and restricted frames.
 *   - Fallback: `"ru"` (matches `fallbackLng` in `i18n/metadata.ts` +
 *     ResolvedLang default in `src/ssrTheme.ts:resolveLang`).
 *
 * Used per-route SSR loaders for /events, /events/$id, /news,
 * /news/$id to choose the correct cursor-pagination cache key for
 * prefetchInfiniteQuery / ensureQueryData calls.
 */
import type { ResolvedLang } from "@/ssrTheme"

const STORAGE_KEY = "ue:language"
const DEFAULT_LANG: ResolvedLang = "ru"
const COOKIE_LANG_PATTERN = /(?:^|;\s*)ue:language=(ru|en)(?:;|$)/

const readCookieLang = (): ResolvedLang | null => {
  if (typeof document === "undefined") return null
  try {
    const match = document.cookie.match(COOKIE_LANG_PATTERN)
    if (!match) return null
    return match[1] === "en" ? "en" : "ru"
  } catch {
    // Restricted frame or sandboxed document — cookie access can throw SecurityError
    return null
  }
}

const readStoredLang = (): ResolvedLang | null => {
  try {
    const stored = localStorage.getItem(STORAGE_KEY)
    return stored === "en" || stored === "ru" ? stored : null
  } catch {
    // Safari private browsing — localStorage throws on access
    return null
  }
}

const readSelectedLang = (): ResolvedLang | null => {
  const selected = window.__UE_SELECTED_LANG__
  return selected === "en" || selected === "ru" ? selected : null
}

export const resolveLoaderLang = (): ResolvedLang => {
  // SSR path — server.ts populates the getter per-request from the
  // `ue:language` cookie. During build-time prerender the request has no
  // cookie header, getter returns DEFAULT_LANG.
  const ssrLang = globalThis.__ssrLangGetter__?.()
  if (ssrLang) return ssrLang

  // Client path — read the `ue:language` cookie, then localStorage, then the
  // boot-time `window.__UE_SELECTED_LANG__` fallback. Cookie and storage reads
  // are guarded for Safari private browsing and restricted frames.
  if (typeof window !== "undefined") {
    const cookieLang = readCookieLang()
    if (cookieLang) return cookieLang

    const storedLang = readStoredLang()
    if (storedLang) return storedLang

    const selectedLang = readSelectedLang()
    if (selectedLang) return selectedLang
  }

  return DEFAULT_LANG
}
