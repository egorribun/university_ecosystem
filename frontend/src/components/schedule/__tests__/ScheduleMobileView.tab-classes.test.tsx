import { createElement, type ComponentProps } from "react"
import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { describe, expect, it, vi } from "vitest"

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)
vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { language: "en", changeLanguage: () => Promise.resolve() },
  }),
}))
vi.mock("@/hooks/useMediaQuery", () => ({ default: () => true }))
vi.mock("@/components/schedule/DayColumn", () => ({
  DayColumn: () => createElement("section"),
}))

import { ScheduleMobileView } from "@/components/schedule/ScheduleMobileView"
import { SchedulePageProvider } from "@/contexts/SchedulePageContext"
import type { Lesson } from "@/components/schedule/scheduleUtils"
import type { User } from "@/types/User"

type Props = ComponentProps<typeof ScheduleMobileView>

const LESSONS: Lesson[] = [
  {
    id: "monday-lesson",
    weekday: "monday",
    parity: "both",
    start_time: "09:00",
    end_time: "10:30",
    subject: "Linear Algebra",
  },
]

const baseProps: Props = {
  schedule: LESSONS,
  weekdayBackend: ["monday", "tuesday", "wednesday"],
  weekdayLabels: ["Monday", "Tuesday", "Wednesday"],
  weekdayShort: ["Mon", "Tue", "Wed"],
  hasToday: true,
  todayIdx: 0,
  getDayLabel: (day: string) => day,
  rawSchedule: LESSONS,
  refresh: vi.fn(),
  user: null as User | null,
  conflictedIds: new Set<string>(),
  isOnline: true,
  onDeleteLesson: vi.fn(),
  getLessonTypeColor: () => "#6366f1",
  getLessonTypeLabel: (value?: string | null) => value ?? "Lesson",
  currentLesson: null,
  currentProgress: 0,
  notesMap: new Map<string, boolean>(),
}

describe("ScheduleMobileView day tab classes", () => {
  // The view hands the neutral surface only to the unselected tabs: the real solid/primary
  // Badge already paints the selected one with the fill and the inverse text colour.
  it("gives the selected tab the inverse text colour and the others the neutral surface", async () => {
    const user = userEvent.setup()
    render(
      <SchedulePageProvider>
        <ScheduleMobileView {...baseProps} />
      </SchedulePageProvider>
    )

    const monday = screen.getByRole("tab", { name: /Mon/ })
    const tuesday = screen.getByRole("tab", { name: /Tue/ })
    expect(monday).toHaveAttribute("aria-selected", "true")
    expect(monday).toHaveClass("text-inverse-text")
    expect(monday).toHaveClass("bg-brand")
    for (const neutralClass of ["text-text-primary", "bg-surface", "border-border-subtle"]) {
      expect(monday).not.toHaveClass(neutralClass)
    }

    expect(tuesday).toHaveAttribute("aria-selected", "false")
    expect(tuesday).toHaveClass("text-text-primary", "bg-surface", "border-border-subtle")
    expect(tuesday).not.toHaveClass("text-inverse-text")

    await user.click(tuesday)
    expect(tuesday).toHaveClass("text-inverse-text")
    expect(tuesday).not.toHaveClass("text-text-primary")
    expect(monday).toHaveClass("text-text-primary")
    expect(monday).not.toHaveClass("text-inverse-text")
  })

  it("rings only the unselected tab of today", async () => {
    const user = userEvent.setup()
    render(
      <SchedulePageProvider>
        <ScheduleMobileView {...baseProps} />
      </SchedulePageProvider>
    )

    const monday = screen.getByRole("tab", { name: /Mon/ })
    const tuesday = screen.getByRole("tab", { name: /Tue/ })
    const wednesday = screen.getByRole("tab", { name: /Wed/ })
    const expectRing = (tab: HTMLElement, ringed: boolean) => {
      for (const ringClass of ["ring-1", "ring-brand"]) {
        if (ringed) expect(tab).toHaveClass(ringClass)
        else expect(tab).not.toHaveClass(ringClass)
      }
    }

    // Today is selected: the filled pill needs no ring, and no other day is today.
    expect(monday).toHaveAttribute("aria-selected", "true")
    expectRing(monday, false)
    expectRing(tuesday, false)
    expectRing(wednesday, false)

    await user.click(tuesday)
    expectRing(monday, true)
    expectRing(tuesday, false)
    expectRing(wednesday, false)

    await user.click(monday)
    expectRing(monday, false)
    expectRing(tuesday, false)
  })
})
