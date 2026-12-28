import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { render, renderHook, screen } from "@testing-library/react"
import type { PropsWithChildren } from "react"
import { I18nextProvider } from "react-i18next"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { activityQueryKey, type ActivitySummaryEnvelope } from "@/api/hooks/activity"
import * as campusTimezoneContext from "@/contexts/CampusTimezoneContext"
import useActivityData from "@/hooks/useActivityData"
import { createI18nInstance } from "@/i18n/config"
import { ActivityTimeline } from "../ActivityTimeline"

const mocks = vi.hoisted(() => ({
  setParam: vi.fn(),
}))

vi.mock("@/contexts/LanguageContext", () => ({
  useLanguage: () => ({ language: "en" }),
  getLocaleForLanguage: () => "en-US",
}))

vi.mock("@/hooks/useURLState", () => ({
  useURLState: () => ({ params: { p: "90d" }, setParam: mocks.setParam }),
}))

const originalToLocaleDateString = Date.prototype.toLocaleDateString
type DateFormatArgs = Parameters<Date["toLocaleDateString"]>

function browserLocaleDateString(this: Date, ...[locales, options]: DateFormatArgs) {
  return originalToLocaleDateString.call(this, locales, {
    ...options,
    timeZone: options?.timeZone ?? "America/Los_Angeles",
  })
}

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

function TimelineWithActivityData() {
  const data = useActivityData()
  return (
    <ActivityTimeline
      attendance={data.attendance}
      grades={data.grades}
      participation={data.participation}
      hasInitiallyLoaded={data.hasInitiallyLoaded}
      attendanceStatusLabel={data.attendanceStatusLabel}
      formatDate={data.formatDate}
    />
  )
}

let activeClients: QueryClient[] = []

function createWrapper(timeZone: string, summary: ActivitySummaryEnvelope) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  client.setQueryData(activityQueryKey({ period: "90d", language: "en" }), summary)
  activeClients.push(client)
  const i18n = createI18nInstance("en")
  return function Wrapper({ children }: PropsWithChildren) {
    return (
      <I18nextProvider i18n={i18n}>
        <QueryClientProvider client={client}>
          <campusTimezoneContext.CampusTimezoneProvider timeZone={timeZone}>
            {children}
          </campusTimezoneContext.CampusTimezoneProvider>
        </QueryClientProvider>
      </I18nextProvider>
    )
  }
}

beforeEach(() => {
  mocks.setParam = vi.fn()
  vi.spyOn(Date.prototype, "toLocaleDateString").mockImplementation(browserLocaleDateString)
})

afterEach(() => {
  for (const client of activeClients) {
    client.clear()
  }
  activeClients = []
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe("activity campus day handling", () => {
  it("renders the campus day heading and item date when a UTC timestamp crosses midnight in the campus zone", () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.setSystemTime(new Date("2026-05-10T12:00:00Z"))

    const summary = makeSummary({
      attendance: {
        percent: 100,
        present: 1,
        total: 1,
        trend: 0,
        period_key: "90d",
        daily: [],
        recent: [{ date: "2026-05-01T22:30:00Z", status: "present", course: "Physics" }],
      },
    })

    render(<TimelineWithActivityData />, {
      wrapper: createWrapper("Europe/Moscow", summary),
    })

    expect(screen.getByRole("heading", { level: 3 }).textContent).toBe("May 2, 2026")
    expect(screen.getByRole("article").querySelector("p:last-child")?.textContent).toBe(
      "May 2, 2026"
    )
  })

  it("labels an entry as Today when the UTC timestamp falls on the current campus day", () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.setSystemTime(new Date("2026-05-02T10:00:00Z"))

    const summary = makeSummary({
      attendance: {
        percent: 100,
        present: 1,
        total: 1,
        trend: 0,
        period_key: "90d",
        daily: [],
        recent: [{ date: "2026-05-01T22:30:00Z", status: "present", course: "Physics" }],
      },
    })

    render(<TimelineWithActivityData />, {
      wrapper: createWrapper("Europe/Moscow", summary),
    })

    expect(screen.getByRole("heading", { level: 3 }).textContent).toBe("Today")
    expect(screen.getByRole("article").querySelector("p:last-child")?.textContent).toBe(
      "May 2, 2026"
    )
  })

  it("buckets attendance, grades, and participation heatmap counts by campus day", () => {
    const summary = makeSummary({
      attendance: {
        percent: 100,
        present: 1,
        total: 1,
        trend: 0,
        period_key: "90d",
        daily: [],
        recent: [{ date: "2026-05-01T22:30:00Z", status: "present" }],
      },
      grades: {
        average: 5,
        scale: "5",
        trend: 0,
        recent: [{ date: "2026-05-01T22:30:00Z", course: "Math", score: 5 }],
      },
      participation: {
        events: 1,
        hours: 1,
        groups: 1,
        trend: 0,
        recent: [{ date: "2026-05-01T22:30:00Z", title: "Lab" }],
      },
    })

    const { result } = renderHook(() => useActivityData(), {
      wrapper: createWrapper("Europe/Moscow", summary),
    })

    expect(result.current.heatmapData.get("2026-05-02")).toBe(3)
    expect(result.current.heatmapData.get("2026-05-01")).toBeUndefined()
  })

  it("computes heatmapCoveredFrom from the oldest entry campus day when a section is capped", () => {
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

    const { result } = renderHook(() => useActivityData(), {
      wrapper: createWrapper("Europe/Moscow", summary),
    })

    expect(result.current.heatmapCoveredFrom).toBe("2026-05-03")
  })

  it("keeps date-only strings on their literal calendar day in a negative-offset campus zone", () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.setSystemTime(new Date("2026-05-10T12:00:00Z"))

    const summary = makeSummary({
      attendance: {
        percent: 100,
        present: 1,
        total: 1,
        trend: 0,
        period_key: "90d",
        daily: [],
        recent: [{ date: "2026-05-01", status: "present", course: "Physics" }],
      },
    })

    const { result } = renderHook(() => useActivityData(), {
      wrapper: createWrapper("America/Los_Angeles", summary),
    })

    expect(result.current.heatmapData.get("2026-05-01")).toBe(1)
    expect(result.current.heatmapData.get("2026-04-30")).toBeUndefined()

    render(<TimelineWithActivityData />, {
      wrapper: createWrapper("America/Los_Angeles", summary),
    })

    expect(screen.getByRole("heading", { level: 3 }).textContent).toBe("May 1, 2026")
    expect(screen.getByRole("article").querySelector("p:last-child")?.textContent).toBe(
      "May 1, 2026"
    )
  })

  it("falls back safely on an invalid date string without throwing", () => {
    const summary = makeSummary({
      attendance: {
        percent: 100,
        present: 1,
        total: 1,
        trend: 0,
        period_key: "90d",
        daily: [],
        recent: [{ date: "not-a-date", status: "present", course: "Physics" }],
      },
    })

    const { result } = renderHook(() => useActivityData(), {
      wrapper: createWrapper("Europe/Moscow", summary),
    })

    expect(result.current.heatmapData.get("not-a-date")).toBe(1)

    render(<TimelineWithActivityData />, {
      wrapper: createWrapper("Europe/Moscow", summary),
    })

    expect(screen.getByRole("heading", { level: 3 }).textContent).toBe("")
    expect(screen.getByRole("article").querySelector("p")?.textContent).toBe(
      "Physics \u2014 registered"
    )
    expect(screen.getByRole("article").querySelector("p:last-child")?.textContent).toBe("")
  })

  it("keeps direct useActivityData formatDate on the browser timezone for timestamps", () => {
    const { result } = renderHook(() => useActivityData(), {
      wrapper: createWrapper("Europe/Moscow", makeSummary()),
    })

    expect(result.current.formatDate("2026-04-20T01:00:00Z")).toBe("April 19, 2026")
  })
})

describe("activity campus day when display timezone is null", () => {
  it("falls back to the date prefix when useCampusDisplayTimezone returns null", () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.setSystemTime(new Date(2026, 4, 10, 12, 0, 0))

    const summary = makeSummary({
      attendance: {
        percent: 100,
        present: 1,
        total: 1,
        trend: 0,
        period_key: "90d",
        daily: [],
        recent: [{ date: "2026-05-01T22:30:00Z", status: "present", course: "Physics" }],
      },
    })

    const zoneSpy = vi
      .spyOn(campusTimezoneContext, "useCampusDisplayTimezone")
      .mockReturnValue(null)
    try {
      const { result } = renderHook(() => useActivityData(), {
        wrapper: createWrapper("Europe/Moscow", summary),
      })

      expect(result.current.heatmapData.get("2026-05-01")).toBe(1)
      expect(result.current.heatmapData.get("2026-05-02")).toBeUndefined()

      render(<TimelineWithActivityData />, {
        wrapper: createWrapper("Europe/Moscow", summary),
      })

      expect(screen.getByRole("heading", { level: 3 }).textContent).toBe("May 1, 2026")
      expect(screen.getByRole("article").querySelector("p:last-child")?.textContent).toBe(
        "May 1, 2026"
      )
    } finally {
      zoneSpy.mockRestore()
    }
  })
})
