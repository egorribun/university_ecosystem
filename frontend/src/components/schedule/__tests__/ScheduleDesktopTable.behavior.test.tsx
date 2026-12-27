import type { ComponentProps } from "react"
import { act, fireEvent, render, screen, within } from "@testing-library/react"
import { I18nextProvider } from "react-i18next"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createLazyI18n } from "@/tests/helpers/lazyI18n"
import { ScheduleDesktopTable } from "@/components/schedule/ScheduleDesktopTable"
import type { Lesson } from "@/components/schedule/scheduleUtils"
import { SchedulePageProvider, useSchedulePage } from "@/contexts/SchedulePageContext"
import enSchedule from "@/i18n/locales/en/schedule.json"
import { useScheduleUIStore } from "@/stores/scheduleUIStore"
import { renderWithRouter } from "@/tests/helpers/renderWithRouter"
import { testUser } from "@/tests/mocks/handlers"

const WEEKDAYS = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday"] as const
const WEEKDAY_LABELS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const

const LESSON_MON_1: Lesson = {
  id: "l1",
  weekday: "monday",
  parity: "both",
  start_time: "09:00",
  end_time: "10:30",
  subject: "Linear Algebra",
  teacher: "Ada Lovelace",
  room: "101",
  lesson_type: "lecture",
  group_id: "g1",
}

const LESSON_MON_2: Lesson = {
  id: "l2",
  weekday: "monday",
  parity: "both",
  start_time: "10:40",
  end_time: "12:10",
  subject: "Programming",
  teacher: "Alan Turing",
  room: "202",
  lesson_type: "practice",
  group_id: "g1",
}

const LESSON_WED_1: Lesson = {
  id: "l3",
  weekday: "wednesday",
  parity: "both",
  start_time: "13:00",
  end_time: "14:30",
  subject: "Databases",
  teacher: "Edgar Codd",
  room: "303",
  lesson_type: "lab",
  group_id: "g1",
}

const ALL_LESSONS: Lesson[] = [LESSON_MON_1, LESSON_MON_2, LESSON_WED_1]
const ADMIN_USER: TableProps["user"] = { ...testUser, role: "admin" }

type TableProps = ComponentProps<typeof ScheduleDesktopTable>

class ControlledResizeObserver implements ResizeObserver {
  private readonly callback: ResizeObserverCallback
  private readonly observed = new Set<Element>()

  constructor(callback: ResizeObserverCallback) {
    this.callback = callback
  }

  observe(target: Element): void {
    this.observed.add(target)
    this.notify()
  }

  unobserve(target: Element): void {
    this.observed.delete(target)
  }

  disconnect(): void {
    this.observed.clear()
  }

  notify(): void {
    if (this.observed.size === 0) return
    this.callback([], this)
  }
}

function baseProps(overrides: Partial<TableProps> = {}): TableProps {
  return {
    schedule: ALL_LESSONS,
    rawSchedule: ALL_LESSONS,
    weekdayBackend: [...WEEKDAYS],
    weekdayLabels: [...WEEKDAY_LABELS],
    hasToday: true,
    todayIdx: 0,
    conflictedIds: new Set<string>(),
    user: null,
    refresh: vi.fn(),
    currentLesson: null,
    currentProgress: 0,
    isOnline: true,
    onDeleteLesson: vi.fn(),
    getLessonTypeColor: () => "var(--lt-lecture-badge)",
    getLessonTypeLabel: (value) => value ?? "Lecture",
    notesMap: new Map<string, boolean>(),
    ...overrides,
  }
}

function ContextProbe() {
  const { addDay, activeDialog } = useSchedulePage()
  return <output aria-label="Dialog state">{`${addDay ?? ""}:${activeDialog ?? ""}`}</output>
}

describe("ScheduleDesktopTable behavior", () => {
  beforeEach(() => {
    vi.stubGlobal("ResizeObserver", ControlledResizeObserver)
    useScheduleUIStore.setState({ hiddenWeekdays: [], compactMode: false })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it("loads the schedule namespace on demand and exposes the screen-reader table heading", () => {
    const instance = createLazyI18n({ schedule: enSchedule }, { defaultNS: "common" })
    render(
      <I18nextProvider i18n={instance}>
        <SchedulePageProvider>
          <ScheduleDesktopTable {...baseProps({ schedule: [], rawSchedule: [] })} />
        </SchedulePageProvider>
      </I18nextProvider>
    )

    expect(screen.getByRole("heading", { level: 2, name: "Weekly schedule" })).toBeInTheDocument()
    expect(screen.getByRole("grid", { name: "Schedule" })).toBeInTheDocument()
  })

  it("recomputes visible columns and rows when hidden weekdays change after mount", () => {
    render(
      <SchedulePageProvider>
        <ScheduleDesktopTable {...baseProps()} />
      </SchedulePageProvider>
    )

    const grid = screen.getByRole("grid", { name: "Schedule" })
    expect(grid).toHaveAttribute("aria-colcount", "7")
    expect(grid).toHaveAttribute("aria-rowcount", "3")
    expect(screen.getByText("Linear Algebra")).toBeInTheDocument()
    expect(screen.getByText("Databases")).toBeInTheDocument()

    act(() => {
      useScheduleUIStore.setState({ hiddenWeekdays: [0] })
    })

    expect(grid).toHaveAttribute("aria-colcount", "6")
    expect(grid).toHaveAttribute("aria-rowcount", "2")
    expect(within(grid).queryByRole("columnheader", { name: /Mon/ })).not.toBeInTheDocument()
    expect(screen.queryByText("Linear Algebra")).not.toBeInTheDocument()
    expect(screen.getByText("Databases")).toBeInTheDocument()
  })

  it("marks only the active weekday column header as today", () => {
    const { rerender } = render(
      <SchedulePageProvider>
        <ScheduleDesktopTable {...baseProps({ hasToday: true, todayIdx: 2 })} />
      </SchedulePageProvider>
    )

    const grid = screen.getByRole("grid", { name: "Schedule" })
    const headers = within(grid).getAllByRole("columnheader")
    expect(headers[3]).toHaveAttribute("aria-current", "date")
    expect(within(headers[3]!).getByText("Today")).toBeInTheDocument()
    expect(within(grid).getAllByText("Today")).toHaveLength(1)

    for (const idx of [1, 2, 4, 5, 6]) {
      expect(headers[idx]).not.toHaveAttribute("aria-current")
    }

    rerender(
      <SchedulePageProvider>
        <ScheduleDesktopTable {...baseProps({ hasToday: false, todayIdx: 2 })} />
      </SchedulePageProvider>
    )

    for (const header of within(grid).getAllByRole("columnheader")) {
      expect(header).not.toHaveAttribute("aria-current")
    }
    expect(within(grid).queryByText("Today")).not.toBeInTheDocument()
  })

  it("marks only the selectedDayIdx column header with aria-selected while preserving aria-current", () => {
    const { rerender } = render(
      <SchedulePageProvider>
        <ScheduleDesktopTable {...baseProps({ hasToday: true, todayIdx: 0, selectedDayIdx: 2 })} />
      </SchedulePageProvider>
    )

    const grid = screen.getByRole("grid", { name: "Schedule" })
    const headers = within(grid).getAllByRole("columnheader")
    expect(headers[0]).not.toHaveAttribute("id")
    expect(headers[0]).not.toHaveAttribute("aria-selected")

    expect(headers[1]).toHaveAttribute("aria-current", "date")
    expect(headers[3]).toHaveAttribute("aria-selected", "true")
    expect(headers[3]).not.toHaveAttribute("aria-current")

    for (const idx of [1, 2, 3, 4, 5, 6]) {
      expect(headers[idx]).toHaveAttribute("id", `sched-day-col-${idx - 1}`)
    }
    for (const idx of [1, 2, 4, 5, 6]) {
      expect(headers[idx]).not.toHaveAttribute("aria-selected")
    }

    rerender(
      <SchedulePageProvider>
        <ScheduleDesktopTable {...baseProps({ hasToday: true, todayIdx: 0, selectedDayIdx: 0 })} />
      </SchedulePageProvider>
    )

    expect(headers[1]).toHaveAttribute("aria-current", "date")
    expect(headers[1]).toHaveAttribute("aria-selected", "true")
    expect(headers[3]).not.toHaveAttribute("aria-selected")
  })

  it("shows the revealed weekday although it is hidden, and only that one", () => {
    useScheduleUIStore.setState({ hiddenWeekdays: [0, 2] })
    const { rerender } = render(
      <SchedulePageProvider>
        <ScheduleDesktopTable {...baseProps({ revealedDayIdx: 2 })} />
      </SchedulePageProvider>
    )

    const grid = screen.getByRole("grid", { name: "Schedule" })
    expect(grid).toHaveAttribute("aria-colcount", "6")
    expect(within(grid).getByText("Databases")).toBeInTheDocument()
    expect(within(grid).queryByText("Linear Algebra")).not.toBeInTheDocument()
    expect(useScheduleUIStore.getState().hiddenWeekdays).toEqual([0, 2])

    rerender(
      <SchedulePageProvider>
        <ScheduleDesktopTable {...baseProps()} />
      </SchedulePageProvider>
    )

    expect(grid).toHaveAttribute("aria-colcount", "5")
    expect(within(grid).queryByText("Databases")).not.toBeInTheDocument()
  })

  it("stops click propagation when opening the add-lesson dialog from a column header", () => {
    const parentClick = vi.fn()
    document.body.addEventListener("click", parentClick)
    try {
      render(
        <SchedulePageProvider>
          <ScheduleDesktopTable {...baseProps({ user: ADMIN_USER })} />
          <ContextProbe />
        </SchedulePageProvider>
      )

      fireEvent.click(screen.getByRole("button", { name: "Add lesson for Mon" }))

      expect(screen.getByLabelText("Dialog state")).toHaveTextContent("monday:add")
      expect(parentClick).not.toHaveBeenCalled()
    } finally {
      document.body.removeEventListener("click", parentClick)
    }
  })

  it("renders EmptyState instead of OfflineFallback when offline with cached lessons filtered out", async () => {
    await renderWithRouter({
      authProvider: false,
      ui: () => (
        <SchedulePageProvider>
          <ScheduleDesktopTable
            {...baseProps({ isOnline: false, schedule: [], rawSchedule: [LESSON_MON_1] })}
          />
        </SchedulePageProvider>
      ),
    })

    expect(screen.getByRole("heading", { name: "No lessons scheduled" })).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: /retry/i })).not.toBeInTheDocument()
  })

  it("marks only the active currentLesson card with aria-current='time'", () => {
    const { rerender } = render(
      <SchedulePageProvider>
        <ScheduleDesktopTable {...baseProps({ currentLesson: LESSON_MON_1 })} />
      </SchedulePageProvider>
    )

    expect(screen.getByRole("button", { name: /Linear Algebra/ })).toHaveAttribute(
      "aria-current",
      "time"
    )
    expect(screen.getByRole("button", { name: /Programming/ })).not.toHaveAttribute("aria-current")
    expect(screen.getByRole("button", { name: /Databases/ })).not.toHaveAttribute("aria-current")

    rerender(
      <SchedulePageProvider>
        <ScheduleDesktopTable {...baseProps({ currentLesson: null })} />
      </SchedulePageProvider>
    )

    expect(screen.getByRole("button", { name: /Linear Algebra/ })).not.toHaveAttribute(
      "aria-current"
    )
    expect(screen.getByRole("button", { name: /Programming/ })).not.toHaveAttribute("aria-current")
    expect(screen.getByRole("button", { name: /Databases/ })).not.toHaveAttribute("aria-current")
  })

  it("keeps empty grid cells out of tab order with sequential aria-colindex values", () => {
    render(
      <SchedulePageProvider>
        <ScheduleDesktopTable {...baseProps()} />
      </SchedulePageProvider>
    )

    const grid = screen.getByRole("grid", { name: "Schedule" })
    const rows = within(grid).getAllByRole("row")

    const row0Cells = within(rows[1]!).getAllByRole("gridcell")
    expect(row0Cells[1]).toHaveTextContent("No lessons")
    expect(row0Cells[1]).toHaveAttribute("tabindex", "-1")
    expect(row0Cells[1]).toHaveAttribute("aria-colindex", "3")

    const row1Cells = within(rows[2]!).getAllByRole("gridcell")
    expect(row1Cells[2]).toHaveAttribute("aria-label", "No lesson")
    expect(row1Cells[2]).toHaveAttribute("tabindex", "-1")
    expect(row1Cells[2]).toHaveAttribute("aria-colindex", "4")
  })

  it("shows break pills only between same-day lessons with a positive gap", () => {
    const first = { ...LESSON_MON_1, end_time: "10:00" }
    const secondWithGap = { ...LESSON_MON_2, start_time: "11:15" }
    const { rerender } = render(
      <SchedulePageProvider>
        <ScheduleDesktopTable
          {...baseProps({ schedule: [first, secondWithGap], rawSchedule: [first, secondWithGap] })}
        />
      </SchedulePageProvider>
    )

    expect(screen.getAllByText(/^Break —/)).toHaveLength(1)
    expect(screen.getByText("Break — 75 min")).toBeInTheDocument()

    const backToBack = { ...LESSON_MON_2, start_time: "10:00", end_time: "11:30" }
    rerender(
      <SchedulePageProvider>
        <ScheduleDesktopTable
          {...baseProps({ schedule: [first, backToBack], rawSchedule: [first, backToBack] })}
        />
      </SchedulePageProvider>
    )
    expect(screen.queryByText(/^Break —/)).not.toBeInTheDocument()

    const overlappingFirst = { ...LESSON_MON_1, end_time: "10:30" }
    const overlappingSecond = { ...LESSON_MON_2, start_time: "10:00", end_time: "11:30" }
    rerender(
      <SchedulePageProvider>
        <ScheduleDesktopTable
          {...baseProps({
            schedule: [overlappingFirst, overlappingSecond],
            rawSchedule: [overlappingFirst, overlappingSecond],
          })}
        />
      </SchedulePageProvider>
    )
    expect(screen.queryByText(/^Break —/)).not.toBeInTheDocument()
  })
})
