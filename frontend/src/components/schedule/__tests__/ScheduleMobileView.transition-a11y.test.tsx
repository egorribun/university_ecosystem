import { fireEvent, render, screen } from "@testing-library/react"
import { LazyMotion, domAnimation } from "framer-motion"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { Ref } from "react"

const state = vi.hoisted(() => ({ reduced: false, hidden: [] as number[], weekOffset: 0 }))
vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
vi.mock("@/hooks/useMediaQuery", () => ({ default: () => state.reduced }))
vi.mock("@/hooks/useSwipe", () => ({ useSwipe: () => ({}) }))
vi.mock("@/contexts/SchedulePageContext", () => ({
  useSchedulePage: () => ({ openDialog: vi.fn(), setAddDay: vi.fn() }),
}))
vi.mock("@/stores/scheduleUIStore", () => ({
  useHiddenWeekdays: () => state.hidden,
  useScheduleDisplayPreferences: () => ({ compactMode: false }),
  useScheduleUIActions: () => ({ nextWeek: vi.fn(), previousWeek: vi.fn() }),
  useWeekOffset: () => state.weekOffset,
}))
vi.mock("@/components/schedule/DayColumn", () => ({
  DayColumn: ({ day, label, ref }: { day: string; label: string; ref: Ref<HTMLDivElement> }) => (
    <div
      ref={ref}
      id={`day-panel-${day}`}
      role="tabpanel"
      aria-labelledby={`day-tab-${day}`}
      data-testid="mounted-day"
    >
      {label}
    </div>
  ),
}))

import { ScheduleMobileView } from "@/components/schedule/ScheduleMobileView"

function view() {
  return (
    <LazyMotion features={domAnimation}>
      <ScheduleMobileView
        schedule={[]}
        weekdayBackend={["monday", "tuesday", "wednesday"]}
        weekdayLabels={["Monday", "Tuesday", "Wednesday"]}
        weekdayShort={["Mon", "Tue", "Wed"]}
        hasToday
        todayIdx={0}
        getDayLabel={(day) => day}
        rawSchedule={[]}
        refresh={vi.fn()}
        user={null}
        conflictedIds={new Set()}
        isOnline
        onDeleteLesson={vi.fn()}
        getLessonTypeColor={() => ""}
        getLessonTypeLabel={(value) => value ?? ""}
        currentLesson={null}
        currentProgress={0}
        notesMap={new Map()}
      />
    </LazyMotion>
  )
}

function assertActiveDay(day: string) {
  const selected = screen.getByRole("tab", { selected: true })
  expect(selected).toHaveAttribute("id", `day-tab-${day}`)
  expect(selected).toHaveAttribute("aria-controls", `day-panel-${day}`)
  const visible = screen.getAllByRole("tabpanel")
  expect(visible).toHaveLength(1)
  expect(visible[0]).toHaveAttribute("id", `day-panel-${day}`)
  expect(visible[0]).toHaveAttribute("aria-labelledby", selected.id)
  expect(visible[0]).toBeVisible()
  expect(screen.getAllByTestId("mounted-day")).toHaveLength(1)
  const opacity = getComputedStyle(visible[0]!.parentElement!).opacity
  expect(opacity === "" || Number(opacity) === 1).toBe(true)
  for (const tab of screen.getAllByRole("tab")) {
    const targetId = tab.getAttribute("aria-controls")!
    const targets = document.querySelectorAll(`[id="${targetId}"]`)
    expect(targets).toHaveLength(1)
    expect(targets[0]).toHaveAttribute("aria-labelledby", tab.id)
    if (tab !== selected) expect(targets[0]).not.toBeVisible()
  }
}

beforeEach(() => {
  state.reduced = false
  state.hidden = []
  state.weekOffset = 0
})
afterEach(() => {
  state.hidden = []
  state.weekOffset = 0
})

describe("mobile schedule selection during transitions", () => {
  it("keeps focus and the selected panel linked through rapid day and week changes", () => {
    const { rerender } = render(view())
    const monday = screen.getByRole("tab", { name: "Mon" })
    monday.focus()
    assertActiveDay("monday")
    fireEvent.keyDown(monday, { key: "ArrowRight" })
    const tuesday = screen.getByRole("tab", { name: "Tue" })
    expect(tuesday).toHaveFocus()
    assertActiveDay("tuesday")
    fireEvent.keyDown(tuesday, { key: "ArrowRight" })
    const wednesday = screen.getByRole("tab", { name: "Wed" })
    expect(wednesday).toHaveFocus()
    assertActiveDay("wednesday")
    state.weekOffset = 1
    rerender(view())
    expect(wednesday).toHaveFocus()
    assertActiveDay("wednesday")
    fireEvent.keyDown(wednesday, { key: "ArrowLeft" })
    expect(tuesday).toHaveFocus()
    assertActiveDay("tuesday")
    fireEvent.click(monday)
    assertActiveDay("monday")
  })

  it("updates selected and hidden targets together when day preferences change", () => {
    const { rerender } = render(view())
    const monday = screen.getByRole("tab", { name: "Mon" })
    monday.focus()
    fireEvent.keyDown(monday, { key: "ArrowRight" })
    assertActiveDay("tuesday")
    monday.focus()
    state.hidden = [1]
    rerender(view())
    expect(monday).toHaveFocus()
    expect(screen.queryByRole("tab", { name: "Tue" })).not.toBeInTheDocument()
    assertActiveDay("monday")
    const hidden = document.getElementById("day-panel-tuesday")
    expect(hidden).toHaveAttribute("hidden")
    expect(hidden).not.toHaveAttribute("aria-labelledby")
    state.hidden = []
    rerender(view())
    assertActiveDay("tuesday")
  })

  it("does not leave a stale panel when all days are hidden and restored", () => {
    const { rerender } = render(view())
    state.hidden = [0, 1, 2]
    rerender(view())
    expect(screen.queryByRole("tablist")).not.toBeInTheDocument()
    expect(screen.queryByRole("tabpanel")).not.toBeInTheDocument()
    expect(screen.queryByTestId("mounted-day")).not.toBeInTheDocument()
    expect(screen.getByRole("status")).toHaveTextContent("schedule:empty.allFiltered")
    state.hidden = [0, 2]
    rerender(view())
    assertActiveDay("tuesday")
    expect(document.getElementById("day-panel-monday")).not.toHaveAttribute("aria-labelledby")
  })

  it("keeps the selected target visible and focused with reduced motion", () => {
    state.reduced = true
    render(view())
    const monday = screen.getByRole("tab", { name: "Mon" })
    monday.focus()
    fireEvent.keyDown(monday, { key: "ArrowRight" })
    expect(screen.getByRole("tab", { name: "Tue" })).toHaveFocus()
    assertActiveDay("tuesday")
    expect(document.getElementById("day-panel-tuesday")!.parentElement).toHaveStyle({
      transform: "none",
    })
  })
})
