import { createInstance, type BackendModule } from "i18next"

export type LocaleBundles = Record<string, Record<string, Record<string, unknown>>>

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
