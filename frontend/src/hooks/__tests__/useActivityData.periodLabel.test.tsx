import { act, cleanup, renderHook } from "@testing-library/react"
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest"

import i18n from "@/i18n/config"

// The real i18n instance formats the label; only the data source, the URL
// period and the language context are stubbed.
const mocks = vi.hoisted(() => ({
  query: vi.fn(),
  params: { p: "30d" as string | undefined },
}))

vi.mock("@/contexts/LanguageContext", () => ({
  useLanguage: () => ({ language: i18n.language }),
  getLocaleForLanguage: (language: string) => (language === "ru" ? "ru-RU" : "en-US"),
}))

vi.mock("@/api/hooks/activity", () => ({
  useActivitySummaryQuery: () => mocks.query(),
}))

vi.mock("@/hooks/useURLState", () => ({
  useURLState: () => ({ params: mocks.params, setParam: vi.fn() }),
}))

import useActivityData from "../useActivityData"

/** An attendance summary as the API sends it: a period key plus its own caption. */
function respondWith(periodKey: unknown, periodLabel: unknown) {
  mocks.query.mockReturnValue({
    data: {
      attendance: {
        percent: 80,
        present: 8,
        total: 10,
        trend: 0,
        period_key: periodKey,
        period_label: periodLabel,
        recent: [],
      },
      grades: null,
      participation: null,
    },
    isFetching: false,
    isSuccess: true,
  })
}

describe("useActivityData attendance period label", () => {
  beforeAll(async () => {
    await i18n.loadNamespaces(["activity", "common"])
  })

  afterEach(async () => {
    cleanup()
    await act(async () => {
      await i18n.changeLanguage("en")
    })
  })

  it("formats the label from the period key in English, ignoring the API caption", async () => {
    await i18n.changeLanguage("en")
    mocks.params.p = "30d"
    respondWith("90d", "За последние 90 дней")

    const { result } = renderHook(() => useActivityData())

    expect(result.current.attendance?.periodKey).toBe("90d")
    expect(result.current.attendance?.periodLabel).toBe("over the last 90 days")
  })

  it("formats the label in Russian with the Russian plural form", async () => {
    await i18n.changeLanguage("ru")
    mocks.params.p = "30d"
    respondWith("180d", "Last 180 days")

    const { result } = renderHook(() => useActivityData())

    expect(result.current.attendance?.periodLabel).toBe("за 180 дней")
  })

  it("falls back to the selected period when the API omits or garbles the key", async () => {
    await i18n.changeLanguage("en")
    mocks.params.p = "30d"
    respondWith(undefined, "Last 7 days")

    const { result } = renderHook(() => useActivityData())

    expect(result.current.attendance?.periodKey).toBe("30d")
    expect(result.current.attendance?.periodLabel).toBe("over the last 30 days")
  })
})
