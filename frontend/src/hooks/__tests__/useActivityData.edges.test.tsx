import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { render, renderHook, screen } from "@testing-library/react"
import type { PropsWithChildren } from "react"
import { I18nextProvider } from "react-i18next"
import { afterEach, describe, expect, it, vi } from "vitest"

import { activityQueryKey, type ActivitySummaryEnvelope } from "@/api/hooks/activity"
import { CampusTimezoneProvider } from "@/contexts/CampusTimezoneContext"
import useActivityData from "@/hooks/useActivityData"
import { createI18nInstance } from "@/i18n/config"

vi.mock("@/contexts/LanguageContext", () => ({
  useLanguage: () => ({ language: "en" }),
  getLocaleForLanguage: () => "en-US",
}))

vi.mock("@/hooks/useURLState", () => ({
  useURLState: () => ({ params: { p: "90d" }, setParam: vi.fn() }),
}))

const makeSummary = (
  overrides: Partial<ActivitySummaryEnvelope> = {}
): ActivitySummaryEnvelope => ({
  attendance: {
    percent: 0,
    present: 0,
    total: 0,
    trend: 0,
    period_key: "90d",
    daily: [],
    recent: [],
  },
  grades: { average: 0, scale: "5", trend: 0, recent: [] },
  participation: { events: 0, hours: 0, groups: 0, trend: 0, recent: [] },
  ...overrides,
})

function HeatmapProbe() {
  const { heatmapData, heatmapCoveredFrom } = useActivityData()
  return (
    <>
      <p>may1:{heatmapData.get("2026-05-01") ?? 0}</p>
      <p>may2:{heatmapData.get("2026-05-02") ?? 0}</p>
      <p>covered:{heatmapCoveredFrom ?? "none"}</p>
    </>
  )
}

let activeClients: QueryClient[] = []

function createSeededClient(summary: ActivitySummaryEnvelope) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  client.setQueryData(activityQueryKey({ period: "90d", language: "en" }), summary)
  activeClients.push(client)
  return client
}

function createWrapper(timeZone: string, summary: ActivitySummaryEnvelope) {
  const client = createSeededClient(summary)
  const i18n = createI18nInstance("en")
  return function Wrapper({ children }: PropsWithChildren) {
    return (
      <I18nextProvider i18n={i18n}>
        <QueryClientProvider client={client}>
          <CampusTimezoneProvider timeZone={timeZone}>{children}</CampusTimezoneProvider>
        </QueryClientProvider>
      </I18nextProvider>
    )
  }
}

afterEach(() => {
  for (const client of activeClients) {
    client.clear()
  }
  activeClients = []
  vi.restoreAllMocks()
})

describe("useActivityData campus-day edges", () => {
  it("converts a timestamp ending with YYYY-MM-DD to its campus day instead of treating it as date-only", () => {
    const summary = makeSummary({
      attendance: {
        percent: 100,
        present: 1,
        total: 1,
        trend: 0,
        period_key: "90d",
        daily: [],
        recent: [{ date: "01:00:00Z 2026-05-01", status: "present" }],
      },
    })

    const { result } = renderHook(() => useActivityData(), {
      wrapper: createWrapper("America/Los_Angeles", summary),
    })

    expect(result.current.heatmapData.get("2026-04-30")).toBe(1)
    expect(result.current.heatmapData.get("01:00:00Z 2026-05-01")).toBeUndefined()
  })

  it("recomputes heatmapData and heatmapCoveredFrom when the campus timezone changes", () => {
    const summary = makeSummary({
      attendance: {
        percent: 100,
        present: 5,
        total: 5,
        trend: 0,
        period_key: "90d",
        daily: [],
        recent: [
          { date: "2026-05-01T22:30:00Z", status: "present" },
          { date: "2026-05-03T10:00:00Z", status: "present" },
          { date: "2026-05-04T10:00:00Z", status: "present" },
          { date: "2026-05-05T10:00:00Z", status: "present" },
          { date: "2026-05-06T10:00:00Z", status: "present" },
        ],
      },
    })
    const client = createSeededClient(summary)
    const i18n = createI18nInstance("en")
    const renderProbe = (timeZone: string) => (
      <I18nextProvider i18n={i18n}>
        <QueryClientProvider client={client}>
          <CampusTimezoneProvider timeZone={timeZone}>
            <HeatmapProbe />
          </CampusTimezoneProvider>
        </QueryClientProvider>
      </I18nextProvider>
    )

    const { rerender } = render(renderProbe("America/Los_Angeles"))
    expect(screen.getByText("may1:1")).toBeInTheDocument()
    expect(screen.getByText("may2:0")).toBeInTheDocument()
    expect(screen.getByText("covered:2026-05-02")).toBeInTheDocument()

    rerender(renderProbe("Europe/Moscow"))
    expect(screen.getByText("may1:0")).toBeInTheDocument()
    expect(screen.getByText("may2:1")).toBeInTheDocument()
    expect(screen.getByText("covered:2026-05-03")).toBeInTheDocument()
  })
})
