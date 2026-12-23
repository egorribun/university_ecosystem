import { fireEvent, render, screen } from "@testing-library/react"
import type { Ref } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { createMediaQueryList, mockReducedMotionMatchMedia } from "@/tests/helpers/matchMedia"

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)
vi.mock("@/components/schedule/DayColumn", () => ({
  DayColumn: ({ day, label, ref }: { day: string; label: string; ref: Ref<HTMLDivElement> }) => (
    <div ref={ref} id={`day-panel-${day}`} role="tabpanel" aria-label={label} />
  ),
}))

import { ScheduleMobileView } from "@/components/schedule/ScheduleMobileView"
import { SchedulePageProvider } from "@/contexts/SchedulePageContext"

function renderView() {
  return render(
    <SchedulePageProvider>
      <ScheduleMobileView
        schedule={[]}
        weekdayBackend={["monday", "tuesday"]}
        weekdayLabels={["Monday", "Tuesday"]}
        weekdayShort={["Mon", "Tue"]}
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
        todayComplete={false}
      />
    </SchedulePageProvider>
  )
}

type ScrollCall = { id: string; behavior: unknown }

function recordScrolls(): ScrollCall[] {
  const calls: ScrollCall[] = []
  vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(function (
    this: HTMLElement,
    arg?: boolean | ScrollIntoViewOptions
  ) {
    calls.push({ id: this.id, behavior: typeof arg === "object" ? arg.behavior : undefined })
  })
  return calls
}

function scrollBehaviorsOnDayChange() {
  const calls = recordScrolls()
  renderView()
  calls.length = 0
  fireEvent.click(screen.getByRole("tab", { name: "Tue" }))
  return calls
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe("ScheduleMobileView scrolling and the reduced-motion preference", () => {
  it("jumps to the chosen day tab and its panel at once when reduced motion is requested", () => {
    mockReducedMotionMatchMedia()

    expect(scrollBehaviorsOnDayChange()).toEqual([
      { id: "day-tab-tuesday", behavior: "instant" },
      { id: "day-panel-tuesday", behavior: "instant" },
    ])
  })

  it("scrolls smoothly to the chosen day tab and its panel otherwise", () => {
    vi.spyOn(window, "matchMedia").mockImplementation((query) => createMediaQueryList(query, false))

    expect(scrollBehaviorsOnDayChange()).toEqual([
      { id: "day-tab-tuesday", behavior: "smooth" },
      { id: "day-panel-tuesday", behavior: "smooth" },
    ])
  })

  it("keeps the day panel where it is on the first render", () => {
    vi.spyOn(window, "matchMedia").mockImplementation((query) => createMediaQueryList(query, false))
    const calls = recordScrolls()

    renderView()

    expect(calls.map((call) => call.id)).toEqual(["day-tab-monday"])
  })
})
