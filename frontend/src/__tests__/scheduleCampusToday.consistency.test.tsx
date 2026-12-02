import { cleanup, render, screen, waitFor, within } from "@testing-library/react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import type { ReactNode } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { pageScheduleQueryOptions, scheduleGroupsQueryOptions } from "@/api/hooks/schedule"
import { DashboardHero } from "@/components/dashboard/DashboardHero"
import { ScheduleCard } from "@/components/dashboard/ScheduleCard"
import { ScheduleMiniCalendar } from "@/components/schedule/ScheduleMiniCalendar"
import type { Lesson } from "@/components/schedule/scheduleUtils"
import { CampusTimezoneProvider } from "@/contexts/CampusTimezoneContext"
import { useClock } from "@/hooks/useClock"
import type { DashboardLesson } from "@/hooks/useDashboardSchedule"
import { useScheduleData } from "@/hooks/useScheduleData"
import { useAuthStore } from "@/stores/useAuthStore"
import type { UserState } from "@/types/Auth"

/**
 * Stage-4 review: captured at 00:37 on Wednesday 2 December in a UTC+2
 * browser, the schedule grid marked Tuesday (campus zone UTC) while the
 * dashboard and the mini-calendar followed the browser clock. Every "today"
 * in the schedule domain now comes from the configured campus zone, so the
 * grid, the mini-calendar, the dashboard lesson list and the dashboard header
 * agree whichever side of midnight (or of a week boundary) the browser is.
 */

vi.mock("@/api/client", () => ({ default: { get: vi.fn() } }))
vi.mock("@/contexts/AuthContext", () => ({ useAuth: vi.fn() }))
vi.mock("@/db/lazy", () => ({ getDatabase: vi.fn(), getDatabaseLazily: vi.fn() }))
vi.mock("@/components/ui/WeatherWidget", () => ({ default: () => null }))

const dashboardLessons = vi.hoisted(() => ({ current: [] as DashboardLesson[] }))
vi.mock("@/hooks/useDashboardSchedule", () => ({
  useDashboardSchedule: () => ({
    data: dashboardLessons.current,
    isLoading: false,
    isFetching: false,
    isError: false,
  }),
}))

vi.mock("@tanstack/react-router", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@tanstack/react-router")),
  Link: ({ children, to: _to, ...props }: { children?: ReactNode; to?: unknown }) => (
    <a href="/schedule" {...props}>
      {children}
    </a>
  ),
  useRouter: () => ({ preloadRoute: vi.fn().mockResolvedValue(undefined) }),
}))

import { useAuth } from "@/contexts/AuthContext"
import { getDatabaseLazily } from "@/db/lazy"

const GROUP_ID = "campus-today-group"
// Europe/Helsinki is UTC+2 in December, like the browser of the review run.
const BROWSER_ZONE = "Europe/Helsinki"

const lesson = (
  id: string,
  weekday: string,
  parity: Lesson["parity"],
  subject: string,
  lessonType: string
): Lesson => ({
  id,
  group_id: GROUP_ID,
  weekday,
  parity,
  start_time: "09:00",
  end_time: "10:30",
  subject,
  teacher: "Преподаватель",
  room: "А-101",
  lesson_type: lessonType,
})

const LESSONS: Lesson[] = [
  // 30 Nov–6 Dec 2026 is ISO week 49 (odd); 7–13 Dec is week 50 (even).
  lesson("monday-odd", "monday", "odd", "Философия", "lecture"),
  lesson("monday-even", "monday", "even", "Операционные системы", "lecture"),
  lesson("tuesday", "tuesday", "both", "Алгоритмы и структуры данных", "lecture"),
  lesson("wednesday", "wednesday", "both", "Математический анализ", "practice"),
]

type ClockField = "getFullYear" | "getMonth" | "getDate" | "getDay" | "getHours" | "getMinutes"

// Captured at import, before any case fakes Date. The fake Date installed by
// vi.useFakeTimers subclasses the native one, so spies on this prototype reach
// both the case's instant (a native Date) and every `new Date()` the
// components construct while the clock is frozen. Spying on the fake class's
// own prototype would leave the native instant reading the real host zone.
const nativeDatePrototype = Date.prototype

/**
 * Model the browser's local calendar for the frozen instant only. Process TZ
 * cannot be changed reliably in worker threads, and calendar dates the
 * components construct (local midnights) must keep native local fields, so
 * the outcome is the same whatever zone the test host itself is in.
 */
function modelBrowserClock(instant: Date) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone: BROWSER_ZONE,
      calendar: "gregory",
      numberingSystem: "latn",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      weekday: "short",
      hour: "numeric",
      minute: "numeric",
      hourCycle: "h23",
    })
      .formatToParts(instant)
      .map(({ type, value }) => [type, value])
  )
  const fields: Record<ClockField, number> = {
    getFullYear: Number(parts.year),
    getMonth: Number(parts.month) - 1,
    getDate: Number(parts.day),
    getDay: ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(parts.weekday!),
    getHours: Number(parts.hour),
    getMinutes: Number(parts.minute),
  }
  for (const field of Object.keys(fields) as ClockField[]) {
    const native = nativeDatePrototype[field]
    vi.spyOn(nativeDatePrototype, field).mockImplementation(function (this: Date) {
      return this.getTime() === instant.getTime() ? fields[field] : native.call(this)
    })
  }
  // The browser's local date formatting is the other side of the boundary too.
  const toLocaleDateString = nativeDatePrototype.toLocaleDateString
  vi.spyOn(nativeDatePrototype, "toLocaleDateString").mockImplementation(function (
    this: Date,
    locales,
    options
  ) {
    return this.getTime() === instant.getTime()
      ? toLocaleDateString.call(this, locales, { timeZone: BROWSER_ZONE, ...options })
      : toLocaleDateString.call(this, locales, options)
  })
}

function newScheduleClient(): QueryClient {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })
  client.setQueryData(scheduleGroupsQueryOptions().queryKey, [{ id: GROUP_ID, name: "ЗИ-301" }])
  client.setQueryData(pageScheduleQueryOptions(GROUP_ID).queryKey, LESSONS)
  return client
}

function ScheduleGridToday() {
  const { hasToday, todayIdx, weekdayLabels, todayLessons, selectedGroup } = useScheduleData()
  return (
    <section aria-label="schedule grid" data-group={selectedGroup ?? ""}>
      <p data-testid="grid-today">{hasToday ? weekdayLabels[todayIdx] : "none"}</p>
      <ul>
        {todayLessons.map((item) => (
          <li key={item.id}>{item.subject}</li>
        ))}
      </ul>
    </section>
  )
}

/** The dashboard page's header wiring: its clock hook feeding the hero. */
function DashboardHeader() {
  const { hh, mm, dateStr, time, isReady } = useClock("en-US")
  return (
    <section aria-label="dashboard header">
      <DashboardHero
        user={null}
        time={time}
        hh={hh}
        mm={mm}
        dateStr={dateStr}
        isClockReady={isReady}
        isNarrow={false}
        prefersReducedMotion
      />
    </section>
  )
}

function renderSurfaces(instant: Date, campusZone: string) {
  return render(
    <QueryClientProvider client={newScheduleClient()}>
      <CampusTimezoneProvider timeZone={campusZone}>
        <ScheduleGridToday />
        <section aria-label="mini calendar">
          <ScheduleMiniCalendar nowTick={instant} />
        </section>
        <DashboardHeader />
        <section aria-label="dashboard schedule">
          <ScheduleCard userRole="student" userGroupId={GROUP_ID} time={instant} />
        </section>
      </CampusTimezoneProvider>
    </QueryClientProvider>
  )
}

const region = (name: string) => screen.getByRole("region", { name })

const listedSubjects = (name: string) =>
  within(within(region(name)).getByRole("list"))
    .getAllByRole("listitem")
    .map((item) => item.textContent ?? "")

beforeEach(() => {
  const user = { id: "campus-today-user", role: "student", group_id: GROUP_ID } as UserState
  vi.mocked(useAuth).mockReturnValue({ user } as never)
  useAuthStore.setState({ user, loading: false })
  vi.mocked(getDatabaseLazily).mockResolvedValue({
    schedule: { bulkUpsert: vi.fn().mockResolvedValue(undefined) },
  } as never)
  dashboardLessons.current = LESSONS as DashboardLesson[]
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.useRealTimers()
  useAuthStore.setState({ user: null, loading: true })
  dashboardLessons.current = []
})

describe("schedule-domain today across the schedule page and dashboard", () => {
  it.each([
    {
      case: "campus still on Tuesday after browser midnight (review stand, campus UTC)",
      instant: "2026-12-01T22:37:00.000Z",
      campusZone: "UTC",
      browser: { date: 2, hours: 0, minutes: 37 },
      day: "Tuesday",
      calendarDate: "December 1, 2026",
      heroDate: "Tuesday, December 1",
      clock: "22:37",
      week: "Week 49 · odd",
      greeting: "Good evening",
      subject: "Алгоритмы и структуры данных",
    },
    {
      case: "campus already on Wednesday before browser midnight (campus Moscow)",
      instant: "2026-12-01T21:30:00.000Z",
      campusZone: "Europe/Moscow",
      browser: { date: 1, hours: 23, minutes: 30 },
      day: "Wednesday",
      calendarDate: "December 2, 2026",
      heroDate: "Wednesday, December 2",
      clock: "00:30",
      week: "Week 49 · odd",
      greeting: "Good night",
      subject: "Математический анализ",
    },
    {
      case: "campus already in the next (even) week while the browser is on Sunday",
      instant: "2026-12-06T21:30:00.000Z",
      campusZone: "Europe/Moscow",
      browser: { date: 6, hours: 23, minutes: 30 },
      day: "Monday",
      calendarDate: "December 7, 2026",
      heroDate: "Monday, December 7",
      clock: "00:30",
      week: "Week 50 · even",
      greeting: "Good night",
      // Only the even-week Monday lesson: odd-week rows belong to week 49.
      subject: "Операционные системы",
    },
  ])("marks the campus day everywhere: $case", async (expected) => {
    const instant = new Date(expected.instant)
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.setSystemTime(instant)
    modelBrowserClock(instant)
    // The browser's own calendar is on the other side of the boundary.
    expect(new Date().getDate()).toBe(expected.browser.date)
    expect([instant.getHours(), instant.getMinutes()]).toEqual([
      expected.browser.hours,
      expected.browser.minutes,
    ])

    renderSurfaces(instant, expected.campusZone)

    // Schedule grid (and its mobile day chips): useScheduleData's todayIdx.
    await waitFor(() => expect(region("schedule grid")).toHaveAttribute("data-group", GROUP_ID))
    expect(screen.getByTestId("grid-today")).toHaveTextContent(expected.day)
    expect(listedSubjects("schedule grid")).toEqual([expected.subject])

    // The mini-calendar beside the grid marks the same calendar date.
    const marked = within(region("mini calendar"))
      .getAllByRole("button")
      .filter((button) => button.getAttribute("aria-current") === "date")
    expect(marked.map((button) => button.getAttribute("aria-label"))).toEqual([
      expected.calendarDate,
    ])

    // Dashboard header: campus clock, date, academic week, parity and greeting.
    const header = region("dashboard header")
    const status = within(header).getByRole("status")
    expect(status).toHaveTextContent(expected.clock)
    expect(status).toHaveTextContent(expected.heroDate)
    expect(status).toHaveTextContent(expected.week)
    expect(within(header).getByRole("heading", { level: 1 })).toHaveTextContent(expected.greeting)

    // Dashboard "Today's schedule" lists the same day's (and week's) lessons.
    const dashboardSubjects = listedSubjects("dashboard schedule")
    expect(dashboardSubjects).toHaveLength(1)
    expect(dashboardSubjects[0]).toContain(expected.subject)
  })
})
