import { createInstance, type BackendModule } from "i18next"

export async function createLazyI18n(bundles: Record<string, Record<string, unknown>>) {
  const instance = createInstance()
  const failedNamespaces: string[] = []
  const backend: BackendModule = {
    type: "backend",
    init() {},
    read(_language, namespace, callback) {
      queueMicrotask(() => {
        if (Object.prototype.hasOwnProperty.call(bundles, namespace)) {
          callback(null, bundles[namespace])
          return
        }
        callback(new Error(`Unknown namespace: ${namespace}`), null)
      })
    },
  }
  instance.on("failedLoading", (_lng, namespace) => {
    failedNamespaces.push(namespace)
  })
  await instance.use(backend).init({
    lng: "en",
    fallbackLng: "en",
    ns: [],
    defaultNS: "common",
    interpolation: { escapeValue: false },
    react: { useSuspense: true },
  })
  return { instance, failedNamespaces }
}
