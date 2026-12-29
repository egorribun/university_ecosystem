import type { ComponentProps } from "react"
import { render, screen } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)

import { ScheduleMobileView } from "@/components/schedule/ScheduleMobileView"
import { SchedulePageProvider } from "@/contexts/SchedulePageContext"

type Props = ComponentProps<typeof ScheduleMobileView>

function makeProps(overrides: Partial<Props> = {}): Props {
  return {
    schedule: [],
    weekdayBackend: ["monday", "tuesday"],
    weekdayLabels: ["Monday", "Tuesday"],
    weekdayShort: ["Mon", "Tue"],
    hasToday: false,
    todayIdx: -1,
    getDayLabel: (day) => day,
    rawSchedule: [],
    refresh: vi.fn(),
    user: null,
    conflictedIds: new Set<string>(),
    isOnline: true,
    onDeleteLesson: vi.fn(),
    getLessonTypeColor: () => "var(--badge-lec)",
    getLessonTypeLabel: (value) => value ?? "Lesson",
    currentLesson: null,
    currentProgress: 0,
    todayComplete: false,
    ...overrides,
  }
}

describe("ScheduleMobileView contracts", () => {
  it("latches Monday when arriving on this week at index 0 before today moves to Tuesday", () => {
    const { rerender } = render(
      <SchedulePageProvider>
        <ScheduleMobileView {...makeProps({ hasToday: false, todayIdx: -1 })} />
      </SchedulePageProvider>
    )

    expect(screen.getByRole("tab", { name: "Mon" })).toHaveAttribute("aria-selected", "true")

    rerender(
      <SchedulePageProvider>
        <ScheduleMobileView {...makeProps({ hasToday: true, todayIdx: 0 })} />
      </SchedulePageProvider>
    )
    expect(screen.getByRole("tab", { name: "Mon" })).toHaveAttribute("aria-selected", "true")

    rerender(
      <SchedulePageProvider>
        <ScheduleMobileView {...makeProps({ hasToday: true, todayIdx: 1 })} />
      </SchedulePageProvider>
    )
    expect(screen.getByRole("tab", { name: "Mon" })).toHaveAttribute("aria-selected", "true")
    expect(screen.getByRole("tab", { name: "Tue" })).toHaveAttribute("aria-selected", "false")
  })
})
