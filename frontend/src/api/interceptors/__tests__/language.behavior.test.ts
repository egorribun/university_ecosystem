import { afterEach, describe, expect, it } from "vitest"
import { AxiosHeaders, type InternalAxiosRequestConfig } from "axios"

import i18n, { fallbackLng } from "@/i18n/config"
import { applyLanguageHeader } from "@/api/interceptors/language"

const originalLanguageDescriptor = Object.getOwnPropertyDescriptor(i18n, "language")
const originalResolvedLanguageDescriptor = Object.getOwnPropertyDescriptor(i18n, "resolvedLanguage")

const restoreI18nFields = () => {
  if (originalLanguageDescriptor) {
    Object.defineProperty(i18n, "language", originalLanguageDescriptor)
  }
  if (originalResolvedLanguageDescriptor) {
    Object.defineProperty(i18n, "resolvedLanguage", originalResolvedLanguageDescriptor)
  }
}

const makeConfig = (headers?: AxiosHeaders): InternalAxiosRequestConfig => ({
  headers: headers ?? new AxiosHeaders(),
})

const runWithI18n = (
  language: string,
  resolvedLanguage?: string,
  config: InternalAxiosRequestConfig = makeConfig()
) => {
  Object.defineProperty(i18n, "language", { configurable: true, value: language })
  Object.defineProperty(i18n, "resolvedLanguage", { configurable: true, value: resolvedLanguage })
  try {
    return applyLanguageHeader(config)
  } finally {
    restoreI18nFields()
  }
}

describe("applyLanguageHeader normalization and header contract", () => {
  afterEach(() => {
    restoreI18nFields()
  })

  it.each([
    ["EN", "en"],
    ["EN-US", "en"],
    ["En_GB", "en"],
    ["en,ru;q=0.8", "en"],
    ["en, ru", "en"],
    ["ru,en;q=0.8", "ru"],
    ["en   ", "en"],
    ["   en", "en"],
  ])("normalizes %s to non-fallback aware locale %s", (candidate, expected) => {
    const result = runWithI18n(candidate)
    expect(AxiosHeaders.from(result.headers).get("Accept-Language")).toBe(expected)
  })

  it.each(["english", "enx", "en1", "russian"])(
    "rejects non-hyphenated prefix %s and falls back to default locale",
    (candidate) => {
      const result = runWithI18n(candidate)
      expect(AxiosHeaders.from(result.headers).get("Accept-Language")).toBe(fallbackLng)
    }
  )

  it("uses resolvedLanguage when i18n.language is empty and respects priority otherwise", () => {
    expect(AxiosHeaders.from(runWithI18n("", "en-US").headers).get("Accept-Language")).toBe("en")
    expect(AxiosHeaders.from(runWithI18n("", "EN_gb").headers).get("Accept-Language")).toBe("en")
    expect(AxiosHeaders.from(runWithI18n("en-US", "ru-RU").headers).get("Accept-Language")).toBe(
      "en"
    )
    expect(AxiosHeaders.from(runWithI18n("ru-RU", "en-US").headers).get("Accept-Language")).toBe(
      "ru"
    )
    // Whitespace-only i18n.language is truthy so it does not fall through to resolvedLanguage.
    expect(AxiosHeaders.from(runWithI18n("   ", "en-US").headers).get("Accept-Language")).toBe(
      fallbackLng
    )
  })

  it("sets canonical Accept-Language wire casing, preserves explicit or unrelated headers, and returns the same config", () => {
    const baseConfig = makeConfig(new AxiosHeaders({ "X-Trace": "t-1" }))
    const updated = runWithI18n("en-US", undefined, baseConfig)

    expect(updated).toBe(baseConfig)
    const json = AxiosHeaders.from(updated.headers).toJSON()
    expect(Object.keys(json)).toContain("Accept-Language")
    expect(json["Accept-Language"]).toBe("en")
    expect(json["X-Trace"]).toBe("t-1")

    const mixedCaseConfig = makeConfig(new AxiosHeaders({ "ACCEPT-LANGUAGE": "fr" }))
    expect(
      AxiosHeaders.from(runWithI18n("en-US", undefined, mixedCaseConfig).headers).get(
        "Accept-Language"
      )
    ).toBe("fr")

    const emptyHeaderConfig = makeConfig(new AxiosHeaders({ "Accept-Language": "" }))
    expect(
      AxiosHeaders.from(runWithI18n("en-US", undefined, emptyHeaderConfig).headers).get(
        "Accept-Language"
      )
    ).toBe("")
  })
})
