import { createInstance } from "i18next"
import { describe, expect, it } from "vitest"

import { getNavigationConfig } from "@/config/navigation"
import enNavigation from "@/i18n/locales/en/navigation.json"

const createTranslator = () => {
  const instance = createInstance()
  void instance.init({
    lng: "en",
    initAsync: false,
    resources: {
      en: {
        navigation: enNavigation,
      },
    },
    fallbackLng: false,
    interpolation: { escapeValue: false },
  })
  return (key: string) => instance.t(key)
}

describe("getNavigationConfig", () => {
  it("returns localized base destinations for non-admin users", () => {
    const t = createTranslator()
    const items = getNavigationConfig(t, "student")

    expect(items.map(({ to, label }) => ({ to, label }))).toEqual([
      { to: "/dashboard", label: "Home" },
      { to: "/news", label: "News" },
      { to: "/schedule", label: "Schedule" },
      { to: "/events", label: "Events" },
      { to: "/activity", label: "Activity" },
      { to: "/map", label: "Campus map" },
    ])
  })

  it("appends every localized admin destination with its menu label for admins", () => {
    const t = createTranslator()
    const items = getNavigationConfig(t, "admin")

    expect(items.slice(6).map(({ to, label }) => ({ to, label }))).toEqual([
      { to: "/admin/notifications", label: "Notification queue" },
      { to: "/admin/stories", label: "Stories" },
      { to: "/admin/users", label: "Users" },
      { to: "/admin/feature-flags", label: "Feature flags" },
      { to: "/admin/audit", label: "Audit" },
    ])
  })
})
