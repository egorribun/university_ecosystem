import { renderHook } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"

const languageState = vi.hoisted(() => ({ language: "en" }))

vi.mock("@/contexts/LanguageContext", () => ({
  useLanguage: () => ({ language: languageState.language }),
}))

import { formatNumber, useLocaleFormatters } from "@/i18n/formatters"

describe("locale formatters", () => {
  afterEach(() => {
    languageState.language = "en"
  })

  it("formats numbers with the selected locale and options", () => {
    expect(formatNumber("en", 1234.5, { minimumFractionDigits: 2 })).toBe("1,234.50")
    expect(formatNumber("ru", 1234.5, { minimumFractionDigits: 2 })).toContain("1")
    expect(formatNumber("ru", 1234.5, { minimumFractionDigits: 2 })).toContain(",50")
    expect(formatNumber("unsupported" as never, 1234)).toBe("1,234")
  })

  it("exposes all formatter methods through the locale hook", () => {
    const { result } = renderHook(() => useLocaleFormatters())

    expect(result.current.localeCode).toBe("en-US")
    expect(result.current.formatNumber(1000)).toBe("1,000")
  })

  it("re-resolves every formatter when the selected language changes", () => {
    const { result, rerender } = renderHook(() => useLocaleFormatters())
    expect(result.current.localeCode).toBe("en-US")
    expect(result.current.formatNumber(1234.5)).toBe("1,234.5")

    languageState.language = "ru"
    rerender()

    expect(result.current.localeCode).toBe("ru-RU")
    expect(result.current.formatNumber(1234.5)).toContain(",5")
  })
})
