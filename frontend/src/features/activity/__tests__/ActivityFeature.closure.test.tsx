import type { ReactNode } from "react"
import { fireEvent, render, screen } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"

import type { AttendanceStats, GradeStats, ParticipationStats } from "@/features/activity/types"

type ChildProps = { children?: ReactNode; ringSize?: number }

const state = vi.hoisted(() => ({
  width: 900,
  reducedMotion: false,
  indicator: null as { left: number; top: number; width: number; height: number } | null,
  setPeriod: vi.fn(),
  comparativeHasData: true,
}))

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)

vi.mock("lucide-react", () => ({
  Activity: () => <span data-testid="timeline-icon" />,
}))

const compare = (left: number, operator: string, right: number) =>
  operator === "<"
    ? left < right
    : operator === "<="
      ? left <= right
      : operator === ">"
        ? left > right
        : left >= right

/**
 * Evaluates a width media query, in min/max or range syntax, at `width` px the
 * way a browser does, so the tests see each breakpoint's exact boundary.
 */
function matchesWidth(query: string, width: number): boolean {
  const valueOf = (operand: string) => {
    if (operand === "width") return width
    if (!/^\d+px$/u.test(operand)) throw new Error(`Unsupported media query: ${query}`)
    return Number.parseInt(operand, 10)
  }
  return query.split(" and ").every((feature) => {
    const body = feature.trim().slice(1, -1).trim()
    const legacy = /^(min|max)-width:\s*(\d+)px$/u.exec(body)
    if (legacy) return compare(width, legacy[1] === "min" ? ">=" : "<=", Number(legacy[2]))
    // Range syntax: `width < 640px`, `1024px <= width < 1200px`.
    const parts = body.split(/\s*([<>]=?)\s*/u)
    if (parts.length < 3 || parts.length % 2 === 0) {
      throw new Error(`Unsupported media query: ${query}`)
    }
    for (let index = 1; index < parts.length; index += 2) {
      if (!compare(valueOf(parts[index - 1]!), parts[index]!, valueOf(parts[index + 1]!))) {
        return false
      }
    }
    return true
  })
}

vi.mock("@/hooks/useMediaQuery", () => ({
  default: (query: string) =>
    query.includes("prefers-reduced-motion")
      ? state.reducedMotion
      : matchesWidth(query, state.width),
}))

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string) => key,
  }),
}))

const activityData = vi.hoisted(() => ({
  t: (key: string) => key,
  period: "90d" as const,
  setPeriod: state.setPeriod,
  attendance: {
    percent: 92,
    present: 9,
    total: 10,
    trend: 1,
    periodLabel: "90 days",
    periodKey: "90d",
    recent: [{ date: "2026-08-01", status: "present" as const }],
  } satisfies AttendanceStats,
  grades: {
    average: 4.4,
    scale: "5" as const,
    trend: 0.3,
    recent: [{ course: "Math", score: 5, date: "2026-08-01" }],
  } satisfies GradeStats,
  participation: {
    events: 2,
    hours: 4,
    groups: 1,
    trend: 1,
    recent: [{ title: "Club", date: "2026-08-01" }],
  } satisfies ParticipationStats,
  hasInitiallyLoaded: true,
  periodOptions: [
    { value: "30d" as const, label: "30 days" },
    { value: "90d" as const, label: "90 days" },
  ],
  separator: "·",
  formatDate: (value?: string | null) => value ?? "",
  attendanceStatusLabel: (status: string) => status,
  attendanceTrendData: [{ date: "2026-08-01", value: 100 }],
  gradesBySubject: [{ label: "Math", value: 5, max: 5 }],
  heatmapData: new Map([["2026-08-01", 3]]),
  hasAnyData: true,
  isError: false,
  error: null,
  refetch: vi.fn(),
  availability: { attendance: true, grades: true, participation: true },
  isPartial: false,
}))

vi.mock("@/hooks/useActivityData", () => ({
  default: () => activityData,
}))

vi.mock("@/hooks/useActivityComparative", () => ({
  useActivityComparative: () => ({
    hasData: state.comparativeHasData,
    attendance: { current: 90, previous: 80, delta: 12.5 },
    grades: { current: 4.5, previous: 4, delta: 12.5 },
    participation: { current: 2, previous: 1, delta: 100 },
  }),
}))

vi.mock("@/hooks/ui/useSlidingIndicator", () => ({
  useSlidingIndicator: () => state.indicator,
}))

vi.mock("@/components/motion/FadeSection", () => ({
  default: ({ children, ...props }: ChildProps & Record<string, unknown>) => (
    <div {...props}>{children}</div>
  ),
}))

vi.mock("@/features/activity/components/ActivityMotivation", () => ({
  ActivityMotivation: () => <div data-testid="activity-motivation" />,
}))
vi.mock("@/features/activity/components/AttendanceCard", () => ({
  AttendanceCard: ({ ringSize }: ChildProps) => <div data-testid="attendance-card">{ringSize}</div>,
}))
vi.mock("@/features/activity/components/GradesCard", () => ({
  GradesCard: ({ ringSize }: ChildProps) => <div data-testid="grades-card">{ringSize}</div>,
}))
vi.mock("@/features/activity/components/ParticipationCard", () => ({
  ParticipationCard: ({ ringSize }: ChildProps) => (
    <div data-testid="participation-card">{ringSize}</div>
  ),
}))
vi.mock("@/features/activity/components/ActivityUnavailableCard", () => ({
  ActivityUnavailableCard: ({ title }: { title: string }) => (
    <div data-testid="activity-unavailable-card">{title}</div>
  ),
}))
vi.mock("@/features/activity/components/ActivityTrendChart", () => ({
  ActivityTrendChart: ({ valueDomain }: { valueDomain?: readonly number[] }) => (
    <div data-testid="activity-trend-chart" data-value-domain={valueDomain?.join("-")} />
  ),
}))
vi.mock("@/features/activity/components/ActivityBarChart", () => ({
  ActivityBarChart: () => <div data-testid="activity-bar-chart" />,
}))
vi.mock("@/features/activity/components/ActivityHeatmap", () => ({
  ActivityHeatmap: () => <div data-testid="activity-heatmap" />,
}))
vi.mock("@/features/activity/components/ActivityComparativeCard", () => ({
  ActivityComparativeCard: ({ label }: { label: string }) => (
    <div data-testid="activity-comparative-card">{label}</div>
  ),
}))
vi.mock("@/features/activity/components/ActivityExportButton", () => ({
  ActivityExportButton: () => <button type="button">export</button>,
}))
vi.mock("@/features/activity/components/ActivityTimeline", () => ({
  ActivityTimeline: () => <div data-testid="activity-timeline" />,
}))

import { ActivityFeature } from "@/features/activity/ActivityFeature"

beforeEach(() => {
  state.width = 900
  state.reducedMotion = false
  state.indicator = null
  state.comparativeHasData = true
  state.setPeriod.mockReset()
  activityData.hasAnyData = true
  activityData.isError = false
  activityData.refetch.mockReset()
  activityData.availability = { attendance: true, grades: true, participation: true }
  activityData.isPartial = false
})

describe("ActivityFeature closure", () => {
  it("applies a solid active fallback before the sliding indicator measures and supports radiogroup keyboard navigation", () => {
    state.indicator = null
    render(<ActivityFeature />)

    const group = screen.getByRole("radiogroup", { name: "activity:a11y.periodSelector" })
    expect(group).toHaveClass("max-w-full", "overflow-x-auto")

    const radio30 = screen.getByRole("radio", { name: "30 days" })
    const radio90 = screen.getByRole("radio", { name: "90 days" })
    expect(radio90).toHaveClass("bg-brand-solid", "text-on-brand")
    expect(radio90).toHaveAttribute("tabindex", "0")
    expect(radio30).not.toHaveClass("bg-brand-solid")
    expect(radio30).toHaveAttribute("tabindex", "-1")

    radio90.focus()
    fireEvent.keyDown(radio90, { key: "ArrowRight" })
    expect(state.setPeriod).toHaveBeenLastCalledWith("30d")
    expect(radio30).toHaveFocus()

    fireEvent.keyDown(radio30, { key: "ArrowDown" })
    expect(state.setPeriod).toHaveBeenLastCalledWith("90d")
    expect(radio90).toHaveFocus()

    fireEvent.keyDown(radio90, { key: "ArrowLeft" })
    expect(state.setPeriod).toHaveBeenLastCalledWith("30d")
    expect(radio30).toHaveFocus()

    fireEvent.keyDown(radio30, { key: "ArrowUp" })
    expect(state.setPeriod).toHaveBeenLastCalledWith("90d")
    expect(radio90).toHaveFocus()

    fireEvent.keyDown(radio90, { key: "Home" })
    expect(state.setPeriod).toHaveBeenLastCalledWith("30d")
    expect(radio30).toHaveFocus()

    fireEvent.keyDown(radio30, { key: "End" })
    expect(state.setPeriod).toHaveBeenLastCalledWith("90d")
    expect(radio90).toHaveFocus()

    state.setPeriod.mockClear()
    fireEvent.keyDown(radio90, { key: "Enter" })
    expect(state.setPeriod).not.toHaveBeenCalled()
  })

  it("renders loaded conditional sections and selects a period", () => {
    state.indicator = { left: 4, top: 2, width: 60, height: 40 }
    const { rerender } = render(<ActivityFeature />)

    expect(screen.getAllByText("96")).toHaveLength(3)
    expect(screen.getByTestId("activity-trend-chart")).toBeInTheDocument()
    expect(screen.getByTestId("activity-bar-chart")).toBeInTheDocument()
    expect(screen.getByTestId("activity-heatmap")).toBeInTheDocument()
    expect(screen.getAllByTestId("activity-comparative-card")).toHaveLength(3)
    expect(screen.getByTestId("activity-timeline")).toBeInTheDocument()
    expect(screen.getByRole("radio", { name: "30 days" })).toHaveAttribute("aria-checked", "false")

    // The registration share is plotted on a fixed 0-100 % axis.
    expect(screen.getByTestId("activity-trend-chart")).toHaveAttribute("data-value-domain", "0-100")
    // The segmented control uses the shared primary fill, like every other one.
    expect(document.querySelector('[role="radiogroup"] > span[aria-hidden="true"]')).toHaveClass(
      "bg-brand-solid"
    )
    expect(screen.getByRole("radio", { name: "90 days" })).toHaveClass("text-on-brand")
    expect(screen.getByRole("radio", { name: "30 days" })).toHaveClass(
      "text-text-primary",
      "hover:text-brand"
    )

    fireEvent.click(screen.getByRole("radio", { name: "30 days" }))
    expect(state.setPeriod).toHaveBeenCalledWith("30d")

    state.reducedMotion = true
    rerender(<ActivityFeature />)
    expect(
      document.querySelector<HTMLElement>('[role="radiogroup"] > span[aria-hidden="true"]')?.style
        .transition
    ).toBe("none")
  })

  it("slides the period indicator with an eased transition unless motion is reduced", () => {
    state.indicator = { left: 4, top: 2, width: 60, height: 40 }
    const { rerender } = render(<ActivityFeature />)
    const indicator = () =>
      document.querySelector<HTMLElement>('[role="radiogroup"] > span[aria-hidden="true"]')

    const easing = "280ms cubic-bezier(0.34, 1.3, 0.64, 1)"
    expect(indicator()?.style.transition).toBe(
      `transform ${easing}, width ${easing}, height ${easing}`
    )

    state.reducedMotion = true
    rerender(<ActivityFeature />)
    expect(indicator()?.style.transition).toBe("none")

    state.reducedMotion = false
    rerender(<ActivityFeature />)
    expect(indicator()?.style.transition).toBe(
      `transform ${easing}, width ${easing}, height ${easing}`
    )
  })

  it("covers every responsive ring size and the empty comparative branch", () => {
    const { rerender } = render(<ActivityFeature />)

    // Each size changes exactly at the Tailwind breakpoint the layout switches
    // at: a max-width bound also matched 640 and 768 px, one pixel too far.
    for (const [width, ringSize] of [
      [375, 68],
      [639, 68],
      [640, 84],
      [767, 84],
      [768, 96],
      [1023, 96],
      [1024, 72],
      [1199, 72],
      [1200, 96],
      [1279, 96],
      [1280, 104],
      [1440, 104],
    ] as const) {
      state.width = width
      rerender(<ActivityFeature />)
      expect(screen.getAllByText(String(ringSize)), `${width}px`).toHaveLength(3)
    }

    state.comparativeHasData = false
    rerender(<ActivityFeature />)
    expect(screen.queryByTestId("activity-comparative-card")).not.toBeInTheDocument()
  })

  it("left-aligns the period control like every segmented control and exposes empty and retry states", () => {
    const { rerender } = render(<ActivityFeature />)
    const periodControl = screen.getByRole("radiogroup")
    expect(periodControl).toHaveClass("w-fit")
    expect(periodControl).not.toHaveClass("mx-auto")
    // The shared page header: the heading is the bare title, the badge sits beside it.
    expect(screen.getByRole("heading", { level: 1, name: "activity:title" })).toBeInTheDocument()
    expect(screen.getByText("activity:hero.badge")).toBeInTheDocument()

    activityData.hasAnyData = false
    rerender(<ActivityFeature />)
    expect(screen.getByText("activity:empty.title")).toBeInTheDocument()

    activityData.isError = true
    rerender(<ActivityFeature />)
    expect(screen.getByRole("alert")).toHaveTextContent("activity:error.title")
    fireEvent.click(screen.getByRole("button", { name: "activity:error.retry" }))
    expect(activityData.refetch).toHaveBeenCalled()
  })

  it("renders an honest unavailable card and retry warning for a partial response", () => {
    activityData.attendance = null as never
    activityData.availability = { attendance: false, grades: true, participation: true }
    activityData.isPartial = true
    render(<ActivityFeature />)

    expect(screen.getByRole("status")).toHaveTextContent("activity:partial.title")
    expect(screen.getAllByTestId("activity-unavailable-card")).toHaveLength(2)
    expect(screen.getByText("activity:sections.attendance.title")).toBeInTheDocument()
    expect(screen.getByText("activity:charts.attendanceTrend")).toBeInTheDocument()
    expect(screen.queryByTestId("attendance-card")).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "activity:partial.retry" }))
    expect(activityData.refetch).toHaveBeenCalledOnce()
  })

  it("does not label an empty partial response as complete or hide its available sections", () => {
    activityData.hasAnyData = false
    activityData.attendance = null as never
    activityData.availability = { attendance: false, grades: true, participation: true }
    activityData.isPartial = true
    render(<ActivityFeature />)

    expect(screen.getByRole("status")).toHaveTextContent("activity:partial.title")
    expect(screen.queryByText("activity:empty.title")).not.toBeInTheDocument()
    expect(screen.getAllByTestId("activity-unavailable-card")).toHaveLength(1)
    expect(screen.getByTestId("grades-card")).toBeInTheDocument()
    expect(screen.getByTestId("participation-card")).toBeInTheDocument()
  })

  it("renders skeleton cards and every unavailable participation/chart branch", () => {
    activityData.hasInitiallyLoaded = false
    const { rerender } = render(<ActivityFeature />)
    expect(screen.getByTestId("participation-card")).toBeInTheDocument()

    activityData.hasInitiallyLoaded = true
    activityData.availability = { attendance: true, grades: false, participation: false }
    rerender(<ActivityFeature />)

    expect(screen.queryByTestId("grades-card")).not.toBeInTheDocument()
    expect(screen.queryByTestId("participation-card")).not.toBeInTheDocument()
    expect(screen.queryByTestId("activity-bar-chart")).not.toBeInTheDocument()
    expect(screen.getAllByTestId("activity-unavailable-card").length).toBeGreaterThanOrEqual(3)
  })
})
