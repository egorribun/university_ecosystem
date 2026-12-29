import type { ComponentProps } from "react"
import { cleanup, render, screen, within } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { ScheduleDesktopTable } from "@/components/schedule/ScheduleDesktopTable"
import type { Lesson } from "@/components/schedule/scheduleUtils"
import { SchedulePageProvider } from "@/contexts/SchedulePageContext"
import { useScheduleUIStore } from "@/stores/scheduleUIStore"

const WEEKDAYS = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday"] as const
const WEEKDAY_LABELS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const

const LESSON: Lesson = {
  id: "l1",
  weekday: "wednesday",
  parity: "both",
  start_time: "09:00",
  end_time: "10:30",
  subject: "Databases",
  teacher: "Edgar Codd",
  room: "303",
  lesson_type: "lecture",
  group_id: "g1",
}

type TableProps = ComponentProps<typeof ScheduleDesktopTable>

function makeProps(overrides: Partial<TableProps> = {}): TableProps {
  return {
    schedule: [LESSON],
    rawSchedule: [LESSON],
    weekdayBackend: [...WEEKDAYS],
    weekdayLabels: [...WEEKDAY_LABELS],
    hasToday: false,
    todayIdx: -1,
    conflictedIds: new Set<string>(),
    user: null,
    refresh: vi.fn(),
    currentLesson: null,
    currentProgress: 0,
    isOnline: true,
    onDeleteLesson: vi.fn(),
    getLessonTypeColor: () => "var(--badge-lec)",
    getLessonTypeLabel: (value) => value ?? "Lecture",
    ...overrides,
  }
}

describe("ScheduleDesktopTable contracts", () => {
  beforeEach(() => {
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        disconnect() {}
      }
    )
    useScheduleUIStore.setState({ hiddenWeekdays: [0], compactMode: false })
  })

  afterEach(() => {
    cleanup()
    useScheduleUIStore.setState({ hiddenWeekdays: [], compactMode: false })
    vi.unstubAllGlobals()
  })

  it("ties column ids and aria-selected to weekday index when hiding a day", () => {
    render(
      <SchedulePageProvider>
        <ScheduleDesktopTable {...makeProps({ selectedDayIdx: 2 })} />
      </SchedulePageProvider>
    )

    const grid = screen.getByRole("grid", { name: "Schedule" })
    const dayHeaders = within(grid).getAllByRole("columnheader").slice(1)

    expect(dayHeaders.map((header) => header.id)).toEqual([
      "sched-day-col-1",
      "sched-day-col-2",
      "sched-day-col-3",
      "sched-day-col-4",
      "sched-day-col-5",
    ])
    expect(document.getElementById("sched-day-col-2")).toHaveAttribute("aria-selected", "true")
    expect(document.getElementById("sched-day-col-1")).not.toHaveAttribute("aria-selected")
    expect(document.getElementById("sched-day-col-3")).not.toHaveAttribute("aria-selected")
  })
})
