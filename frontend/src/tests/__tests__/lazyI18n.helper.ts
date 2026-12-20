import {
  createInstance,
  type BackendModule,
  type i18n as I18nInstance,
  type LoggerModule,
  type Resource,
} from "i18next"

export type NamespaceMap = Record<string, Record<string, unknown>>
export type LocaleResourceMap = Record<string, NamespaceMap>

export interface LazyI18nOptions {
  /** Initial language; pass `null` to omit `lng` during initialization. Defaults to `"en"`. */
  language?: string | null
  /** i18next `fallbackLng`. Defaults to `false`. */
  fallbackLanguage?: string | false
  /** Namespaces to load eagerly. Defaults to `[]`. */
  ns?: string[]
  /** Default namespace. Defaults to `false`. */
  defaultNS?: string | false
  /**
   * `"sync"` answers every namespace read inline; `"microtask"` answers it on a later
   * microtask so a suspended consumer observes a real pending load. Defaults to `"sync"`.
   */
  loading?: "sync" | "microtask"
  /** Whether react-i18next suspends while a namespace is loading. Defaults to `false`. */
  suspense?: boolean
  /** Forwarded to i18next `returnNull`. Defaults to `false`. */
  returnNull?: boolean
  /** Match regional language tags like `"ru-RU"` to base keys like `"ru"`. Defaults to `true`. */
  matchBaseLanguage?: boolean
  /** Silence i18next logger output for expected missing-namespace probes. Defaults to `true`. */
  quiet?: boolean
  /** Receives every namespace requested from the lazy backend, in request order. */
  requestedNamespaces?: string[]
  /** Receives every namespace the backend failed to supply, in failure order. */
  failedNamespaces?: string[]
}

/**
 * Options of a consumer that renders inside a `<Suspense>` boundary: namespaces arrive on a
 * later microtask and `useTranslation` suspends until they do.
 */
export const SUSPENDING_LAZY_I18N = {
  loading: "microtask",
  suspense: true,
  fallbackLanguage: "en",
  defaultNS: "common",
} as const satisfies LazyI18nOptions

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
 * The returned instance is initialized; a namespace loads only when a consumer asks for it, and
 * a namespace missing from `resources` fails loading instead of resolving to an empty bundle.
 */
export function createLazyI18n(
  resources: NamespaceMap | LocaleResourceMap,
  options: LazyI18nOptions = {}
): I18nInstance {
  const {
    language = "en",
    fallbackLanguage = false,
    ns = [],
    defaultNS = false,
    loading = "sync",
    suspense = false,
    returnNull = false,
    matchBaseLanguage = true,
    quiet = true,
    requestedNamespaces,
    failedNamespaces,
  } = options

  const multiLocale = isMultiLocaleMap(resources, language)
  const localeMap: LocaleResourceMap = multiLocale
    ? resources
    : { [language ?? "en"]: resources as NamespaceMap }

  const backend: BackendModule = {
    type: "backend",
    callbackApi: true,
    init() {},
    read(lng, namespace, callback) {
      requestedNamespaces?.push(namespace)
      const deliver = () => {
        const baseLng = matchBaseLanguage ? lng.split("-")[0] : lng
        const bundle =
          localeMap[lng]?.[namespace] ?? (baseLng ? localeMap[baseLng]?.[namespace] : undefined)
        if (bundle) {
          callback(null, structuredClone(bundle))
        } else {
          callback(new Error(`Missing namespace ${lng}/${namespace}`), false)
        }
      }
      if (loading === "sync") {
        deliver()
        return
      }
      queueMicrotask(deliver)
    },
  }

  const instance = createInstance()
  if (quiet) {
    const quietLogger: LoggerModule = {
      type: "logger",
      log() {},
      warn() {},
      error() {},
    }
    instance.use(quietLogger)
  }
  if (failedNamespaces) {
    instance.on("failedLoading", (_lng, namespace) => {
      failedNamespaces.push(namespace)
    })
  }

  void instance.use(backend).init({
    ...(language !== null ? { lng: language } : {}),
    fallbackLng: fallbackLanguage,
    ns,
    defaultNS,
    returnNull,
    initAsync: false,
    interpolation: { escapeValue: false },
    react: { useSuspense: suspense },
  })

  return instance
}

/**
 * Lazy instance that serves only the namespaces listed per language. Every other request fails
 * loading and is recorded, so a test can prove a consumer never asks for a namespace it should
 * not need.
 */
export function createStrictI18n(bundles: LocaleResourceMap, language = "en") {
  const failedNamespaces: string[] = []
  const i18n = createLazyI18n(bundles, {
    language,
    defaultNS: "translation",
    failedNamespaces,
  })
  return { i18n, failedNamespaces }
}

export interface SyncI18nOptions {
  language?: string
  fallbackLanguage?: string | false
  ns?: string[]
  defaultNS?: string
  suspense?: boolean
  /**
   * Copy the bundles before handing them to i18next so a test cannot mutate shared locale
   * imports. Turn it off only for bundles holding values that `structuredClone` rejects,
   * such as functions. Defaults to `true`.
   */
  clone?: boolean
}

/** Instance with every bundle preloaded, so nothing is ever requested from a backend. */
export function createSyncI18n(resources: Resource, options: SyncI18nOptions = {}): I18nInstance {
  const {
    language = "en",
    fallbackLanguage = "en",
    ns = Object.keys(resources[language] ?? {}),
    defaultNS = ns[0] ?? "common",
    suspense = false,
    clone = true,
  } = options
  const instance = createInstance()
  void instance.init({
    lng: language,
    fallbackLng: fallbackLanguage,
    ns,
    defaultNS,
    resources: clone ? structuredClone(resources) : resources,
    interpolation: { escapeValue: false },
    react: { useSuspense: suspense },
  })
  return instance
}
