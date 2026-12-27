import type { ReactNode } from "react"
import { cleanup, render, screen, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { I18nextProvider } from "react-i18next"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import Schedule from "@/pages/Schedule"
import { CampusTimezoneProvider } from "@/contexts/CampusTimezoneContext"
import type { Lesson } from "@/components/schedule/scheduleUtils"
import type { useScheduleData } from "@/hooks/useScheduleData"
import enCommon from "@/i18n/locales/en/common.json"
import enSchedule from "@/i18n/locales/en/schedule.json"
import { acceptBrowserSessionGeneration } from "@/stores/sessionEpoch"
import { useScheduleUIStore } from "@/stores/scheduleUIStore"
import { createSyncI18n } from "@/tests/helpers/lazyI18n"
import { calendarDateParity } from "@/utils/scheduleUtils"

type ScheduleData = ReturnType<typeof useScheduleData>

type ScrollCall = {
  element: HTMLElement
  options: ScrollIntoViewOptions | undefined
}

const WEEKDAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"] as const
const WEEKDAY_SHORT = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const

const BASE_LESSONS: Lesson[] = [
  {
    id: "lesson-mon",
    weekday: "Monday",
    parity: "both",
    start_time: "09:00",
    end_time: "10:30",
    subject: "Linear Algebra",
    teacher: "Ada Lovelace",
    room: "101",
    lesson_type: "lecture",
    group_id: "group-1",
    creator_id: null,
  },
  {
    id: "lesson-wed",
    weekday: "Wednesday",
    parity: "both",
    start_time: "11:00",
    end_time: "12:30",
    subject: "Databases",
    teacher: "Edgar Codd",
    room: "202",
    lesson_type: "lecture",
    group_id: "group-1",
    creator_id: null,
  },
  {
    id: "lesson-fri",
    weekday: "Friday",
    parity: "both",
    start_time: "13:00",
    end_time: "14:30",
    subject: "Algorithms",
    teacher: "Donald Knuth",
    room: "303",
    lesson_type: "lecture",
    group_id: "group-1",
    creator_id: null,
  },
]

const { authState, scheduleState, mediaState } = vi.hoisted(() => {
  const weekdays = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"]
  const weekdayShort = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat"]

  return {
    authState: {
      user: { id: "fixture-account", role: "student" } as { id: string; role: string } | null,
      loading: false,
      bootstrapPending: false,
    },
    scheduleState: {
      isLoading: false,
      isIdentityUnconfirmed: false,
      isPrivateIdentityUnavailable: false,
      error: null,
      groups: [{ id: "group-1", name: "CS-101" }],
      selectedGroup: "group-1",
      setSelectedGroup: vi.fn(),
      isOwnGroupSelected: true,
      isOwnScheduleSettled: true,
      isScheduleSettled: true,
      schedule: [],
      rawSchedule: [],
      weekdayConfigs: weekdays.map((day, idx) => ({
        id: weekdayShort[idx]!.toLowerCase(),
        backend: [day],
        long: day,
        short: weekdayShort[idx]!,
      })),
      weekdayBackend: weekdays,
      weekdayLabels: weekdays,
      weekdayShort,
      lessonTypeConfigs: [
        { id: "lecture", backend: ["lecture"], label: "Lecture", color: "#3366ff" },
      ],
      lessonTypeOptions: [{ value: "lecture", label: "Lecture" }],
      lessonTypeLabels: new Map([["lecture", "Lecture"]]),
      defaultLessonType: "lecture",
      toBackendLessonType: (value) => value ?? "lecture",
      hasToday: true,
      todayIdx: 0,
      conflictedIds: new Set<string>(),
      user: { role: "student" } as ScheduleData["user"],
      refresh: vi.fn(),
      getDayLabel: (value) => value,
      getLessonTypeColor: () => "#3366ff",
      applyScheduleUpdate: vi.fn(),
      currentLesson: null,
      nextLesson: null,
      nowTick: new Date("2026-06-15T12:00:00Z"),
      lessonDaysForMonth: () => new Set<number>([15, 17, 19, 24]),
      todayLessons: [],
      timeLeftText: "",
      timeLeftShort: "",
      currentProgress: 0,
      currentParity: "odd",
      setCurrentParity: vi.fn(),
    } as ScheduleData,
    mediaState: {
      mobile: false,
      reduced: false,
      online: true,
    },
  }
})

vi.mock("@/contexts/AuthContext", () => ({
  useAuth: () => authState,
}))

vi.mock("@/contexts/AuthBootstrapContext", () => ({
  useAuthBootstrapPending: () => authState.bootstrapPending,
}))

vi.mock("@/hooks/useScheduleData", () => ({
  useScheduleData: () => scheduleState,
}))

vi.mock("@/hooks/useMediaQuery", () => ({
  default: (query: string) => {
    if (query.includes("prefers-reduced-motion")) return mediaState.reduced
    return mediaState.mobile
  },
}))

vi.mock("@/hooks/useOnlineStatus", () => ({
  useOnlineStatus: () => mediaState.online,
}))

vi.mock("@/hooks/useLessonNotes", () => ({
  useLessonNotesMap: () => new Map<string, boolean>(),
}))

vi.mock("@/hooks/useScheduleURLSync", () => ({
  useScheduleURLSync: vi.fn(),
}))

vi.mock("@/hooks/useScheduleKeyboardNav", () => ({
  useScheduleKeyboardNav: vi.fn(),
}))

vi.mock("@/api/client", () => ({
  __esModule: true,
  default: {
    delete: vi.fn(),
    get: vi.fn(),
    post: vi.fn(),
    patch: vi.fn(),
    put: vi.fn(),
    interceptors: { response: { use: vi.fn() }, request: { use: vi.fn() } },
  },
}))

vi.mock("@/components/layout/PageLayout", () => ({
  PageLayout: ({ children }: { children: ReactNode }) => (
    <div data-testid="page-layout">{children}</div>
  ),
}))

vi.mock("@/components/ui/SEO", () => ({
  SEO: () => null,
}))

vi.mock("@/components/error/FeatureErrorBoundary", () => ({
  FeatureErrorBoundary: ({ children }: { children: ReactNode }) => <>{children}</>,
}))

vi.mock("@/components/schedule/ScheduleHeader", () => ({
  ScheduleHeader: () => <header data-testid="schedule-header" />,
}))

vi.mock("@/components/schedule/ScheduleDialogs", () => ({
  ScheduleDialogs: () => null,
}))

vi.mock("@/components/schedule/ScheduleSettingsPanel", () => ({
  ScheduleSettingsPanel: () => null,
}))

vi.mock("@/components/schedule/ScheduleShortcutsOverlay", () => ({
  ScheduleShortcutsOverlay: () => null,
}))

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)

class MockResizeObserver implements ResizeObserver {
  private readonly callback: ResizeObserverCallback

  constructor(callback: ResizeObserverCallback) {
    this.callback = callback
  }

  observe(): void {
    this.callback([], this)
  }

  unobserve(): void {}

  disconnect(): void {}
}

function createScheduleTestI18n() {
  return createSyncI18n(
    {
      en: {
        schedule: enSchedule,
        common: enCommon,
      },
    },
    {
      language: "en",
      ns: ["schedule", "common"],
      defaultNS: "common",
    }
  )
}

function renderSchedule(timeZone = "UTC") {
  const i18n = createScheduleTestI18n()
  return render(
    <I18nextProvider i18n={i18n}>
      <CampusTimezoneProvider timeZone={timeZone}>
        <Schedule />
      </CampusTimezoneProvider>
    </I18nextProvider>
  )
}

function getGridcellForDay(grid: HTMLElement, label: string): HTMLElement {
  const button = within(grid).getByRole("button", { name: label })
  const cell = button.closest('[role="gridcell"]')
  if (!(cell instanceof HTMLElement)) {
    throw new Error(`Missing gridcell for day button "${label}"`)
  }
  return cell
}

function getTimetableColumnHeader(tableGrid: HTMLElement, id: string): HTMLElement {
  const header = within(tableGrid)
    .getAllByRole("columnheader")
    .find((element) => element.id === id)
  if (!header) {
    throw new Error(`Missing timetable columnheader with id "${id}"`)
  }
  return header
}

describe("Schedule mini-calendar selection integration", () => {
  let scrollCalls: ScrollCall[]
  let scrollIntoViewMock: ReturnType<typeof vi.fn>
  let originalScrollIntoView: PropertyDescriptor | undefined

  beforeEach(() => {
    localStorage.clear()
    vi.clearAllMocks()
    vi.stubGlobal("ResizeObserver", MockResizeObserver)

    scrollCalls = []
    originalScrollIntoView = Object.getOwnPropertyDescriptor(
      HTMLElement.prototype,
      "scrollIntoView"
    )
    scrollIntoViewMock = vi.fn(function (
      this: HTMLElement,
      options?: boolean | ScrollIntoViewOptions
    ) {
      scrollCalls.push({
        element: this,
        options: typeof options === "object" ? options : undefined,
      })
    })
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
      configurable: true,
      writable: true,
      value: scrollIntoViewMock,
    })

    acceptBrowserSessionGeneration()
    useScheduleUIStore.getState().resetPreferences()

    authState.user = { id: "fixture-account", role: "student" }
    authState.loading = false
    authState.bootstrapPending = false

    scheduleState.isLoading = false
    scheduleState.isIdentityUnconfirmed = false
    scheduleState.isPrivateIdentityUnavailable = false
    scheduleState.error = null
    scheduleState.schedule = BASE_LESSONS
    scheduleState.rawSchedule = BASE_LESSONS
    scheduleState.weekdayBackend = [...WEEKDAYS]
    scheduleState.weekdayLabels = [...WEEKDAYS]
    scheduleState.weekdayShort = [...WEEKDAY_SHORT]
    scheduleState.hasToday = true
    scheduleState.todayIdx = 0
    scheduleState.nowTick = new Date("2026-06-15T12:00:00Z")
    scheduleState.currentParity = "odd"
    scheduleState.currentLesson = null
    scheduleState.nextLesson = null
    scheduleState.todayLessons = []

    mediaState.mobile = false
    mediaState.reduced = false
    mediaState.online = true
  })

  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
    if (originalScrollIntoView) {
      Object.defineProperty(HTMLElement.prototype, "scrollIntoView", originalScrollIntoView)
    } else {
      Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView")
    }
  })

  it("selects a day in the next week, updates weekOffset and parity, marks both grids, and scrolls smoothly", async () => {
    const user = userEvent.setup()
    renderSchedule("UTC")

    const calendarGrid = screen.getByRole("grid", { name: "June 2026" })
    const tableGrid = screen.getByRole("grid", { name: "Schedule" })
    const june24Button = within(calendarGrid).getByRole("button", { name: "June 24, 2026" })

    await user.click(june24Button)

    expect(useScheduleUIStore.getState().weekOffset).toBe(1)
    expect(scheduleState.setCurrentParity).toHaveBeenCalledWith(calendarDateParity(2026, 5, 24))
    expect(calendarDateParity(2026, 5, 24)).toBe("even")
    expect(getGridcellForDay(calendarGrid, "June 24, 2026")).toHaveAttribute(
      "aria-selected",
      "true"
    )

    const wednesdayHeader = getTimetableColumnHeader(tableGrid, "sched-day-col-2")
    expect(wednesdayHeader).toHaveAttribute("aria-selected", "true")
    expect(scrollIntoViewMock).toHaveBeenCalledTimes(1)
    expect(scrollCalls[0]?.element).toBe(wednesdayHeader)
    expect(scrollCalls[0]?.options).toEqual({
      behavior: "smooth",
      block: "nearest",
      inline: "nearest",
    })
  })

  it("supports keyboard Enter and Space activation from the mini-calendar", async () => {
    const user = userEvent.setup()
    renderSchedule("UTC")

    const calendarGrid = screen.getByRole("grid", { name: "June 2026" })
    const tableGrid = screen.getByRole("grid", { name: "Schedule" })

    screen.getByRole("button", { name: "Previous" }).focus()
    await user.tab()
    await user.tab()
    expect(within(calendarGrid).getByRole("button", { name: "June 15, 2026" })).toHaveFocus()

    await user.keyboard("{ArrowRight}")
    expect(within(calendarGrid).getByRole("button", { name: "June 16, 2026" })).toHaveFocus()
    await user.keyboard("{Enter}")

    expect(useScheduleUIStore.getState().weekOffset).toBe(0)
    expect(scheduleState.setCurrentParity).toHaveBeenLastCalledWith(calendarDateParity(2026, 5, 16))
    expect(getGridcellForDay(calendarGrid, "June 16, 2026")).toHaveAttribute(
      "aria-selected",
      "true"
    )
    const tuesdayHeader = getTimetableColumnHeader(tableGrid, "sched-day-col-1")
    expect(tuesdayHeader).toHaveAttribute("aria-selected", "true")
    expect(scrollCalls.at(-1)).toEqual({
      element: tuesdayHeader,
      options: { behavior: "smooth", block: "nearest", inline: "nearest" },
    })

    await user.keyboard("{ArrowDown}{ArrowRight}{ArrowRight}")
    expect(within(calendarGrid).getByRole("button", { name: "June 25, 2026" })).toHaveFocus()
    await user.keyboard(" ")

    expect(useScheduleUIStore.getState().weekOffset).toBe(1)
    expect(scheduleState.setCurrentParity).toHaveBeenLastCalledWith(calendarDateParity(2026, 5, 25))
    expect(getGridcellForDay(calendarGrid, "June 25, 2026")).toHaveAttribute(
      "aria-selected",
      "true"
    )
    expect(getGridcellForDay(calendarGrid, "June 16, 2026")).not.toHaveAttribute("aria-selected")
    const thursdayHeader = getTimetableColumnHeader(tableGrid, "sched-day-col-3")
    expect(thursdayHeader).toHaveAttribute("aria-selected", "true")
    expect(tuesdayHeader).not.toHaveAttribute("aria-selected")
    expect(scrollIntoViewMock).toHaveBeenCalledTimes(2)
    expect(scrollCalls.at(-1)).toEqual({
      element: thursdayHeader,
      options: { behavior: "smooth", block: "nearest", inline: "nearest" },
    })
  })

  it("unhides a hidden weekday when selected from the mini-calendar and scrolls it into view", async () => {
    const user = userEvent.setup()
    useScheduleUIStore.setState({ hiddenWeekdays: [2] })
    renderSchedule("UTC")

    const calendarGrid = screen.getByRole("grid", { name: "June 2026" })
    const tableGrid = screen.getByRole("grid", { name: "Schedule" })
    expect(document.getElementById("sched-day-col-2")).not.toBeInTheDocument()

    await user.click(within(calendarGrid).getByRole("button", { name: "June 24, 2026" }))

    expect(useScheduleUIStore.getState().hiddenWeekdays).not.toContain(2)
    expect(useScheduleUIStore.getState().weekOffset).toBe(1)
    expect(scheduleState.setCurrentParity).toHaveBeenCalledWith(calendarDateParity(2026, 5, 24))
    expect(getGridcellForDay(calendarGrid, "June 24, 2026")).toHaveAttribute(
      "aria-selected",
      "true"
    )

    const wednesdayHeader = getTimetableColumnHeader(tableGrid, "sched-day-col-2")
    expect(wednesdayHeader).toHaveAttribute("aria-selected", "true")
    expect(scrollIntoViewMock).toHaveBeenCalledTimes(1)
    expect(scrollCalls[0]).toEqual({
      element: wednesdayHeader,
      options: { behavior: "smooth", block: "nearest", inline: "nearest" },
    })
  })

  it("handles selecting a Sunday outside the Mon-Sat timetable without scrolling or selecting a column", async () => {
    const user = userEvent.setup()
    useScheduleUIStore.setState({ weekOffset: 2 })
    renderSchedule("UTC")

    const calendarGrid = screen.getByRole("grid", { name: "June 2026" })
    const tableGrid = screen.getByRole("grid", { name: "Schedule" })

    await user.click(within(calendarGrid).getByRole("button", { name: "June 21, 2026" }))

    expect(useScheduleUIStore.getState().weekOffset).toBe(0)
    expect(scheduleState.setCurrentParity).toHaveBeenCalledWith(calendarDateParity(2026, 5, 21))
    expect(getGridcellForDay(calendarGrid, "June 21, 2026")).toHaveAttribute(
      "aria-selected",
      "true"
    )
    for (const header of within(tableGrid).getAllByRole("columnheader")) {
      expect(header).not.toHaveAttribute("aria-selected")
    }
    expect(scrollIntoViewMock).not.toHaveBeenCalled()
  })

  it("uses instant scroll under prefers-reduced-motion and scrolls again on repeated click", async () => {
    const user = userEvent.setup()
    mediaState.reduced = true
    renderSchedule("UTC")

    const calendarGrid = screen.getByRole("grid", { name: "June 2026" })
    const tableGrid = screen.getByRole("grid", { name: "Schedule" })
    const june17Button = within(calendarGrid).getByRole("button", { name: "June 17, 2026" })

    await user.click(june17Button)
    await user.click(june17Button)

    const wednesdayHeader = getTimetableColumnHeader(tableGrid, "sched-day-col-2")
    expect(wednesdayHeader).toHaveAttribute("aria-selected", "true")
    expect(scrollIntoViewMock).toHaveBeenCalledTimes(2)
    expect(scrollCalls).toEqual([
      {
        element: wednesdayHeader,
        options: { behavior: "instant", block: "nearest", inline: "nearest" },
      },
      {
        element: wednesdayHeader,
        options: { behavior: "instant", block: "nearest", inline: "nearest" },
      },
    ])
  })

  it("computes negative weekOffset accurately for the previous week", async () => {
    const user = userEvent.setup()
    renderSchedule("UTC")

    const calendarGrid = screen.getByRole("grid", { name: "June 2026" })
    const tableGrid = screen.getByRole("grid", { name: "Schedule" })

    await user.click(within(calendarGrid).getByRole("button", { name: "June 8, 2026" }))

    expect(useScheduleUIStore.getState().weekOffset).toBe(-1)
    expect(scheduleState.setCurrentParity).toHaveBeenCalledWith(calendarDateParity(2026, 5, 8))
    expect(getGridcellForDay(calendarGrid, "June 8, 2026")).toHaveAttribute("aria-selected", "true")
    const mondayHeader = getTimetableColumnHeader(tableGrid, "sched-day-col-0")
    expect(mondayHeader).toHaveAttribute("aria-selected", "true")
    expect(scrollCalls).toEqual([
      {
        element: mondayHeader,
        options: { behavior: "smooth", block: "nearest", inline: "nearest" },
      },
    ])
  })

  it("computes negative weekOffset accurately across a year boundary", async () => {
    const user = userEvent.setup()
    scheduleState.nowTick = new Date("2026-01-01T12:00:00Z")
    scheduleState.todayIdx = 3
    renderSchedule("UTC")

    await user.click(screen.getByRole("button", { name: "Previous" }))
    const decGrid = screen.getByRole("grid", { name: "December 2025" })
    const tableGrid = screen.getByRole("grid", { name: "Schedule" })

    await user.click(within(decGrid).getByRole("button", { name: "December 22, 2025" }))

    expect(useScheduleUIStore.getState().weekOffset).toBe(-1)
    expect(scheduleState.setCurrentParity).toHaveBeenCalledWith(calendarDateParity(2025, 11, 22))
    expect(getGridcellForDay(decGrid, "December 22, 2025")).toHaveAttribute("aria-selected", "true")
    const mondayHeader = getTimetableColumnHeader(tableGrid, "sched-day-col-0")
    expect(mondayHeader).toHaveAttribute("aria-selected", "true")
    expect(scrollCalls).toEqual([
      {
        element: mondayHeader,
        options: { behavior: "smooth", block: "nearest", inline: "nearest" },
      },
    ])
  })

  it.each([
    {
      label: "spring-forward DST",
      nowTick: new Date("2026-03-09T12:00:00Z"),
      expectedMonth: "March 2026",
      navigatePrev: false,
      targetLabel: "March 2, 2026",
      year: 2026,
      monthIdx: 2,
      day: 2,
    },
    {
      label: "fall-back DST",
      nowTick: new Date("2026-11-02T12:00:00Z"),
      expectedMonth: "October 2026",
      navigatePrev: true,
      targetLabel: "October 26, 2026",
      year: 2026,
      monthIdx: 9,
      day: 26,
    },
  ])(
    "computes negative weekOffset accurately across a $label boundary",
    async ({ nowTick, expectedMonth, navigatePrev, targetLabel, year, monthIdx, day }) => {
      const user = userEvent.setup()
      scheduleState.nowTick = nowTick
      scheduleState.todayIdx = 0
      renderSchedule("America/New_York")

      if (navigatePrev) {
        await user.click(screen.getByRole("button", { name: "Previous" }))
      }
      const calendarGrid = screen.getByRole("grid", { name: expectedMonth })
      const tableGrid = screen.getByRole("grid", { name: "Schedule" })

      await user.click(within(calendarGrid).getByRole("button", { name: targetLabel }))

      expect(useScheduleUIStore.getState().weekOffset).toBe(-1)
      expect(scheduleState.setCurrentParity).toHaveBeenCalledWith(
        calendarDateParity(year, monthIdx, day)
      )
      expect(getGridcellForDay(calendarGrid, targetLabel)).toHaveAttribute("aria-selected", "true")
      const mondayHeader = getTimetableColumnHeader(tableGrid, "sched-day-col-0")
      expect(mondayHeader).toHaveAttribute("aria-selected", "true")
      expect(scrollCalls).toEqual([
        {
          element: mondayHeader,
          options: { behavior: "smooth", block: "nearest", inline: "nearest" },
        },
      ])
    }
  )
})
