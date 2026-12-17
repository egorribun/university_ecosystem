import i18next, { type BackendModule, type i18n as I18nInstance, type LoggerModule } from "i18next"
import { initReactI18next } from "react-i18next"

export type NamespaceMap = Record<string, Record<string, unknown>>
export type LocaleResourceMap = Record<string, NamespaceMap>

export interface LazyI18nOptions {
  /** Initial language; pass `null` to omit `lng` during initialization. Defaults to `"en"`. */
  language?: string | null
  /** Optional array populated with every namespace requested from the lazy backend. */
  requestedNamespaces?: string[]
  /** Initial namespaces to load eagerly. Defaults to `[]`. */
  ns?: string[]
  /** Default namespace. Defaults to `false`. */
  defaultNS?: string | false
  /** Forwarded to i18next `returnNull`. Defaults to `false`. */
  returnNull?: boolean
  /** Match regional language tags like `"ru-RU"` to base keys like `"ru"`. Defaults to `true`. */
  matchBaseLanguage?: boolean
  /** Silence i18next logger output for expected missing-namespace probes. Defaults to `true`. */
  quiet?: boolean
}

function isMultiLocaleMap(
  resources: NamespaceMap | LocaleResourceMap,
  language: string | null
): resources is LocaleResourceMap {
  if (language && language in resources) {
    const entry = resources[language]
    return typeof entry === "object" && entry !== null && !Array.isArray(entry)
  }
  const keys = Object.keys(resources)
  return (
    keys.length > 0 &&
    keys.every((key) => /^[a-z]{2}$/u.test(key) || /^[a-z]{2}-[A-Z]{2}$/u.test(key))
  )
}

/**
 * Shared lazy-loading i18next test helper.
 * Clones each requested bundle so tests can never mutate shared locale imports across runs.
 */
export function createLazyI18n(
  resources: NamespaceMap | LocaleResourceMap,
  options: LazyI18nOptions = {}
): I18nInstance {
  const {
    language = "en",
    requestedNamespaces,
    ns = [],
    defaultNS = false,
    returnNull = false,
    matchBaseLanguage = true,
    quiet = true,
  } = options

  const multiLocale = isMultiLocaleMap(resources, language)
  const localeMap: LocaleResourceMap = multiLocale
    ? resources
    : { [language ?? "en"]: resources as NamespaceMap }

  const backend: BackendModule = {
    type: "backend",
    init() {},
    read(lng, namespace, callback) {
      requestedNamespaces?.push(namespace)
      const baseLng = matchBaseLanguage ? lng.split("-")[0] : lng
      const bundle =
        localeMap[lng]?.[namespace] ?? (baseLng ? localeMap[baseLng]?.[namespace] : undefined)
      if (bundle) {
        callback(null, structuredClone(bundle))
      } else {
        callback(new Error(`Missing namespace ${lng}/${namespace}`), false)
      }
    },
  }

  const instance = i18next.createInstance()
  if (quiet) {
    const quietLogger: LoggerModule = {
      type: "logger",
      log() {},
      warn() {},
      error() {},
    }
    instance.use(quietLogger)
  }

  void instance
    .use(backend)
    .use(initReactI18next)
    .init({
      ...(language !== null ? { lng: language } : {}),
      fallbackLng: false,
      ns,
      defaultNS,
      returnNull,
      initAsync: false,
      interpolation: { escapeValue: false },
      react: { useSuspense: false },
    })

  return instance
}
