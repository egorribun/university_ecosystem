import { createInstance } from "i18next"

export async function createSyncSettingsI18n(settingsBundle: Record<string, unknown>) {
  const instance = createInstance()
  await instance.init({
    lng: "en",
    fallbackLng: "en",
    ns: ["settings"],
    defaultNS: "settings",
    resources: { en: { settings: settingsBundle } },
    interpolation: { escapeValue: false },
    react: { useSuspense: false },
  })
  return instance
}
