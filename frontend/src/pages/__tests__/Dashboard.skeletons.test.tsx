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

/** The placeholder blocks drawn inside a card's skeleton, in document order. */
function placeholderBlocks(cardSelector: string): HTMLElement[] {
  return [
    ...document.querySelectorAll<HTMLElement>(
      `${cardSelector} .skeleton-morph-skeleton [aria-busy="true"]`
    ),
  ]
}

/** A block without a size collapses to nothing and stops reserving the card's space. */
function expectEveryBlockSized(blocks: HTMLElement[]) {
  for (const block of blocks) {
    expect(block.style.width).not.toBe("")
    expect(block.style.height).not.toBe("")
  }
}

const roundedBlocks = (blocks: HTMLElement[]) =>
  blocks.filter((block) => block.style.borderRadius !== "")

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
  // makes the grid jump when the data arrives, so each one mirrors its card:
  // a title block followed by the same rows the loaded card lists.
  it("lays the schedule placeholder out as a title and three lesson rows of three blocks", () => {
    render(<Dashboard />)

    const blocks = placeholderBlocks(".vt-dash-schedule")
    expect(blocks).toHaveLength(1 + 3 * 3)
    expectEveryBlockSized(blocks)
  })

  it("lays the news placeholder out as a title and two article rows with a round thumbnail", () => {
    render(<Dashboard />)

    const blocks = placeholderBlocks(".vt-dash-news")
    expect(blocks).toHaveLength(1 + 2 * 3)
    expectEveryBlockSized(blocks)
    expect(roundedBlocks(blocks)).toHaveLength(2)
  })

  it("lays the events placeholder out as a title, two rounded filter chips and three event rows", () => {
    render(<Dashboard />)

    const blocks = placeholderBlocks(".vt-dash-events")
    expect(blocks).toHaveLength(1 + 2 + 3 * 3)
    expectEveryBlockSized(blocks)
    expect(roundedBlocks(blocks)).toHaveLength(2)
  })
})
