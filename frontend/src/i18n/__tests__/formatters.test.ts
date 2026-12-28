import { renderHook } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"

const languageState = vi.hoisted(() => ({ language: "en" }))

vi.mock("@/contexts/LanguageContext", () => ({
  useLanguage: () => ({ language: languageState.language }),
}))

import {
  formatCurrency,
  formatDate,
  formatNumber,
  getPluralCategory,
  useLocaleFormatters,
} from "@/i18n/formatters"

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

  it("formats currencies and preserves caller options", () => {
    expect(formatCurrency("en", 12.5, "USD", { currencyDisplay: "code" })).toBe("USD 12.50")
  })

  it("supports numeric and bigint plural inputs", () => {
    expect(getPluralCategory("en", 1)).toBe("one")
    expect(getPluralCategory("en", 2)).toBe("other")
    expect(getPluralCategory("en", BigInt(1))).toBe("one")
  })

  it("supports date, datetime, and caller-defined date options", () => {
    const value = new Date("2024-06-15T12:30:00.000Z")
    expect(formatDate("en", value)).toContain("Jun")
    expect(formatDate("en", value, { preset: "datetime" })).toContain("Jun")
    expect(formatDate("en", "2024-06-15", { preset: undefined, year: "numeric" })).toBe("2024")
    expect(formatDate("en", value.getTime(), { month: "2-digit", day: "2-digit" })).toContain("06")
  })

  it("exposes all formatter methods through the locale hook", () => {
    const { result } = renderHook(() => useLocaleFormatters())

    expect(result.current.localeCode).toBe("en-US")
    expect(result.current.formatNumber(1000)).toBe("1,000")
    expect(result.current.formatCurrency(12.5, "USD")).toContain("12.50")
    expect(result.current.formatDate("2024-06-15")).toContain("Jun")
    expect(result.current.getPlural(1)).toBe("one")
  })

  it("re-resolves every formatter when the selected language changes", () => {
    const { result, rerender } = renderHook(() => useLocaleFormatters())
    expect(result.current.localeCode).toBe("en-US")
    expect(result.current.formatNumber(1234.5)).toBe("1,234.5")
    expect(result.current.getPlural(2)).toBe("other")

    languageState.language = "ru"
    rerender()

    expect(result.current.localeCode).toBe("ru-RU")
    expect(result.current.formatNumber(1234.5)).toContain(",5")
    expect(result.current.getPlural(2)).toBe("few")
  })

  it("formats a date given as a string, a timestamp or a Date identically", () => {
    const instant = new Date("2024-06-15T12:30:00.000Z")
    const expected = formatDate("en", instant, { timeZone: "UTC", preset: "datetime" })

    expect(formatDate("en", instant.toISOString(), { timeZone: "UTC", preset: "datetime" })).toBe(
      expected
    )
    expect(formatDate("en", instant.getTime(), { timeZone: "UTC", preset: "datetime" })).toBe(
      expected
    )
  })

  it("includes the formatted time in the datetime preset unlike the date preset", () => {
    const value = new Date("2024-06-15T14:30:00.000Z")
    const dateOnly = formatDate("en", value, { preset: "date", timeZone: "UTC" })
    const dateTime = formatDate("en", value, { preset: "datetime", timeZone: "UTC" })

    expect(dateTime).not.toBe(dateOnly)
    // The English version reads the 24-hour clock too (owner decision 174).
    expect(dateTime).toMatch(/, 14:30$/u)
  })
})
