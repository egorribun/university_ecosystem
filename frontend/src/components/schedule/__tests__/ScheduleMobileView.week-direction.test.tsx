import { act, render, screen } from "@testing-library/react"
import { LazyMotion, domAnimation } from "framer-motion"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createMediaQueryList } from "@/tests/helpers/matchMedia"

vi.mock("@/components/schedule/DayColumn", () => ({
  DayColumn: ({ day }: { day: string }) => <div id={`day-panel-${day}`} role="tabpanel" />,
}))

import { ScheduleMobileView } from "@/components/schedule/ScheduleMobileView"
import { SchedulePageProvider } from "@/contexts/SchedulePageContext"
import { useScheduleUIStore } from "@/stores/scheduleUIStore"

function renderView(todayIdx = 0, hasToday = true) {
  return render(
    <LazyMotion features={domAnimation}>
      <SchedulePageProvider>
        <ScheduleMobileView
          schedule={[]}
          weekdayBackend={["monday", "tuesday"]}
          weekdayLabels={["Monday", "Tuesday"]}
          weekdayShort={["Mon", "Tue"]}
          hasToday={hasToday}
          todayIdx={todayIdx}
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
          todayComplete={false}
        />
      </SchedulePageProvider>
    </LazyMotion>
  )
}

/** Horizontal offset the visible day panel starts from before it slides into place. */
function slideOffset(): number {
  const transform = getComputedStyle(screen.getByRole("tabpanel").parentElement!).transform
  const match = /translateX\((-?[\d.]+)px\)/.exec(transform)
  return match ? Number(match[1]) : 0
}

beforeEach(() => {
  useScheduleUIStore.getState().resetPreferences()
  vi.spyOn(window, "matchMedia").mockImplementation((query) => createMediaQueryList(query, false))
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe("ScheduleMobileView week change direction", () => {
  it("brings the next week in from the right", () => {
    renderView()

    act(() => useScheduleUIStore.getState().nextWeek())

    expect(slideOffset()).toBeGreaterThan(0)
  })

  it("brings the previous week in from the left", () => {
    renderView()

    act(() => useScheduleUIStore.getState().previousWeek())

    expect(slideOffset()).toBeLessThan(0)
  })

  it("keeps the direction of the last week change when a day tab is chosen afterwards", () => {
    renderView()
    act(() => useScheduleUIStore.getState().previousWeek())

    act(() => screen.getByRole("tab", { name: "Tue" }).click())

    expect(slideOffset()).toBeLessThan(0)
  })

  it("returns to a rightward direction after going back and forth across weeks", () => {
    renderView()
    act(() => useScheduleUIStore.getState().previousWeek())
    act(() => useScheduleUIStore.getState().nextWeek())

    expect(slideOffset()).toBeGreaterThan(0)
  })

  it("opens on the first day when today is unknown even if an index is given", () => {
    renderView(1, false)

    expect(screen.getByRole("tab", { selected: true })).toHaveAttribute("id", "day-tab-monday")
  })

  it("opens on today when it is known", () => {
    renderView(1, true)

    expect(screen.getByRole("tab", { selected: true })).toHaveAttribute("id", "day-tab-tuesday")
  })
})
