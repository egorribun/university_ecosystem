/**
 * @fileoverview — i18n locale resolver for TanStack Router loaders.
 *
 * Loaders run in BOTH server (SSR / build-time prerender) and client (SPA
 * navigation) contexts. This helper resolves the user's language from the
 * appropriate source per environment:
 *
 *   SSR path: `globalThis.__ssrLangGetter__` (— wired in
 *     `src/server.ts` from `ue:language` HttpOnly cookie via AsyncLocalStorage).
 *   - Client path: `ue:language` cookie, then `window.__UE_SELECTED_LANG__`,
 *     then `localStorage.getItem("ue:language")` — mirror of the
 *     cookie set by `src/contexts/LanguageContext.tsx`.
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
  const match = document.cookie.match(COOKIE_LANG_PATTERN)
  if (!match) return null
  return match[1] === "en" ? "en" : "ru"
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

  // Client path — read the `ue:language` cookie, then
  // `window.__UE_SELECTED_LANG__`, then the localStorage mirror. Wrapped in
  // try/catch for Safari private-browsing (pattern).
  if (typeof window !== "undefined") {
    const cookieLang = readCookieLang()
    if (cookieLang) return cookieLang

    const selectedLang = readSelectedLang()
    if (selectedLang) return selectedLang

    try {
      // Only English differs from the Russian default.
      if (localStorage.getItem(STORAGE_KEY) === "en") return "en"
    } catch {
      // Safari private browsing — localStorage throws on access
    }
  }

  return DEFAULT_LANG
}
