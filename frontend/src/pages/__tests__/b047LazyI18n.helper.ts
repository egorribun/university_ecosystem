import { createElement, Suspense, type PropsWithChildren } from "react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import {
  createInstance,
  type BackendModule,
  type i18n as I18nInstance,
  type Resource,
} from "i18next"
import { I18nextProvider } from "react-i18next"

export function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

export function createHookWrapper(i18n: I18nInstance) {
  const queryClient = new QueryClient()
  const wrapper = ({ children }: PropsWithChildren) =>
    createElement(
      QueryClientProvider,
      { client: queryClient },
      createElement(
        I18nextProvider,
        { i18n },
        createElement(Suspense, { fallback: null }, children)
      )
    )
  return { queryClient, wrapper }
}

export type LocaleBundles = Record<string, Record<string, Record<string, unknown>>>

export interface LazyI18nOptions {
  lng?: string
  fallbackLng?: string | false
  defaultNS?: string
  useSuspense?: boolean
  sync?: boolean
}

export async function createLazyI18n(
  bundles: Record<string, Record<string, unknown>>,
  options: LazyI18nOptions = {}
) {
  const {
    lng = "en",
    fallbackLng = "en",
    defaultNS = "common",
    useSuspense = true,
    sync = false,
  } = options
  const instance = createInstance()
  const failedNamespaces: string[] = []
  const backend: BackendModule = {
    type: "backend",
    ...(sync ? { callbackApi: true } : {}),
    init() {},
    read(_language, namespace, callback) {
      const deliver = () => {
        if (Object.prototype.hasOwnProperty.call(bundles, namespace)) {
          callback(null, bundles[namespace])
          return
        }
        callback(new Error(`Unknown namespace: ${namespace}`), null)
      }
      if (sync) {
        deliver()
        return
      }
      queueMicrotask(deliver)
    },
  }
  instance.on("failedLoading", (_lng, namespace) => {
    failedNamespaces.push(namespace)
  })
  await instance.use(backend).init({
    lng,
    fallbackLng,
    ns: [],
    defaultNS,
    interpolation: { escapeValue: false },
    react: { useSuspense },
  })
  return { instance, failedNamespaces }
}

export async function createStrictI18n(bundles: LocaleBundles, language = "en") {
  const failedNamespaces: string[] = []
  const i18n = createInstance()
  const backend: BackendModule = {
    type: "backend",
    callbackApi: true,
    init() {},
    read(lng, ns, callback) {
      const langBundles = Object.prototype.hasOwnProperty.call(bundles, lng)
        ? bundles[lng]
        : undefined
      if (langBundles && Object.prototype.hasOwnProperty.call(langBundles, ns)) {
        callback(null, langBundles[ns])
        return
      }
      callback(new Error(`Unexpected namespace "${ns}" for "${lng}"`), null)
    },
  }
  i18n.use(backend)
  i18n.on("failedLoading", (_lng: string, ns: string) => {
    failedNamespaces.push(ns)
  })
  await i18n.init({
    lng: language,
    fallbackLng: false,
    ns: [],
    defaultNS: "translation",
    interpolation: { escapeValue: false },
    react: { useSuspense: false },
  })
  return { i18n, failedNamespaces }
}

export interface SyncI18nOptions {
  lng?: string
  fallbackLng?: string | false
  ns?: string[]
  defaultNS?: string
  useSuspense?: boolean
}

export async function createSyncI18n(resources: Resource, options: SyncI18nOptions = {}) {
  const {
    lng = "en",
    fallbackLng = "en",
    ns = Object.keys(resources[lng] ?? {}),
    defaultNS = ns[0] ?? "common",
    useSuspense = false,
  } = options
  const instance = createInstance()
  await instance.init({
    lng,
    fallbackLng,
    ns,
    defaultNS,
    resources: structuredClone(resources),
    interpolation: { escapeValue: false },
    react: { useSuspense },
  })
  return instance
}
