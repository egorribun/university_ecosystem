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

const observeSpy = vi.fn()
const disconnectSpy = vi.fn()
let lastResizeObserver: ControlledResizeObserver | null = null

function recordResizeObserver(observer: ControlledResizeObserver): void {
  lastResizeObserver = observer
}

class ControlledResizeObserver implements ResizeObserver {
  private readonly callback: ResizeObserverCallback
  private readonly observed = new Set<Element>()

  constructor(callback: ResizeObserverCallback) {
    this.callback = callback
    recordResizeObserver(this)
  }

  observe(target: Element): void {
    observeSpy(target)
    this.observed.add(target)
    this.notify()
  }

  unobserve(target: Element): void {
    this.observed.delete(target)
  }

  disconnect(): void {
    disconnectSpy()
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
    ...overrides,
  }
}

/** The card of a lesson: its open button is laid over it. */
function lessonCard(subject: RegExp): HTMLElement {
  return screen.getByRole("button", { name: subject }).parentElement!
}

function ContextProbe() {
  const { addDay, activeDialog, selectedLesson } = useSchedulePage()
  return (
    <>
      <output aria-label="Dialog state">{`${addDay ?? ""}:${activeDialog ?? ""}`}</output>
      <output aria-label="Selected lesson">{selectedLesson?.id ?? ""}</output>
    </>
  )
}

describe("ScheduleDesktopTable behavior", () => {
  beforeEach(() => {
    observeSpy.mockReset()
    disconnectSpy.mockReset()
    lastResizeObserver = null
    vi.stubGlobal("ResizeObserver", ControlledResizeObserver)
    useScheduleUIStore.setState({ hiddenWeekdays: [], compactMode: false })
  })

  afterEach(() => {
    vi.restoreAllMocks()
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

  it("keeps grid cells out of tab order with sequential aria-colindex values", () => {
    render(
      <SchedulePageProvider>
        <ScheduleDesktopTable {...baseProps()} />
      </SchedulePageProvider>
    )

    const grid = screen.getByRole("grid", { name: "Schedule" })
    const rows = within(grid).getAllByRole("row")

    const row0Cells = within(rows[1]!).getAllByRole("gridcell")
    expect(row0Cells[0]).toHaveAttribute("tabindex", "-1")
    expect(row0Cells[0]).toHaveAttribute("aria-colindex", "2")
    expect(row0Cells[1]).toHaveTextContent("No lessons")
    expect(row0Cells[1]).toHaveAttribute("tabindex", "-1")
    expect(row0Cells[1]).toHaveAttribute("aria-colindex", "3")

    const row1Cells = within(rows[2]!).getAllByRole("gridcell")
    expect(row1Cells[2]).toHaveAttribute("aria-label", "No lesson")
    expect(row1Cells[2]).toHaveAttribute("tabindex", "-1")
    expect(row1Cells[2]).toHaveAttribute("aria-colindex", "4")
  })

  it("lets the cards appear row by row, left to right", () => {
    render(
      <SchedulePageProvider>
        <ScheduleDesktopTable {...baseProps()} />
      </SchedulePageProvider>
    )

    const order = (name: RegExp) => lessonCard(name).style.getPropertyValue("--sched-stagger-i")
    expect(order(/Linear Algebra/)).toBe("0")
    expect(order(/Databases/)).toBe("2")
    expect(order(/Programming/)).toBe("6")
  })

  it("shows the scroll hint only while the days do not fit", () => {
    let content = 800
    vi.spyOn(Element.prototype, "scrollWidth", "get").mockImplementation(() => content)
    vi.spyOn(Element.prototype, "clientWidth", "get").mockReturnValue(800)
    const tableView = () => (
      <SchedulePageProvider>
        <ScheduleDesktopTable {...baseProps()} />
      </SchedulePageProvider>
    )
    const { container } = render(tableView())
    const frame = container.querySelector(".schedule-grid-container")!
    expect(frame).not.toHaveAttribute("data-overflows")

    // Another set of days is measured again.
    content = 900
    act(() => {
      useScheduleUIStore.setState({ hiddenWeekdays: [5] })
    })
    expect(frame).toHaveAttribute("data-overflows")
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

  it("falls back to backend weekday names when weekdayLabels is shorter", () => {
    render(
      <SchedulePageProvider>
        <ScheduleDesktopTable {...baseProps({ weekdayLabels: ["Mon", "Tue"], user: ADMIN_USER })} />
      </SchedulePageProvider>
    )

    const grid = screen.getByRole("grid", { name: "Schedule" })
    expect(within(grid).getByRole("columnheader", { name: /Mon/ })).toBeInTheDocument()
    expect(within(grid).getByRole("columnheader", { name: /Tue/ })).toBeInTheDocument()
    expect(within(grid).getByRole("columnheader", { name: /wednesday/ })).toBeInTheDocument()
    expect(within(grid).getByRole("columnheader", { name: /thursday/ })).toBeInTheDocument()
    expect(within(grid).getByRole("columnheader", { name: /friday/ })).toBeInTheDocument()
    expect(within(grid).getByRole("columnheader", { name: /saturday/ })).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Add lesson for Tue" })).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Add lesson for wednesday" })).toBeInTheDocument()

    act(() => {
      useScheduleUIStore.setState({ hiddenWeekdays: [0] })
    })

    expect(within(grid).getByRole("columnheader", { name: /Tue/ })).toBeInTheDocument()
    expect(within(grid).getByRole("columnheader", { name: /wednesday/ })).toBeInTheDocument()
  })

  it("disconnects ResizeObserver on unmount and when visible day count changes", () => {
    const { unmount } = render(
      <SchedulePageProvider>
        <ScheduleDesktopTable {...baseProps()} />
      </SchedulePageProvider>
    )

    expect(observeSpy).toHaveBeenCalledTimes(1)
    expect(disconnectSpy).not.toHaveBeenCalled()

    act(() => {
      useScheduleUIStore.setState({ hiddenWeekdays: [5] })
    })

    expect(disconnectSpy).toHaveBeenCalledTimes(1)
    expect(observeSpy).toHaveBeenCalledTimes(2)

    unmount()
    expect(disconnectSpy).toHaveBeenCalledTimes(2)
  })

  it("sets data-overflows strictly when scrollWidth exceeds clientWidth", () => {
    let content = 800
    vi.spyOn(Element.prototype, "scrollWidth", "get").mockImplementation(() => content)
    vi.spyOn(Element.prototype, "clientWidth", "get").mockReturnValue(800)

    const { container } = render(
      <SchedulePageProvider>
        <ScheduleDesktopTable {...baseProps()} />
      </SchedulePageProvider>
    )
    const frame = container.querySelector(".schedule-grid-container")!
    expect(frame).not.toHaveAttribute("data-overflows")

    content = 799
    lastResizeObserver?.notify()
    expect(frame).not.toHaveAttribute("data-overflows")

    content = 801
    lastResizeObserver?.notify()
    expect(frame).toHaveAttribute("data-overflows")

    content = 800
    lastResizeObserver?.notify()
    expect(frame).not.toHaveAttribute("data-overflows")
  })

  it("updates grid geometry, ARIA indices, stagger values, and today column after hiding days", () => {
    const { rerender } = render(
      <SchedulePageProvider>
        <ScheduleDesktopTable {...baseProps({ hasToday: true, todayIdx: 2 })} />
      </SchedulePageProvider>
    )

    const grid = screen.getByRole("grid", { name: "Schedule" })
    expect(grid.style.gridTemplateColumns).toBe(
      "var(--sched-grid-header-w) repeat(6, minmax(var(--sched-grid-col-min), 1fr))"
    )
    expect(grid.style.minWidth).toBe(
      "calc(var(--sched-grid-header-w) + 6 * var(--sched-grid-col-min))"
    )

    const initialRows = within(grid).getAllByRole("row")
    expect(initialRows[0]).toHaveAttribute("aria-rowindex", "1")
    expect(initialRows[1]).toHaveAttribute("aria-rowindex", "2")
    expect(initialRows[2]).toHaveAttribute("aria-rowindex", "3")

    const initialHeaders = within(grid).getAllByRole("columnheader")
    expect(initialHeaders[0]).toHaveAttribute("aria-colindex", "1")
    for (let i = 1; i < initialHeaders.length; i += 1) {
      expect(initialHeaders[i]).toHaveAttribute("aria-colindex", String(i + 1))
      expect(initialHeaders[i]!.style.getPropertyValue("--sched-col-i")).toBe(String(i - 1))
    }

    const rowHeaders = within(grid).getAllByRole("rowheader")
    expect(rowHeaders[0]).toHaveAttribute("aria-colindex", "1")
    expect(rowHeaders[1]).toHaveAttribute("aria-colindex", "1")

    act(() => {
      useScheduleUIStore.setState({ hiddenWeekdays: [4] })
    })

    expect(grid).toHaveAttribute("aria-colcount", "6")
    expect(grid.style.gridTemplateColumns).toBe(
      "var(--sched-grid-header-w) repeat(5, minmax(var(--sched-grid-col-min), 1fr))"
    )
    expect(grid.style.minWidth).toBe(
      "calc(var(--sched-grid-header-w) + 5 * var(--sched-grid-col-min))"
    )
    expect(lessonCard(/Programming/).style.getPropertyValue("--sched-stagger-i")).toBe("5")

    act(() => {
      useScheduleUIStore.setState({ hiddenWeekdays: [0] })
    })
    rerender(
      <SchedulePageProvider>
        <ScheduleDesktopTable {...baseProps({ hasToday: true, todayIdx: 2 })} />
      </SchedulePageProvider>
    )

    const headersAfterHide = within(grid).getAllByRole("columnheader")
    expect(headersAfterHide[2]).toHaveAttribute("aria-current", "date")
    expect(headersAfterHide[2]).toHaveAttribute("aria-colindex", "3")
    expect(headersAfterHide[2]!.style.getPropertyValue("--sched-col-i")).toBe("1")
    expect(grid.querySelector("#sched-cell-0-1")).toHaveClass("sched-today-col")
    expect(grid.querySelector("#sched-cell-0-2")).not.toHaveClass("sched-today-col")
  })

  it("sets --sched-progress only on the currentLesson card", () => {
    render(
      <SchedulePageProvider>
        <ScheduleDesktopTable
          {...baseProps({ currentLesson: LESSON_MON_1, currentProgress: 65 })}
        />
      </SchedulePageProvider>
    )

    expect(lessonCard(/Linear Algebra/)).toHaveStyle({ "--sched-progress": "65" })
    expect(lessonCard(/Programming/)).toHaveStyle({ "--sched-progress": "0" })
    expect(lessonCard(/Databases/)).toHaveStyle({ "--sched-progress": "0" })
  })

  it("renders OfflineFallback and retries on click only when offline with empty rawSchedule", async () => {
    const refresh = vi.fn()
    await renderWithRouter({
      authProvider: false,
      ui: () => (
        <SchedulePageProvider>
          <ScheduleDesktopTable
            {...baseProps({ isOnline: false, schedule: [], rawSchedule: [], refresh })}
          />
        </SchedulePageProvider>
      ),
    })

    const grid = screen.getByRole("grid", { name: "Schedule" })
    expect(grid).toHaveAttribute("aria-rowcount", "1")
    const emptyRow = within(grid).getAllByRole("row")[1]!
    expect(emptyRow).toHaveAttribute("aria-rowindex", "2")
    const emptyCell = within(emptyRow).getByRole("gridcell")
    expect(emptyCell).toHaveAttribute("aria-colindex", "1")
    expect(emptyCell.style.gridColumn).toBe("1 / -1")

    expect(screen.queryByRole("heading", { name: "No lessons scheduled" })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "Try again" }))
    expect(refresh).toHaveBeenCalledOnce()
  })

  it("renders EmptyState without Retry when online with empty rawSchedule", () => {
    render(
      <SchedulePageProvider>
        <ScheduleDesktopTable {...baseProps({ isOnline: true, schedule: [], rawSchedule: [] })} />
      </SchedulePageProvider>
    )

    const grid = screen.getByRole("grid", { name: "Schedule" })
    expect(grid).toHaveAttribute("aria-rowcount", "1")
    expect(screen.getByRole("heading", { name: "No lessons scheduled" })).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "Try again" })).not.toBeInTheDocument()
  })

  it("applies sched-today-col to both empty and lesson cells only for today", () => {
    const { rerender } = render(
      <SchedulePageProvider>
        <ScheduleDesktopTable {...baseProps({ hasToday: true, todayIdx: 1 })} />
      </SchedulePageProvider>
    )

    const grid = screen.getByRole("grid", { name: "Schedule" })
    expect(grid.querySelector("#sched-cell-0-1")).toHaveClass("sched-today-col")
    expect(grid.querySelector("#sched-cell-1-1")).toHaveClass("sched-today-col")
    expect(grid.querySelector("#sched-cell-0-0")).not.toHaveClass("sched-today-col")
    expect(grid.querySelector("#sched-cell-1-0")).not.toHaveClass("sched-today-col")
    expect(grid.querySelector("#sched-cell-0-2")).not.toHaveClass("sched-today-col")

    rerender(
      <SchedulePageProvider>
        <ScheduleDesktopTable {...baseProps({ hasToday: true, todayIdx: 0 })} />
      </SchedulePageProvider>
    )

    expect(grid.querySelector("#sched-cell-0-0")).toHaveClass("sched-today-col")
    expect(grid.querySelector("#sched-cell-1-0")).toHaveClass("sched-today-col")
    expect(grid.querySelector("#sched-cell-0-1")).not.toHaveClass("sched-today-col")
    expect(grid.querySelector("#sched-cell-1-1")).not.toHaveClass("sched-today-col")

    rerender(
      <SchedulePageProvider>
        <ScheduleDesktopTable {...baseProps({ hasToday: false, todayIdx: 1 })} />
      </SchedulePageProvider>
    )

    expect(grid.querySelectorAll(".sched-today-col")).toHaveLength(0)
  })

  it("allows teachers to add lessons and delete only lessons they created", () => {
    const onDeleteLesson = vi.fn()
    const owned = { ...LESSON_MON_1, creator_id: "teacher-1" }
    const other = { ...LESSON_MON_2, creator_id: "teacher-2" }
    const unowned = { ...LESSON_WED_1, creator_id: null }
    const teacher: TableProps["user"] = { ...testUser, id: "teacher-1", role: "teacher" }
    const student: TableProps["user"] = { ...testUser, id: "student-1", role: "student" }

    const { rerender } = render(
      <SchedulePageProvider>
        <ScheduleDesktopTable
          {...baseProps({
            schedule: [owned, other, unowned],
            rawSchedule: [owned, other, unowned],
            user: teacher,
            onDeleteLesson,
          })}
        />
        <ContextProbe />
      </SchedulePageProvider>
    )

    expect(screen.getAllByRole("button", { name: /^Add lesson for / })).toHaveLength(6)
    const ownedCard = lessonCard(/Linear Algebra/)
    const otherCard = lessonCard(/Programming/)
    const unownedCard = lessonCard(/Databases/)

    const deleteOwned = within(ownedCard).getByRole("button", { name: "Delete lesson" })
    expect(within(otherCard).queryByRole("button", { name: "Delete lesson" })).toBeNull()
    expect(within(unownedCard).queryByRole("button", { name: "Delete lesson" })).toBeNull()

    fireEvent.click(deleteOwned)
    expect(onDeleteLesson).toHaveBeenCalledExactlyOnceWith("l1")
    expect(screen.getByLabelText("Dialog state")).toHaveTextContent(":")

    rerender(
      <SchedulePageProvider>
        <ScheduleDesktopTable
          {...baseProps({
            schedule: [owned, other, unowned],
            rawSchedule: [owned, other, unowned],
            user: student,
            onDeleteLesson,
          })}
        />
        <ContextProbe />
      </SchedulePageProvider>
    )

    expect(screen.queryByRole("button", { name: /^Add lesson for / })).not.toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "Delete lesson" })).not.toBeInTheDocument()
  })

  it("opens the details dialog with the clicked lesson", () => {
    render(
      <SchedulePageProvider>
        <ScheduleDesktopTable {...baseProps()} />
        <ContextProbe />
      </SchedulePageProvider>
    )

    fireEvent.click(screen.getByRole("button", { name: /Databases/ }))
    expect(screen.getByLabelText("Dialog state")).toHaveTextContent(":details")
    expect(screen.getByLabelText("Selected lesson")).toHaveTextContent("l3")

    fireEvent.click(screen.getByRole("button", { name: /Linear Algebra/ }))
    expect(screen.getByLabelText("Selected lesson")).toHaveTextContent("l1")
  })

  it("shows a break pill for a 1-minute gap and omits it on the first row", () => {
    const first = { ...LESSON_MON_1, end_time: "10:00" }
    const oneMinuteLater = { ...LESSON_MON_2, start_time: "10:01" }
    const { container } = render(
      <SchedulePageProvider>
        <ScheduleDesktopTable
          {...baseProps({
            schedule: [first, oneMinuteLater],
            rawSchedule: [first, oneMinuteLater],
          })}
        />
      </SchedulePageProvider>
    )

    expect(container.querySelector("#sched-cell-0-0 .sched-break-pill")).toBeNull()
    expect(container.querySelector("#sched-cell-1-0 .sched-break-pill")).toHaveTextContent(
      "Break — 1 min"
    )
    expect(screen.getAllByText(/^Break —/)).toHaveLength(1)
  })

  it("measures each break from the lesson just before it", () => {
    const first = { ...LESSON_MON_1, end_time: "10:00" }
    const second = { ...LESSON_MON_2, start_time: "10:10", end_time: "11:00" }
    const third = { ...LESSON_MON_2, id: "l4", start_time: "11:30", end_time: "12:30" }
    const { container } = render(
      <SchedulePageProvider>
        <ScheduleDesktopTable
          {...baseProps({
            schedule: [first, second, third],
            rawSchedule: [first, second, third],
          })}
        />
      </SchedulePageProvider>
    )

    expect(container.querySelector("#sched-cell-1-0 .sched-break-pill")).toHaveTextContent(
      "Break — 10 min"
    )
    expect(container.querySelector("#sched-cell-2-0 .sched-break-pill")).toHaveTextContent(
      "Break — 30 min"
    )
  })
})
