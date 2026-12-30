import { fireEvent, render, screen, within } from "@testing-library/react"
import { I18nextProvider } from "react-i18next"
import { afterEach, describe, expect, it, vi } from "vitest"

import type { AttendanceStats, GradeStats, ParticipationStats } from "../../types"
import { ActivityTimeline } from "../ActivityTimeline"
import enActivity from "@/i18n/locales/en/activity.json"
import { createLazyI18n } from "@/tests/helpers/lazyI18n"

type CampusTimezoneModule = typeof import("@/contexts/CampusTimezoneContext")

const campusTimezone = vi.hoisted(() => ({ value: "UTC" as string | null }))

vi.mock("@/contexts/CampusTimezoneContext", async (importOriginal) => {
  const actual = await importOriginal<CampusTimezoneModule>()
  return { ...actual, useCampusDisplayTimezone: () => campusTimezone.value }
})

type Props = React.ComponentProps<typeof ActivityTimeline>

const attendanceStats = (recent: AttendanceStats["recent"]): AttendanceStats => ({
  percent: 0,
  present: 0,
  total: 0,
  trend: 0,
  periodLabel: "30 days",
  periodKey: "30d",
  recent,
})
const gradeStats = (recent: GradeStats["recent"]): GradeStats => ({
  average: 0,
  scale: "5",
  trend: 0,
  recent,
})
const participationStats = (recent: ParticipationStats["recent"]): ParticipationStats => ({
  events: 0,
  trend: 0,
  recent,
})

function renderTimeline(props: Partial<Props>, requestedNamespaces?: string[]) {
  const i18n = createLazyI18n({ activity: enActivity }, { language: "en", requestedNamespaces })
  const wrap = (next: Partial<Props>) => (
    <I18nextProvider i18n={i18n}>
      <ActivityTimeline
        hasInitiallyLoaded
        attendanceStatusLabel={(status) => (status === "present" ? "registered" : status)}
        formatDate={(date) => `on ${date}`}
        {...next}
      />
    </I18nextProvider>
  )
  const view = render(wrap(props))
  return { ...view, rerenderTimeline: (next: Partial<Props>) => view.rerender(wrap(next)) }
}

const titles = () =>
  screen.getAllByRole("article").map((article) => article.querySelector("p")!.textContent)
const headings = () =>
  screen.queryAllByRole("heading", { level: 3 }).map((node) => node.textContent)

const courseEntries = (count: number, prefix = "Course") =>
  Array.from({ length: count }, (_, index) => ({
    date: `2026-02-${String(index + 1).padStart(2, "0")}`,
    status: "present" as const,
    course: `${prefix} ${index + 1}`,
  }))

afterEach(() => {
  vi.useRealTimers()
  campusTimezone.value = "UTC"
})

describe("ActivityTimeline", () => {
  it("merges attendance, grades and participation, newest first, with undated rows last", () => {
    renderTimeline({
      attendance: attendanceStats([
        { date: "unknown-a", status: "present", course: "A" },
        { date: "2026-02-10", status: "present", course: "B" },
      ]),
      grades: gradeStats([{ date: "2026-02-20", course: "C", score: 5 }]),
      participation: participationStats([
        { date: "unknown-d", title: "D" },
        { date: "2026-01-05", title: "E" },
      ]),
    })

    expect(titles()).toEqual(["C \u2014 5", "B \u2014 registered", "E", "A \u2014 registered", "D"])
  })

  it("updates the list when the activity changes", () => {
    const { rerenderTimeline } = renderTimeline({
      attendance: attendanceStats([{ date: "2026-02-10", status: "present", course: "B" }]),
    })
    expect(titles()).toEqual(["B \u2014 registered"])

    rerenderTimeline({
      attendance: attendanceStats([{ date: "2026-02-10", status: "present", course: "B" }]),
      grades: gradeStats([{ date: "2026-02-20", course: "C", score: 5 }]),
    })
    expect(titles()).toEqual(["C \u2014 5", "B \u2014 registered"])
  })

  it("heads each day once, in the form of the given formatter", () => {
    renderTimeline({
      attendance: attendanceStats([
        { date: "2026-02-10T08:00:00Z", status: "present", course: "B" },
        { date: "2026-02-10T09:00:00Z", status: "present", course: "C" },
        { date: "2026-02-09T09:00:00Z", status: "present", course: "D" },
      ]),
    })

    expect(headings()).toEqual(["on 2026-02-10", "on 2026-02-09"])
    expect(titles()).toEqual(["C \u2014 registered", "B \u2014 registered", "D \u2014 registered"])
  })

  it("passes each row its position for the staggered entrance", () => {
    renderTimeline({ attendance: attendanceStats(courseEntries(3)) })

    expect(
      screen
        .getAllByRole("article")
        .map((article) => article.style.getPropertyValue("--stagger-index"))
    ).toEqual(["0", "1", "2"])
  })

  it("shows no day heading for entries without a date", () => {
    renderTimeline({ grades: gradeStats([{ date: "", course: "Math", score: 4 }]) })

    expect(titles()).toEqual(["Math \u2014 4"])
    expect(headings()).toEqual([])
  })

  it("does not treat a prefixed string ending in a date as a date-only entry", () => {
    renderTimeline({ grades: gradeStats([{ date: "x2026-99-99", course: "Math", score: 4 }]) })

    expect(headings()).toEqual(["on x2026-99-9"])
  })

  it("explains an empty history under its title", () => {
    renderTimeline({ attendance: attendanceStats([]) })

    const region = screen.getByRole("region", { name: "Activity timeline" })
    expect(within(region).getByRole("heading", { level: 2, name: "Recent Activity" })).toBeVisible()
    expect(within(region).getByText("No recent activity")).toBeVisible()
    expect(screen.queryAllByRole("article")).toHaveLength(0)
  })

  it("renders nothing before the first load", () => {
    const { container } = renderTimeline({ hasInitiallyLoaded: false })
    expect(container).toBeEmptyDOMElement()
  })

  it("loads the activity namespace for its labels", () => {
    const requested: string[] = []
    renderTimeline({ attendance: attendanceStats(courseEntries(1)) }, requested)

    expect(requested).toContain("activity")
    const region = screen.getByRole("region", { name: "Activity timeline" })
    expect(within(region).getByRole("heading", { level: 2, name: "Recent Activity" })).toBeVisible()
  })

  it("offers ten rows at a time and no button once all are shown", () => {
    renderTimeline({ attendance: attendanceStats(courseEntries(10)) })
    expect(screen.getAllByRole("article")).toHaveLength(10)
    expect(screen.queryByRole("button", { name: "Show more" })).toBeNull()
  })

  it("reveals ten more rows per click until everything is shown", () => {
    renderTimeline({ attendance: attendanceStats(courseEntries(21)) })
    expect(screen.getAllByRole("article")).toHaveLength(10)

    fireEvent.click(screen.getByRole("button", { name: "Show more" }))
    expect(screen.getAllByRole("article")).toHaveLength(20)
    expect(screen.getByRole("button", { name: "Show more" })).toBeVisible()

    fireEvent.click(screen.getByRole("button", { name: "Show more" }))
    expect(screen.getAllByRole("article")).toHaveLength(21)
    expect(screen.queryByRole("button", { name: "Show more" })).toBeNull()
  })

  it("hides the button once a click shows exactly the last rows", () => {
    renderTimeline({ attendance: attendanceStats(courseEntries(20)) })

    fireEvent.click(screen.getByRole("button", { name: "Show more" }))
    expect(screen.getAllByRole("article")).toHaveLength(20)
    expect(screen.queryByRole("button", { name: "Show more" })).toBeNull()
  })
})

describe("ActivityTimeline today and yesterday", () => {
  const entriesAround = (...dates: string[]) =>
    attendanceStats(dates.map((date) => ({ date, status: "present" as const, course: date })))

  it("names today and yesterday in the campus time zone, whatever the browser clock says", () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    // 2026-03-01 23:30 UTC: already 2 March in Tokyo, still 1 March in Los Angeles
    vi.setSystemTime(new Date("2026-03-01T23:30:00Z"))
    const attendance = entriesAround("2026-03-02", "2026-03-01", "2026-02-28")

    campusTimezone.value = "Asia/Tokyo"
    const { rerenderTimeline } = renderTimeline({ attendance })
    expect(headings()).toEqual(["Today", "Yesterday", "on 2026-02-28"])

    campusTimezone.value = "America/Los_Angeles"
    rerenderTimeline({ attendance })
    expect(headings()).toEqual(["on 2026-03-02", "Today", "Yesterday"])
  })

  it("falls back to the clock of the browser while the campus time zone is unknown", () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.setSystemTime(new Date(2026, 2, 5, 12, 0, 0))
    campusTimezone.value = null

    renderTimeline({ attendance: entriesAround("2026-03-05", "2026-03-04", "2026-03-03") })

    expect(headings()).toEqual(["Today", "Yesterday", "on 2026-03-03"])
  })
})

describe("ActivityTimeline rows", () => {
  it("plays the entry animation again when only the course of an attendance entry changes", () => {
    const row = (course: string) => ({
      attendance: attendanceStats([{ date: "2026-02-10", status: "present", course }]),
    })
    const { rerenderTimeline } = renderTimeline(row("Algebra"))
    const before = screen.getByRole("article")

    rerenderTimeline(row("Physics"))

    // The entry animation is a CSS animation of the row, so only a new row element plays it.
    expect(screen.getByRole("article")).not.toBe(before)
    expect(titles()).toEqual(["Physics — registered"])
  })
})
