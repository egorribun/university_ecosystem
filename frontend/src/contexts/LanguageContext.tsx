import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react"
import type { ReactNode } from "react"
import { I18nextProvider } from "react-i18next"
import type { i18n as I18nInstance } from "i18next"
import i18n from "@/i18n/config"
import { fallbackLng, localeMeta, supportedLngs, type SupportedLanguage } from "@/i18n/metadata"
export type { SupportedLanguage } from "@/i18n/metadata"

const storageKey = "ue:language"
// Keep the wire value explicit so the cookie contract cannot drift through a
// partially-mutated unit (365 days in seconds).
const COOKIE_MAX_AGE_SECONDS = 31_536_000

// Wave 127 SW3 — cookie-mirror for SSR language parity. Server reads this
// cookie + exposes via globalThis.__ssrLangGetter__ (W127 SW4); RootShell
// renders <html lang="en"> server-side from the cookie value (W127 SW5),
// matching the client's THEME_INIT_SCRIPT pre-paint state.
//
// Cookie name `ue:language` matches the localStorage storageKey; per RFC 6265
// the `:` character is allowed in cookie names without URL-encoding (token
// grammar excludes only separators like `=`, `;`, ` `). Browsers preserve
// the colon as-is, so server-side parseCookie reads `ue:language` directly.
// Cookie attrs identical to W127 SW2 ThemeContext (Path=/, Lax, 1y, Secure
// on HTTPS).
const setLangCookie = (lang: SupportedLanguage) => {
  const isSecure = typeof location !== "undefined" && location.protocol === "https:"
  const secureAttr = isSecure ? "; Secure" : ""
  document.cookie = `${storageKey}=${encodeURIComponent(lang)}; Path=/; Max-Age=${COOKIE_MAX_AGE_SECONDS}; SameSite=Lax${secureAttr}`
}

const isSupportedLanguage = (value: unknown): value is SupportedLanguage => {
  if (typeof value !== "string") return false
  return supportedLngs.includes(value as SupportedLanguage)
}

const readStoredLanguage = (): SupportedLanguage | null => {
  try {
    const stored = window.localStorage.getItem(storageKey)
    return isSupportedLanguage(stored) ? stored : null
  } catch {
    // Storage can be unavailable in privacy modes; continue with SSR/fallback locale.
    return null
  }
}

const readCookieLanguage = (): SupportedLanguage | null => {
  const match = document.cookie.match(/(?:^|;\s*)ue:language=(ru|en)(?:;|$)/)
  return match ? (match[1] as SupportedLanguage) : null
}

/** Resolve SSR-matching initial language before post-hydration storage reconciliation. */
export const resolveInitialLanguage = (instance: I18nInstance): SupportedLanguage => {
  if (typeof window === "undefined") {
    return isSupportedLanguage(instance.language) ? instance.language : fallbackLng
  }

  const themeInitRan = Reflect.get(window, "__UE_THEME_INIT_SCRIPT_RAN__") === true
  if (themeInitRan) {
    const cookieLang = readCookieLanguage()
    if (cookieLang) return cookieLang
    const isStaticSpa = document.documentElement.getAttribute("data-render-mode") === "static-spa"
    if (isStaticSpa && isSupportedLanguage(window.__UE_SELECTED_LANG__)) {
      return window.__UE_SELECTED_LANG__
    }
    return fallbackLng
  }

  if (isSupportedLanguage(window.__UE_SELECTED_LANG__)) return window.__UE_SELECTED_LANG__

  const stored = readStoredLanguage()
  if (stored) return stored

  return fallbackLng
}

type LanguageContextValue = {
  language: SupportedLanguage
  setLanguage: (language: SupportedLanguage) => void
  available: readonly SupportedLanguage[]
}

const LanguageContext = createContext<LanguageContextValue | undefined>(undefined)

export function LanguageProvider({ children }: { children: ReactNode }) {
  const instance = globalThis.__ssrI18nGetter__?.() ?? i18n
  const [language, setLanguageState] = useState<SupportedLanguage>(() =>
    resolveInitialLanguage(instance)
  )
  const didReconcileStoredRef = useRef(false)

  useEffect(() => {
    const onLanguageChanged = (lng: string) => {
      if (supportedLngs.includes(lng as SupportedLanguage)) {
        setLanguageState(lng as SupportedLanguage)
      }
    }
    instance.on("languageChanged", onLanguageChanged)
    return () => {
      instance.off("languageChanged", onLanguageChanged)
    }
  }, [instance])

  useEffect(() => {
    if (!didReconcileStoredRef.current) {
      didReconcileStoredRef.current = true
      const themeInitRan = Reflect.get(window, "__UE_THEME_INIT_SCRIPT_RAN__") === true
      const isStaticSpa = document.documentElement.getAttribute("data-render-mode") === "static-spa"
      const deferringToStorage = themeInitRan
        ? !readCookieLanguage() && !isStaticSpa
        : !isSupportedLanguage(window.__UE_SELECTED_LANG__)
      if (deferringToStorage) {
        const stored = readStoredLanguage()
        if (stored && stored !== language) {
          setLanguageState(stored)
          return
        }
      }
    }
    void instance.changeLanguage(language)
    const locale = localeMeta[language]
    // dayjs.locale(locale?.dayjsLocale) removed
    // React never executes effects during server rendering, so this callback is
    // intrinsically browser-only. Keeping a second environment guard here hid
    // the actual invariant and created a permanently unreachable branch.
    try {
      window.localStorage.setItem(storageKey, language)
    } catch {
      // Persistence is best-effort; DOM and cookie state must still update.
    }
    window.__UE_SELECTED_LANG__ = language
    document.documentElement.setAttribute("lang", language)
    document.documentElement.setAttribute("dir", locale.dir)
    const body = document.body
    if (body) body.setAttribute("dir", locale.dir)
    // Wave 127 SW3 — cookie-mirror alongside localStorage write
    setLangCookie(language)
  }, [instance, language])

  const setLanguage = useCallback((lng: SupportedLanguage) => {
    setLanguageState(lng)
  }, [])

  const value = useMemo<LanguageContextValue>(
    () => ({ language, setLanguage, available: supportedLngs }),
    [language, setLanguage]
  )

  return (
    <I18nextProvider i18n={instance}>
      <LanguageContext.Provider value={value}>{children}</LanguageContext.Provider>
    </I18nextProvider>
  )
}

export function useLanguage() {
  const context = useContext(LanguageContext)
  if (!context) {
    throw new Error("useLanguage must be used within a LanguageProvider")
  }
  return context
}

export function getLocaleForLanguage(language: SupportedLanguage) {
  return localeMeta[language]?.formatterLocale ?? "en-US"
}
