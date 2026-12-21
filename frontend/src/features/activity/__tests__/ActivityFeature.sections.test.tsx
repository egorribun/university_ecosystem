import type { ReactNode } from "react"
import { fireEvent, render, screen } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"

import type { AttendanceStats, GradeStats, ParticipationStats } from "@/features/activity/types"

type ChildProps = { children?: ReactNode }
type Translate = (key: string) => string

const feed = vi.hoisted(() => ({
  setPeriod: vi.fn(),
  refetch: vi.fn(),
  comparativeHasData: true,
  t: ((key: string) => key) as Translate,
  data: {} as Record<string, unknown>,
}))

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)
vi.mock("lucide-react", () => ({ Activity: () => <span data-testid="timeline-icon" /> }))
vi.mock("@/hooks/useMediaQuery", () => ({ default: () => false }))
vi.mock("@/hooks/ui/useSlidingIndicator", () => ({ useSlidingIndicator: () => null }))
vi.mock("@/components/motion/FadeSection", () => ({
  default: ({ children }: ChildProps) => <div>{children}</div>,
}))
vi.mock("@/hooks/useActivityData", async () => {
  const { createLazyI18n } = await import("@/tests/helpers/lazyI18n")
  const bundle = (await import("@/i18n/locales/en/activity.json")).default
  const i18n = createLazyI18n({ activity: bundle }, { language: "en", ns: ["activity"] })
  feed.t = i18n.t.bind(i18n) as Translate
  return { default: () => ({ ...feed.data, t: feed.t }) }
})
vi.mock("@/hooks/useActivityComparative", () => ({
  useActivityComparative: () => ({
    hasData: feed.comparativeHasData,
    attendance: { current: 90, previous: 80, delta: 12.5 },
    grades: { current: 4.5, previous: 4, delta: 12.5 },
    participation: { current: 2, previous: 1, delta: 100 },
  }),
}))

vi.mock("@/features/activity/components/ActivityMotivation", () => ({
  ActivityMotivation: () => <div data-testid="motivation" />,
}))
vi.mock("@/features/activity/components/AttendanceCard", () => ({
  AttendanceCard: () => <div data-testid="attendance-card" />,
}))
vi.mock("@/features/activity/components/GradesCard", () => ({
  GradesCard: () => <div data-testid="grades-card" />,
}))
vi.mock("@/features/activity/components/ParticipationCard", () => ({
  ParticipationCard: () => <div data-testid="participation-card" />,
}))
vi.mock("@/features/activity/components/ActivityUnavailableCard", () => ({
  ActivityUnavailableCard: ({ title }: { title: string }) => (
    <div data-testid="unavailable-card">{title}</div>
  ),
}))
vi.mock("@/features/activity/components/ActivityTrendChart", () => ({
  ActivityTrendChart: ({ ariaLabel }: { ariaLabel: string }) => (
    <div data-testid="trend-chart" data-label={ariaLabel} />
  ),
}))
vi.mock("@/features/activity/components/ActivityBarChart", () => ({
  ActivityBarChart: ({ ariaLabel }: { ariaLabel: string }) => (
    <div data-testid="bar-chart" data-label={ariaLabel} />
  ),
}))
vi.mock("@/features/activity/components/ActivityHeatmap", () => ({
  ActivityHeatmap: ({ ariaLabel }: { ariaLabel: string }) => (
    <div data-testid="heatmap" data-label={ariaLabel} />
  ),
}))
vi.mock("@/features/activity/components/ActivityComparativeCard", () => ({
  ActivityComparativeCard: ({ label, format }: { label: string; format: string }) => (
    <div data-testid="comparative-card" data-format={format}>
      {label}
    </div>
  ),
}))
vi.mock("@/features/activity/components/ActivityExportButton", () => ({
  ActivityExportButton: () => <button type="button">export</button>,
}))
vi.mock("@/features/activity/components/ActivityTimeline", () => ({
  ActivityTimeline: () => <div data-testid="timeline" />,
}))

import { ActivityFeature } from "@/features/activity/ActivityFeature"

type FeedState = {
  isError: boolean
  hasInitiallyLoaded: boolean
  hasAnyData: boolean
  isPartial: boolean
  /** Whether at least one of the three sections could be loaded. */
  someSectionAvailable: boolean
}

const PERIODS = [
  { value: "30d" as const, label: "30 days" },
  { value: "90d" as const, label: "90 days" },
  { value: "180d" as const, label: "180 days" },
]

function setFeed(state: Partial<FeedState>, overrides: Record<string, unknown> = {}) {
  const { isError, hasInitiallyLoaded, hasAnyData, isPartial, someSectionAvailable } = {
    isError: false,
    hasInitiallyLoaded: true,
    hasAnyData: true,
    isPartial: false,
    someSectionAvailable: true,
    ...state,
  }
  feed.data = {
    period: "90d",
    setPeriod: feed.setPeriod,
    attendance: {
      percent: 92,
      present: 9,
      total: 10,
      trend: 1,
      periodLabel: "90 days",
      periodKey: "90d",
      recent: [],
    } satisfies AttendanceStats,
    grades: { average: 4.4, scale: "5", trend: 0.3, recent: [] } satisfies GradeStats,
    participation: { events: 2, trend: 1, recent: [] } satisfies ParticipationStats,
    hasInitiallyLoaded,
    hasAnyData,
    isError,
    isPartial,
    refetch: feed.refetch,
    availability: {
      attendance: someSectionAvailable,
      grades: false,
      participation: false,
    },
    periodOptions: PERIODS,
    separator: " · ",
    formatDate: (value?: string | null) => value ?? "",
    attendanceStatusLabel: (status: string) => status,
    attendanceTrendData: [],
    gradesBySubject: [],
    heatmapData: new Map(),
    heatmapCoveredFrom: null,
    ...overrides,
  }
}

const present = (testId: string) => screen.queryByTestId(testId) !== null
const region = (name: string) => screen.queryByRole("region", { name }) !== null

beforeEach(() => {
  feed.setPeriod.mockReset()
  feed.refetch.mockReset()
  feed.comparativeHasData = true
  setFeed({})
})

describe("ActivityFeature sections by data state", () => {
  const flags = [false, true]
  const states: FeedState[] = flags.flatMap((isError) =>
    flags.flatMap((hasInitiallyLoaded) =>
      flags.flatMap((hasAnyData) =>
        flags.flatMap((isPartial) =>
          flags.map((someSectionAvailable) => ({
            isError,
            hasInitiallyLoaded,
            hasAnyData,
            isPartial,
            someSectionAvailable,
          }))
        )
      )
    )
  )

  it.each(states)("shows exactly the sections that fit %j", (state) => {
    setFeed(state)
    render(<ActivityFeature />)

    const { isError, hasInitiallyLoaded, hasAnyData, isPartial, someSectionAvailable } = state
    const loadedWithData = hasInitiallyLoaded && hasAnyData && !isError

    // Messages
    expect(screen.queryByRole("alert") !== null).toBe(isError)
    expect(screen.queryByText("No activity yet") !== null).toBe(
      !isError && hasInitiallyLoaded && !hasAnyData && !isPartial
    )
    expect(screen.queryByRole("status") !== null).toBe(!isError && isPartial)

    // Summary cards: while loading, with data, after a partial answer, or when a section exists
    expect(region("Activity")).toBe(
      !isError && (!hasInitiallyLoaded || hasAnyData || isPartial || someSectionAvailable)
    )

    // Content that needs a finished, error-free load with data
    expect(present("motivation")).toBe(!isError && hasAnyData)
    expect(present("timeline")).toBe(!isError && hasAnyData)
    expect(region("Analytics")).toBe(loadedWithData)
    expect(present("heatmap")).toBe(loadedWithData)
    expect(region("Period Comparison")).toBe(loadedWithData)
  })

  it("hides the period comparison when it has nothing to compare", () => {
    feed.comparativeHasData = false
    render(<ActivityFeature />)

    expect(region("Analytics")).toBe(true)
    expect(region("Period Comparison")).toBe(false)
  })
})

describe("ActivityFeature texts", () => {
  it("explains a failed load and offers to retry it", () => {
    setFeed({ isError: true })
    render(<ActivityFeature />)

    const alert = screen.getByRole("alert")
    expect(alert).toHaveTextContent("Activity is temporarily unavailable")
    expect(alert).toHaveTextContent(
      "We couldn't load your activity. Check your connection and try again."
    )
    fireEvent.click(screen.getByRole("button", { name: "Try again" }))
    expect(feed.refetch).toHaveBeenCalledOnce()
  })

  it("explains an empty history", () => {
    setFeed({ hasAnyData: false })
    render(<ActivityFeature />)

    expect(screen.getByText("No activity yet")).toBeVisible()
    expect(
      screen.getByText(
        "Your activity will appear here as you receive grades and register for events"
      )
    ).toBeVisible()
  })

  it("explains a partial answer and offers to retry the missing data", () => {
    setFeed({ isPartial: true })
    render(<ActivityFeature />)

    const status = screen.getByRole("status")
    expect(status).toHaveTextContent("Some activity data is unavailable")
    expect(status).toHaveTextContent(
      "Available sections are shown below. You can retry the missing sources."
    )
    fireEvent.click(screen.getByRole("button", { name: "Retry missing data" }))
    expect(feed.refetch).toHaveBeenCalledOnce()
  })

  it("names the unavailable cards and charts after their sections", () => {
    setFeed({ isPartial: true })
    render(<ActivityFeature />)

    expect(screen.getAllByTestId("unavailable-card").map((card) => card.textContent)).toEqual([
      "Performance",
      "Participation",
      "Grades by subject",
    ])
  })

  it("labels the charts, the heatmap and the comparison cards", () => {
    setFeed({}, { availability: { attendance: true, grades: true, participation: true } })
    render(<ActivityFeature />)

    expect(screen.getByTestId("trend-chart")).toHaveAttribute(
      "data-label",
      "Line chart showing event registration percentage over time"
    )
    expect(screen.getByTestId("bar-chart")).toHaveAttribute(
      "data-label",
      "Bar chart showing grades by subject"
    )
    expect(screen.getByTestId("heatmap")).toHaveAttribute(
      "data-label",
      "Activity heatmap calendar showing daily contributions"
    )
    expect(screen.getByRole("heading", { level: 2, name: "Analytics" })).toBeVisible()
    expect(screen.getByRole("heading", { level: 2, name: "Period Comparison" })).toBeVisible()
    expect(
      screen
        .getAllByTestId("comparative-card")
        .map((card) => [card.textContent, card.dataset.format])
    ).toEqual([
      ["Registrations", "percent"],
      ["Avg. grade", "decimal"],
      ["Events", "count"],
    ])
  })

  it("compares only the sections that could be loaded", () => {
    setFeed({}, { availability: { attendance: false, grades: true, participation: false } })
    render(<ActivityFeature />)

    expect(screen.getAllByTestId("comparative-card").map((card) => card.textContent)).toEqual([
      "Avg. grade",
    ])
    expect(screen.queryByTestId("trend-chart")).toBeNull()
    expect(screen.getByTestId("bar-chart")).toBeVisible()
  })
})

describe("ActivityFeature period selector", () => {
  const radio = (name: string) => screen.getByRole("radio", { name })

  it("marks the chosen period and keeps only it in the tab order", () => {
    render(<ActivityFeature />)

    expect(radio("90 days")).toHaveAttribute("aria-checked", "true")
    expect(radio("90 days")).toHaveAttribute("tabindex", "0")
    for (const other of ["30 days", "180 days"]) {
      expect(radio(other)).toHaveAttribute("aria-checked", "false")
      expect(radio(other)).toHaveAttribute("tabindex", "-1")
    }
  })

  it.each([
    { from: "90 days", key: "ArrowLeft", to: "30d", focus: "30 days" },
    { from: "90 days", key: "ArrowUp", to: "30d", focus: "30 days" },
    { from: "30 days", key: "ArrowLeft", to: "180d", focus: "180 days" },
    { from: "30 days", key: "ArrowUp", to: "180d", focus: "180 days" },
    { from: "90 days", key: "ArrowRight", to: "180d", focus: "180 days" },
    { from: "90 days", key: "ArrowDown", to: "180d", focus: "180 days" },
    { from: "180 days", key: "ArrowRight", to: "30d", focus: "30 days" },
    { from: "180 days", key: "ArrowDown", to: "30d", focus: "30 days" },
    { from: "180 days", key: "Home", to: "30d", focus: "30 days" },
    { from: "30 days", key: "End", to: "180d", focus: "180 days" },
  ])("moves from $from to $to on $key and keeps the page still", ({ from, key, to, focus }) => {
    render(<ActivityFeature />)
    radio(from).focus()

    const notPrevented = fireEvent.keyDown(radio(from), { key })

    expect(notPrevented).toBe(false)
    expect(feed.setPeriod).toHaveBeenCalledExactlyOnceWith(to)
    expect(radio(focus)).toHaveFocus()
  })

  it("leaves other keys alone", () => {
    render(<ActivityFeature />)

    const notPrevented = fireEvent.keyDown(radio("90 days"), { key: "Tab" })

    expect(notPrevented).toBe(true)
    expect(feed.setPeriod).not.toHaveBeenCalled()
  })
})
