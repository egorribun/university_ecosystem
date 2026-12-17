import { createInstance, type BackendModule, type LoggerModule, type ResourceKey } from "i18next"
import { initReactI18next } from "react-i18next"

const silentLogger: LoggerModule = {
  type: "logger",
  log() {},
  warn() {},
  error() {},
}

export function createOnDemandI18n(bundles: Record<string, ResourceKey>, defaultNS = "common") {
  const backend: BackendModule = {
    type: "backend",
    callbackApi: true,
    init() {},
    read(_language, namespace, callback) {
      callback(null, bundles[namespace] ?? {})
    },
  }
  const instance = createInstance()
  void instance
    .use(silentLogger)
    .use(backend)
    .use(initReactI18next)
    .init({
      lng: "en",
      ns: [],
      defaultNS,
      fallbackLng: false,
      initAsync: false,
      interpolation: { escapeValue: false },
      react: { useSuspense: false },
    })
  return instance
}
