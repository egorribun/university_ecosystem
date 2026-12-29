import { createElement, Suspense } from "react"
import { render, screen } from "@testing-library/react"
import { createInstance } from "i18next"
import { I18nextProvider, useTranslation } from "react-i18next"
import { afterEach, describe, expect, it, vi } from "vitest"
import i18n, {
  buildResources,
  createI18nInstance,
  fallbackLng,
  resolveBootstrapLanguage,
} from "../config"

function TranslationReadinessProbe() {
  const { ready } = useTranslation("common")
  return createElement("span", { role: "status" }, ready ? "ready" : "pending")
}

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  Reflect.deleteProperty(window, "__UE_SELECTED_LANG__")
})

describe("i18n config", () => {
  describe("buildResources", () => {
    it("maps locale JSON modules into language and namespace buckets", () => {
      const result = buildResources({
        "./locales/en/common.json": { greeting: "Hello" },
        "./locales/ru/common.json": { greeting: "Привет" },
      })

      expect(result).toEqual({
        en: { common: { greeting: "Hello" } },
        ru: { common: { greeting: "Привет" } },
      })
    })

    it("ignores module paths that do not strictly match ./locales/<lng>/<ns>.json", () => {
      const result = buildResources({
        "prefix/./locales/en/common.json": { bad: "prefixed" },
        "./locales/en/common.json.bak": { bad: "suffixed" },
        "./locales//common.json": { bad: "missing-lng" },
        "./locales/en/.json": { bad: "missing-ns" },
        "./locales/en/nested/common.json": { bad: "nested" },
      })

      expect(result).toEqual({})
    })
  })

  describe("createI18nInstance", () => {
    it("resolves regional codes to explicit supported languages without falling back to Russian", async () => {
      const instance = createI18nInstance("ru")
      await instance.changeLanguage("en-US")

      expect(instance.language).toBe("en")
      expect(instance.t("activity:title")).toBe("Activity")
    })

    it("normalizes uppercase language codes before matching bundled locales", async () => {
      const instance = createI18nInstance("ru")
      await instance.changeLanguage("EN")

      expect(instance.language).toBe("en")
      expect(instance.t("activity:title")).toBe("Activity")
    })

    it("leaves interpolated HTML characters unescaped because React escapes output", () => {
      const instance = createI18nInstance("en")

      expect(
        instance.t("settings:emailConfirm.success.body", {
          email: "a&b<c>@example.test",
        })
      ).toBe(
        "Your account now uses a&b<c>@example.test. You've been signed out of all sessions. Sign in again with your new address."
      )
    })

    it("renders without suspending React trees when an instance is not yet ready", () => {
      vi.useFakeTimers()
      try {
        const baseInstance = createI18nInstance("en")
        const unreadyClone = baseInstance.cloneInstance({
          resources: undefined,
          initAsync: true,
        })

        render(
          createElement(
            I18nextProvider,
            { i18n: unreadyClone },
            createElement(
              Suspense,
              { fallback: createElement("span", { role: "status" }, "suspending") },
              createElement(TranslationReadinessProbe)
            )
          )
        )

        expect(screen.getByRole("status")).toHaveTextContent("pending")
      } finally {
        vi.useRealTimers()
      }
    })

    it("falls back to the key instead of returning null for null translation entries", () => {
      const instance = createI18nInstance("en").cloneInstance({
        resources: {
          en: {
            common: { nullableProbeKey: null },
          },
        },
      })

      expect(instance.t("common:nullableProbeKey")).toBe("nullableProbeKey")
    })

    it("does not emit missingKey events or save missing keys into the resource store", () => {
      const instance = createI18nInstance("en")
      const onMissingKey = vi.fn()
      instance.on("missingKey", onMissingKey)

      expect(instance.t("common:nonexistentProbeKey")).toBe("nonexistentProbeKey")
      expect(onMissingKey).not.toHaveBeenCalled()
      expect(instance.exists("common:nonexistentProbeKey", { lng: fallbackLng })).toBe(false)
    })

    it("initializes synchronously even when a clone omits inline resources", () => {
      vi.useFakeTimers()
      try {
        const baseInstance = createI18nInstance("en")
        const syncClone = baseInstance.cloneInstance({ resources: undefined })

        expect(syncClone.isInitialized).toBe(true)
      } finally {
        vi.useRealTimers()
      }
    })

    it("treats bundled locale resources as complete rather than partially bundled", async () => {
      const instance = createI18nInstance("en")
      const backendRead = vi.fn(
        (
          _language: string,
          _namespace: string,
          callback: (err: Error | null, data: Record<string, string>) => void
        ) => {
          callback(null, { hello: "From backend" })
        }
      )
      const withBackend = createInstance()
      withBackend.use({
        type: "backend",
        init() {},
        read: backendRead,
      })
      await withBackend.init({
        ...instance.options,
        resources: {
          en: {
            common: { bundled: "Bundled value" },
          },
        },
      })

      await withBackend.loadNamespaces("unbundled")

      expect(backendRead).not.toHaveBeenCalled()
      expect(withBackend.t("unbundled:hello")).toBe("hello")
      expect(withBackend.t("common:bundled")).toBe("Bundled value")
    })
  })

  describe("resolveBootstrapLanguage", () => {
    it("returns the bootstrap language when window.__UE_SELECTED_LANG__ is supported", () => {
      window.__UE_SELECTED_LANG__ = "en"

      expect(resolveBootstrapLanguage()).toBe("en")

      window.__UE_SELECTED_LANG__ = "ru"

      expect(resolveBootstrapLanguage()).toBe("ru")
    })

    it("falls back to the default language when the bootstrap value is unsupported or absent", () => {
      expect(resolveBootstrapLanguage()).toBe(fallbackLng)

      Reflect.set(window, "__UE_SELECTED_LANG__", "fr")
      expect(resolveBootstrapLanguage()).toBe(fallbackLng)
    })

    it("falls back to the default language when window is unavailable", () => {
      vi.stubGlobal("window", undefined)

      expect(resolveBootstrapLanguage()).toBe(fallbackLng)
    })
  })

  describe("default singleton", () => {
    it("is initialized on import and translates bundled keys immediately", async () => {
      expect(i18n.isInitialized).toBe(true)
      expect(i18n.t("activity:title", { lng: "en" })).toBe("Activity")

      window.__UE_SELECTED_LANG__ = "en"
      vi.resetModules()
      const freshModule = await import("../config")
      expect(freshModule.default.isInitialized).toBe(true)
      expect(freshModule.default.language).toBe("en")
      expect(freshModule.default.t("activity:title")).toBe("Activity")
    })
  })
})
