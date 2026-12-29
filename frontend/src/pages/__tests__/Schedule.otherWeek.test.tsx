/**
 * Viewing another week on the schedule page with its real data hook, store,
 * settings panel, timetable, mobile view, header, and mini-calendar.
 */
import type { ReactNode } from "react"
import { QueryClient } from "@tanstack/react-query"
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { pageScheduleQueryOptions, scheduleGroupsQueryOptions } from "@/api/hooks/schedule"
import { setQueryCacheIdentity } from "@/app/queryClient"
import type { Lesson } from "@/components/schedule/scheduleUtils"
import { CampusTimezoneProvider } from "@/contexts/CampusTimezoneContext"
import Schedule from "@/pages/Schedule"
import { useScheduleUIStore } from "@/stores/scheduleUIStore"
import { acceptBrowserSessionGeneration } from "@/stores/sessionEpoch"
import { useAuthStore } from "@/stores/useAuthStore"
import { renderWithRouter } from "@/tests/helpers/renderWithRouter"
import type { UserState } from "@/types/Auth"

const GROUP_ID = "other-week-group"

type MockUser = { id: string; role: "student" | "teacher"; group_id: string | null }

const STUDENT_USER: MockUser = { id: "student-1", role: "student", group_id: GROUP_ID }
const TEACHER_USER: MockUser = { id: "teacher-1", role: "teacher", group_id: null }

const auth = vi.hoisted(() => ({
  value: {
    user: null as MockUser | null,
    loading: false,
  },
}))

const mediaState = vi.hoisted(() => ({ mobile: false }))

vi.mock("@/api/client", () => ({
  default: {
    get: vi.fn(() => new Promise(() => {})),
    delete: vi.fn(() => new Promise(() => {})),
  },
}))
vi.mock("@/contexts/AuthContext", () => ({ useAuth: () => auth.value }))
vi.mock("@/contexts/AuthBootstrapContext", () => ({ useAuthBootstrapPending: () => false }))
vi.mock("@/hooks/useLessonNotes", () => ({ useLessonNotesMap: () => new Map() }))
vi.mock("@/components/layout/PageLayout", () => ({
  PageLayout: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}))
vi.mock("@/components/ui/SEO", () => ({ SEO: () => null }))
vi.mock("@/hooks/useMediaQuery", () => ({
  default: (query: string) => {
    if (query.includes("prefers-reduced-motion")) return true
    if (query.includes("max-width")) return mediaState.mobile
    return false
  },
}))
vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)

class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}

const makeLesson = (
  id: string,
  weekday: string,
  parity: Lesson["parity"],
  startTime: string,
  endTime: string,
  subject: string,
  creatorId?: string
): Lesson => ({
  id,
  group_id: GROUP_ID,
  weekday,
  parity,
  start_time: startTime,
  end_time: endTime,
  subject,
  teacher: "Teacher",
  room: "101",
  lesson_type: "lecture",
  ...(creatorId ? { creator_id: creatorId } : {}),
})

const WEEK_LESSONS: Lesson[] = [
  makeLesson("odd-morning", "monday", "odd", "09:00", "10:30", "Odd Morning"),
  makeLesson("odd-later", "monday", "odd", "11:00", "12:30", "Odd Later"),
  makeLesson("even-morning", "monday", "even", "09:00", "10:30", "Even Morning"),
  makeLesson("even-tuesday", "tuesday", "even", "10:00", "11:30", "Even Tuesday"),
  makeLesson("both-wed", "wednesday", "both", "13:00", "14:30", "Weekly Wednesday"),
]

const CALENDAR_LESSONS: Lesson[] = [
  makeLesson("cal-mon-odd", "monday", "odd", "09:00", "10:30", "Odd Monday"),
  makeLesson("cal-tue-even", "tuesday", "even", "10:00", "11:30", "Even Tuesday"),
  makeLesson("cal-wed-both", "wednesday", "both", "13:00", "14:30", "Weekly Wednesday"),
]

const RECURRING_MORNING_LESSONS: Lesson[] = [
  makeLesson("both-now", "monday", "both", "09:00", "10:30", "Weekly Morning"),
]

type User = ReturnType<typeof userEvent.setup>

interface RenderScheduleOptions {
  initialPath?: string
  timeZone?: string | null
  lessons?: Lesson[]
  user?: MockUser
}

function renderSchedule({
  initialPath = "/schedule",
  timeZone = "UTC",
  lessons = WEEK_LESSONS,
  user = STUDENT_USER,
}: RenderScheduleOptions = {}) {
  auth.value = { user, loading: false }
  useAuthStore.setState({ user: user as UserState, loading: false })
  setQueryCacheIdentity(user.id)

  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  })
  queryClient.setQueryData(scheduleGroupsQueryOptions(false, "en").queryKey, [
    { id: GROUP_ID, name: "ZI-301" },
  ])
  queryClient.setQueryData(pageScheduleQueryOptions(GROUP_ID, false, "en").queryKey, lessons)

  function ScheduleAtZone() {
    return (
      <CampusTimezoneProvider timeZone={timeZone}>
        <Schedule />
      </CampusTimezoneProvider>
    )
  }

  return renderWithRouter({
    ui: ScheduleAtZone,
    path: "/schedule",
    initialPath,
    queryClient,
    authProvider: false,
  })
}

const timetable = () => screen.getByRole("grid", { name: "Schedule" })

async function inSettings(user: User, steps: (panel: HTMLElement) => Promise<void>) {
  await user.click(screen.getByRole("button", { name: "Settings" }))
  const panel = await screen.findByRole("dialog", { name: "Schedule settings" })
  await steps(panel)
  await user.click(within(panel).getByRole("button", { name: "Close" }))
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument())
}

const clickSettingsButton = (user: User, name: string) =>
  inSettings(user, (panel) => user.click(within(panel).getByRole("button", { name })))

function expectShownLessons(shown: string[], hidden: string[]) {
  const grid = timetable()
  for (const subject of shown) {
    expect(within(grid).getByText(subject), subject).toBeInTheDocument()
  }
  for (const subject of hidden) {
    expect(within(grid).queryByText(subject), subject).not.toBeInTheDocument()
  }
}

function expectTodayAndCurrentOnMonday(currentSubject: string) {
  const grid = timetable()
  const mondayHeader = within(grid).getByRole("columnheader", { name: /Monday/ })
  expect(mondayHeader).toHaveAttribute("aria-current", "date")
  expect(within(mondayHeader).getByText("Today")).toBeInTheDocument()
  expect(grid.querySelector(".sched-today-col")).toBeInTheDocument()
  const currentButton = within(grid).getByRole("button", {
    name: (name) => name.includes(currentSubject),
  })
  expect(currentButton).toHaveAttribute("aria-current", "time")
}

function expectNoTodayOrCurrentMarks() {
  const grid = timetable()
  for (const header of within(grid).getAllByRole("columnheader")) {
    expect(header).not.toHaveAttribute("aria-current", "date")
  }
  expect(within(grid).queryByText("Today")).not.toBeInTheDocument()
  expect(grid.querySelector(".sched-today-col")).not.toBeInTheDocument()
  expect(grid.querySelector('[aria-current="time"]')).not.toBeInTheDocument()
  for (const button of within(grid).queryAllByRole("button")) {
    expect(button).not.toHaveAttribute("aria-current", "time")
  }
}

function expectHeaderCurrentLesson(subject: string) {
  const header = screen.getByRole("banner")
  expect(within(header).getByText("Now")).toBeInTheDocument()
  expect(within(header).getByText(subject)).toBeInTheDocument()
  expect(within(header).queryByText("No more lessons today")).not.toBeInTheDocument()
}

function expectHeaderNextLesson(subject: string, timeLeftShort: string) {
  const header = screen.getByRole("banner")
  expect(within(header).getByText("Next")).toBeInTheDocument()
  expect(within(header).getByText(subject)).toBeInTheDocument()
  expect(within(header).getByText(timeLeftShort)).toBeInTheDocument()
  expect(within(header).getByRole("timer")).toBeInTheDocument()
  expect(within(header).queryByText("Now")).not.toBeInTheDocument()
  expect(within(header).queryByText("No more lessons today")).not.toBeInTheDocument()
}

function expectHeaderDayComplete() {
  const header = screen.getByRole("banner")
  expect(within(header).getByText("Great day! All lessons complete")).toBeInTheDocument()
  expect(within(header).queryByText("Now")).not.toBeInTheDocument()
  expect(within(header).queryByText("Next")).not.toBeInTheDocument()
  expect(within(header).queryByRole("timer")).not.toBeInTheDocument()
  expect(within(header).queryByText("No more lessons today")).not.toBeInTheDocument()
}

function expectCalendarDots(grid: HTMLElement, activeDays: number[], inactiveDays: number[]) {
  for (const day of activeDays) {
    const button = grid.querySelector(`[data-calendar-day="${day}"]`)
    expect(button, `day ${day}`).toBeInTheDocument()
    expect(button, `day ${day}`).toHaveAttribute("data-has-lessons", "true")
  }
  for (const day of inactiveDays) {
    const button = grid.querySelector(`[data-calendar-day="${day}"]`)
    expect(button, `day ${day}`).toBeInTheDocument()
    expect(button, `day ${day}`).not.toHaveAttribute("data-has-lessons")
  }
}

function getSwipeRoot(): HTMLElement {
  const root = screen.getByRole("tablist").parentElement?.parentElement
  expect(root).toBeTruthy()
  return root!
}

function swipeHorizontal(root: HTMLElement, startX: number, endX: number) {
  fireEvent.pointerDown(root, { clientX: startX, clientY: 10, pointerId: 1 })
  fireEvent.pointerUp(root, { clientX: endX, clientY: 10, pointerId: 1 })
}

const originalResizeObserver: unknown = Reflect.get(globalThis, "ResizeObserver")

describe("Schedule — viewing another week", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.setSystemTime(new Date("2026-06-15T09:30:00.000Z"))
    mediaState.mobile = false
    localStorage.clear()
    acceptBrowserSessionGeneration()
    useScheduleUIStore.getState().resetPreferences()
    setQueryCacheIdentity(null)
    auth.value = { user: null, loading: false }
    useAuthStore.setState({ user: null, loading: false })
    Object.defineProperty(globalThis, "ResizeObserver", {
      value: ResizeObserverStub,
      writable: true,
      configurable: true,
    })
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
    vi.useRealTimers()
    setQueryCacheIdentity(null)
    auth.value = { user: null, loading: true }
    useAuthStore.setState({ user: null, loading: true })
    useScheduleUIStore.getState().resetPreferences()
    localStorage.clear()
    if (originalResizeObserver === undefined) {
      Reflect.deleteProperty(globalThis, "ResizeObserver")
    } else {
      Object.defineProperty(globalThis, "ResizeObserver", {
        value: originalResizeObserver,
        writable: true,
        configurable: true,
      })
    }
  })

  describe("Desktop table", () => {
    it("switches parity and removes today/current marks on next and previous weeks", async () => {
      const user = userEvent.setup()
      const openSpy = vi.spyOn(window, "open").mockReturnValue(null)
      await renderSchedule()

      expectTodayAndCurrentOnMonday("Odd Morning")
      expectHeaderCurrentLesson("Odd Morning")
      expectShownLessons(["Odd Morning", "Odd Later", "Weekly Wednesday"], ["Even Morning"])

      await clickSettingsButton(user, "Next week")

      expect(useScheduleUIStore.getState().weekOffset).toBe(1)
      expectShownLessons(
        ["Even Morning", "Even Tuesday", "Weekly Wednesday"],
        ["Odd Morning", "Odd Later"]
      )
      expectNoTodayOrCurrentMarks()
      expectHeaderCurrentLesson("Odd Morning")

      await inSettings(user, async (panel) => {
        await user.click(within(panel).getByRole("button", { name: "Export" }))
        const gcalItem = within(panel).getByRole("menuitem", { name: /Google Calendar/i })
        expect(gcalItem).toBeEnabled()
        await user.click(gcalItem)
      })

      expect(openSpy).toHaveBeenCalledTimes(1)
      const exportUrl = new URL(String(openSpy.mock.calls[0]?.[0]))
      expect(exportUrl.searchParams.get("dates")).toBe("20260622T090000/20260622T103000")
      expect(exportUrl.searchParams.get("text")).toContain("Even Morning")

      await inSettings(user, async (panel) => {
        const prevButton = within(panel).getByRole("button", { name: "Previous week" })
        await user.click(prevButton)
        await user.click(prevButton)
      })

      expect(useScheduleUIStore.getState().weekOffset).toBe(-1)
      expectShownLessons(
        ["Even Morning", "Even Tuesday", "Weekly Wednesday"],
        ["Odd Morning", "Odd Later"]
      )
      expectNoTodayOrCurrentMarks()
      expectHeaderCurrentLesson("Odd Morning")
    })

    it("keeps next week's morning lessons visible on ?w=1 with past lessons hidden", async () => {
      vi.setSystemTime(new Date("2026-06-15T14:00:00.000Z"))
      useScheduleUIStore.setState({ showPastLessons: false })
      await renderSchedule({ initialPath: "/schedule?w=1" })

      await waitFor(() => expect(useScheduleUIStore.getState().weekOffset).toBe(1))
      expectShownLessons(["Even Morning", "Even Tuesday", "Weekly Wednesday"], ["Odd Morning"])
      expectNoTodayOrCurrentMarks()
      expectHeaderDayComplete()
    })

    it("keeps odd parity across ISO week 53 into week 1, then switches to even in week 2", async () => {
      const user = userEvent.setup()
      vi.setSystemTime(new Date("2026-12-28T09:30:00.000Z"))
      await renderSchedule()

      expectShownLessons(["Odd Morning", "Odd Later", "Weekly Wednesday"], ["Even Morning"])
      expectTodayAndCurrentOnMonday("Odd Morning")

      await clickSettingsButton(user, "Next week")

      expect(useScheduleUIStore.getState().weekOffset).toBe(1)
      expectShownLessons(["Odd Morning", "Odd Later", "Weekly Wednesday"], ["Even Morning"])
      expectNoTodayOrCurrentMarks()
      expect(
        within(timetable()).getByRole("button", {
          name: (name) => name.includes("Odd Morning"),
        })
      ).not.toHaveAttribute("aria-current", "time")
      expectHeaderCurrentLesson("Odd Morning")

      await clickSettingsButton(user, "Next week")

      expect(useScheduleUIStore.getState().weekOffset).toBe(2)
      expectShownLessons(
        ["Even Morning", "Even Tuesday", "Weekly Wednesday"],
        ["Odd Morning", "Odd Later"]
      )
      expectNoTodayOrCurrentMarks()
      expectHeaderCurrentLesson("Odd Morning")
    })

    it("keeps teacher add and delete controls on next week without today marks", async () => {
      const user = userEvent.setup()
      const teacherLessons = WEEK_LESSONS.map((item) =>
        item.id === "even-morning" ? { ...item, creator_id: TEACHER_USER.id } : item
      )
      await renderSchedule({ user: TEACHER_USER, lessons: teacherLessons })

      await clickSettingsButton(user, "Next week")

      expect(useScheduleUIStore.getState().weekOffset).toBe(1)
      expectShownLessons(
        ["Even Morning", "Even Tuesday", "Weekly Wednesday"],
        ["Odd Morning", "Odd Later"]
      )
      expect(
        within(timetable()).getByRole("button", { name: "Add lesson for Monday" })
      ).toBeInTheDocument()
      expect(document.getElementById("delete-lesson-even-morning")).toBeInTheDocument()
      expectNoTodayOrCurrentMarks()
      expectHeaderCurrentLesson("Odd Morning")
    })

    it.each([1, -1])(
      "shows the next real-today lesson and countdown in the header on ?w=%i",
      async (offset) => {
        vi.setSystemTime(new Date("2026-06-15T10:45:00.000Z"))
        await renderSchedule({ initialPath: `/schedule?w=${offset}` })

        await waitFor(() => expect(useScheduleUIStore.getState().weekOffset).toBe(offset))
        expectShownLessons(
          ["Even Morning", "Even Tuesday", "Weekly Wednesday"],
          ["Odd Morning", "Odd Later"]
        )
        expectNoTodayOrCurrentMarks()
        expectHeaderNextLesson("Odd Later", "15min")
      }
    )

    it("does not mark a recurring current lesson card on next week desktop table", async () => {
      await renderSchedule({ initialPath: "/schedule?w=1", lessons: RECURRING_MORNING_LESSONS })

      await waitFor(() => expect(useScheduleUIStore.getState().weekOffset).toBe(1))
      expectShownLessons(["Weekly Morning"], [])
      expectNoTodayOrCurrentMarks()
      expect(
        within(timetable()).getByRole("button", {
          name: (name) => name.includes("Weekly Morning"),
        })
      ).not.toHaveAttribute("aria-current", "time")
      expectHeaderCurrentLesson("Weekly Morning")
    })
  })

  describe("Mobile view", () => {
    it("clears today marks when swiping to next week and restores them back", async () => {
      const user = userEvent.setup()
      mediaState.mobile = true
      await renderSchedule()

      const monTab = screen.getByRole("tab", { name: /^Mon/ })
      expect(monTab).toHaveAttribute("aria-selected", "true")
      const mondayPanel = document.getElementById("day-panel-monday")!
      expect(mondayPanel).toHaveClass("sched-today-col")
      expect(within(mondayPanel).getByRole("heading", { name: "Monday" })).toHaveClass("text-brand")
      expect(document.getElementById("lesson-card-odd-morning")).toHaveAttribute(
        "aria-current",
        "time"
      )

      swipeHorizontal(getSwipeRoot(), 220, 100)

      await waitFor(() => expect(useScheduleUIStore.getState().weekOffset).toBe(1))
      const nextWeekPanel = document.getElementById("day-panel-monday")!
      expect(within(nextWeekPanel).getByText("Even Morning")).toBeInTheDocument()
      expect(within(nextWeekPanel).queryByText("Odd Morning")).not.toBeInTheDocument()
      expect(nextWeekPanel).not.toHaveClass("sched-today-col")
      expect(within(nextWeekPanel).getByRole("heading", { name: "Monday" })).not.toHaveClass(
        "text-brand"
      )
      expect(document.getElementById("lesson-card-even-morning")).not.toHaveAttribute(
        "aria-current",
        "time"
      )

      await user.click(screen.getByRole("tab", { name: /^Tue/ }))
      expect(screen.getByRole("tab", { name: /^Mon/ })).not.toHaveClass("ring-1")

      swipeHorizontal(getSwipeRoot(), 100, 220)

      await waitFor(() => expect(useScheduleUIStore.getState().weekOffset).toBe(0))
      expect(screen.getByRole("tab", { name: /^Mon/ })).toHaveClass("ring-1")

      await user.click(screen.getByRole("tab", { name: /^Mon/ }))
      const currentPanel = document.getElementById("day-panel-monday")!
      expect(within(currentPanel).getByText("Odd Morning")).toBeInTheDocument()
      expect(currentPanel).toHaveClass("sched-today-col")
      expect(within(currentPanel).getByRole("heading", { name: "Monday" })).toHaveClass(
        "text-brand"
      )
      expect(document.getElementById("lesson-card-odd-morning")).toHaveAttribute(
        "aria-current",
        "time"
      )
    })

    it("does not announce day completion on next week after today's lessons are over", async () => {
      mediaState.mobile = true
      vi.setSystemTime(new Date("2026-06-15T15:00:00.000Z"))
      await renderSchedule({ initialPath: "/schedule?w=1" })

      await waitFor(() => expect(useScheduleUIStore.getState().weekOffset).toBe(1))
      const mondayPanel = document.getElementById("day-panel-monday")!
      expect(within(mondayPanel).getByText("Even Morning")).toBeInTheDocument()
      expect(
        within(mondayPanel).queryByText("Great day! All lessons complete")
      ).not.toBeInTheDocument()
      expectHeaderDayComplete()
    })

    it("does not mark a recurring current lesson card on next week mobile view", async () => {
      mediaState.mobile = true
      await renderSchedule({ initialPath: "/schedule?w=1", lessons: RECURRING_MORNING_LESSONS })

      await waitFor(() => expect(useScheduleUIStore.getState().weekOffset).toBe(1))
      const mondayPanel = document.getElementById("day-panel-monday")!
      expect(within(mondayPanel).getByText("Weekly Morning")).toBeInTheDocument()
      expect(mondayPanel).not.toHaveClass("sched-today-col")
      const card = document.getElementById("lesson-card-both-now")
      expect(card).toBeInTheDocument()
      expect(card).not.toHaveAttribute("aria-current", "time")
      expectHeaderCurrentLesson("Weekly Morning")
    })

    it("selects today's Wednesday tab when returning to this week after leaving on another week", async () => {
      mediaState.mobile = true
      // Wednesday 2026-06-17 at 09:30 UTC is ISO week 25 (odd).
      vi.setSystemTime(new Date("2026-06-17T09:30:00.000Z"))
      useScheduleUIStore.getState().setWeekOffset(1)
      await renderSchedule({ initialPath: "/schedule" })

      await waitFor(() => expect(useScheduleUIStore.getState().weekOffset).toBe(0))
      expect(screen.getByRole("tab", { name: /^Wed/ })).toHaveAttribute("aria-selected", "true")
      expect(screen.getByRole("tab", { name: /^Mon/ })).toHaveAttribute("aria-selected", "false")
    })

    it("keeps an explicit Monday tab click on another week when returning to this week on Wednesday", async () => {
      const user = userEvent.setup()
      mediaState.mobile = true
      // Wednesday 2026-06-17 at 09:30 UTC is ISO week 25 (odd).
      vi.setSystemTime(new Date("2026-06-17T09:30:00.000Z"))
      useScheduleUIStore.getState().setWeekOffset(1)
      await renderSchedule({ initialPath: "/schedule?w=1" })

      await waitFor(() => expect(useScheduleUIStore.getState().weekOffset).toBe(1))
      await user.click(screen.getByRole("tab", { name: /^Mon/ }))

      swipeHorizontal(getSwipeRoot(), 100, 220)

      await waitFor(() => expect(useScheduleUIStore.getState().weekOffset).toBe(0))
      expect(screen.getByRole("tab", { name: /^Mon/ })).toHaveAttribute("aria-selected", "true")
      expect(screen.getByRole("tab", { name: /^Wed/ })).toHaveAttribute("aria-selected", "false")
    })
  })

  describe("Mini-calendar", () => {
    it("shows per-date parity dots unaffected by weekOffset and keeps today marked", async () => {
      const user = userEvent.setup()
      vi.setSystemTime(new Date("2026-06-15T12:00:00.000Z"))
      await renderSchedule({ lessons: CALENDAR_LESSONS, timeZone: "UTC" })

      const activeDays = [1, 15, 29, 9, 23, 3, 10, 17, 24]
      const inactiveDays = [8, 22, 2, 16, 30]
      const juneGrid = screen.getByRole("grid", { name: "June 2026" })
      expectCalendarDots(juneGrid, activeDays, inactiveDays)
      expect(within(juneGrid).getByRole("button", { name: "June 15, 2026" })).toHaveAttribute(
        "aria-current",
        "date"
      )

      await clickSettingsButton(user, "Next week")

      expect(useScheduleUIStore.getState().weekOffset).toBe(1)
      const juneGridAfter = screen.getByRole("grid", { name: "June 2026" })
      expectCalendarDots(juneGridAfter, activeDays, inactiveDays)
      expect(within(juneGridAfter).getByRole("button", { name: "June 15, 2026" })).toHaveAttribute(
        "aria-current",
        "date"
      )
    })

    it("marks every weekday with a lesson when the campus timezone is unknown", async () => {
      vi.setSystemTime(new Date("2026-06-15T12:00:00.000Z"))
      vi.spyOn(globalThis, "fetch").mockImplementation(() => new Promise<Response>(() => {}))
      await renderSchedule({ lessons: CALENDAR_LESSONS, timeZone: null })

      const juneGrid = screen.getByRole("grid", { name: "June 2026" })
      expectCalendarDots(juneGrid, [1, 2, 3, 8, 9, 10, 15, 16, 17, 22, 23, 24, 29, 30], [])
    })
  })
})
