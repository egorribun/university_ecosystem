// Shared isolated i18next helpers for frontend behavioral tests.
import { createInstance, type BackendModule, type i18n as I18nInstance } from "i18next"

export type NamespaceResources = Record<string, Record<string, unknown>>

export interface LazyI18nOptions {
  lng?: string
  fallbackLng?: string
  defaultNS?: string
  onLoadNamespace?: (language: string, namespace: string) => void
}

export async function createLazyI18n(
  resourcesByNamespace: NamespaceResources,
  options: LazyI18nOptions = {}
): Promise<I18nInstance> {
  const { lng = "en", fallbackLng = lng, defaultNS = "common", onLoadNamespace } = options
  const lazyBackend: BackendModule = {
    type: "backend",
    init() {},
    read(language, namespace, callback) {
      onLoadNamespace?.(language, namespace)
      callback(null, resourcesByNamespace[namespace] ?? {})
    },
  }
  const instance = createInstance()
  await instance.use(lazyBackend).init({
    lng,
    fallbackLng,
    ns: [],
    defaultNS,
    partialBundledLanguages: true,
    react: { useSuspense: false },
  })
  return instance
}

export function createTestI18n(
  resources: Record<string, NamespaceResources>,
  options: { lng?: string; fallbackLng?: string; ns?: string[]; defaultNS?: string } = {}
): I18nInstance {
  const { lng = "en", fallbackLng = lng, ns, defaultNS = "common" } = options
  const instance = createInstance()
  void instance.init({
    lng,
    fallbackLng,
    ns: ns ?? Object.keys(resources[lng] ?? {}),
    defaultNS,
    resources,
    react: { useSuspense: false },
  })
  return instance
}
