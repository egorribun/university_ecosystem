import type { ReactNode } from "react"
import { render } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const state = vi.hoisted(() => ({
  scheduleQuery: { isLoading: true },
  newsQuery: { isPending: true, isLoading: true },
  eventsQuery: { isPending: true, isLoading: true },
}))

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)
vi.mock("@/components/layout/PageLayout", () => ({
  PageLayout: ({ children }: { children?: ReactNode }) => <main>{children}</main>,
}))
vi.mock("@/contexts/AuthContext", () => ({
  useAuth: () => ({ user: { role: "student", group_id: "group-1" }, loading: false }),
}))
vi.mock("@/contexts/LanguageContext", () => ({
  getLocaleForLanguage: () => "en-US",
  useLanguage: () => ({ language: "en" }),
}))
vi.mock("@/hooks/useClock", () => ({
  useClock: () => ({
    hh: "10",
    mm: "30",
    dateStr: "Monday",
    time: new Date("2026-10-05T10:30:00.000Z"),
    isReady: true,
  }),
}))
vi.mock("@/hooks/useMediaQuery", () => ({ default: () => false }))
vi.mock("@/hooks/useDashboardSchedule", () => ({
  useDashboardSchedule: () => state.scheduleQuery,
}))
vi.mock("@/hooks/useDashboardNews", () => ({ useDashboardNews: () => state.newsQuery }))
vi.mock("@/hooks/useDashboardEvents", () => ({ useDashboardEvents: () => state.eventsQuery }))
vi.mock("@/hooks/useDashboardStories", () => ({
  useDashboardStories: () => ({ data: [], isLoading: false }),
}))
vi.mock("@/components/dashboard/DashboardHero", () => ({ DashboardHero: () => null }))
vi.mock("@/components/stories", () => ({ DashboardStories: () => null }))
vi.mock("@/components/dashboard/ScheduleCard", () => ({ ScheduleCard: () => <article /> }))
vi.mock("@/components/dashboard/NewsCard", () => ({ NewsCard: () => <article /> }))
vi.mock("@/components/dashboard/EventsCard", () => ({ EventsCard: () => <article /> }))
vi.mock("@/components/dashboard/DashboardSkeleton", () => ({ DashboardSkeleton: () => null }))
vi.mock("@/components/error/WidgetErrorBoundary", () => ({
  WidgetErrorBoundary: ({ children }: { children: ReactNode }) => <>{children}</>,
}))

import Dashboard from "../Dashboard"

/** Size of each placeholder block, in document order: [width, height, border radius]. */
function placeholderSizes(cardSelector: string): string[][] {
  const placeholders = document.querySelectorAll<HTMLElement>(
    `${cardSelector} .skeleton-morph-skeleton [aria-busy="true"]`
  )
  return [...placeholders].map((block) => [
    block.style.width,
    block.style.height,
    block.style.borderRadius,
  ])
}

beforeEach(() => {
  window.sessionStorage.setItem("dash-cascade-done", "1")
  state.scheduleQuery = { isLoading: true }
  state.newsQuery = { isPending: true, isLoading: true }
  state.eventsQuery = { isPending: true, isLoading: true }
})

afterEach(() => {
  window.sessionStorage.clear()
  vi.restoreAllMocks()
})

describe("Dashboard loading placeholders", () => {
  // A placeholder that is shorter or narrower than the card it stands in for
  // makes the grid jump when the data arrives, so each one mirrors its card.
  it("lays the schedule placeholder out as a title and three lesson rows", () => {
    render(<Dashboard />)

    expect(placeholderSizes(".vt-dash-schedule")).toEqual([
      ["60%", "1.5rem", ""],
      ...[1, 2, 3].flatMap(() => [
        ["5rem", "1.125rem", ""],
        ["7.5rem", "1.25rem", ""],
        ["60%", "0.875rem", ""],
      ]),
    ])
  })

  it("lays the news placeholder out as a title and two round-thumbnail article rows", () => {
    render(<Dashboard />)

    expect(placeholderSizes(".vt-dash-news")).toEqual([
      ["50%", "1.5rem", ""],
      ...[1, 2].flatMap(() => [
        ["2.75rem", "2.75rem", "9999rem"],
        ["90%", "1rem", ""],
        ["70%", "0.875rem", ""],
      ]),
    ])
  })

  it("lays the events placeholder out as a title, two filter chips and three event rows", () => {
    render(<Dashboard />)

    expect(placeholderSizes(".vt-dash-events")).toEqual([
      ["55%", "1.5rem", ""],
      ["4rem", "2rem", "0.75rem"],
      ["4rem", "2rem", "0.75rem"],
      ...[1, 2, 3].flatMap(() => [
        ["80%", "1rem", ""],
        ["7.5rem", "0.875rem", ""],
        ["5rem", "0.875rem", ""],
      ]),
    ])
  })
})
