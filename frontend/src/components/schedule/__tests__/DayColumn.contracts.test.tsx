import { render, screen, within } from "@testing-library/react"
import { I18nextProvider } from "react-i18next"
import { describe, expect, it, vi } from "vitest"

import { DayColumn } from "@/components/schedule/DayColumn"
import type { Lesson } from "@/components/schedule/scheduleUtils"
import { createI18nInstance } from "@/i18n/config"
import { expectInlineStyle } from "@/tests/helpers/expectInlineStyle"

const LESSONS: Lesson[] = [
  {
    id: "l1",
    weekday: "monday",
    parity: "both",
    start_time: "09:00",
    end_time: "10:30",
    subject: "Linear Algebra",
    teacher: "Dr. Ivanova",
    room: "101",
    lesson_type: "lecture",
    group_id: "g1",
  },
  {
    id: "l2",
    weekday: "monday",
    parity: "both",
    start_time: "10:45",
    end_time: "12:15",
    subject: "Algorithms",
    teacher: "Prof. Knuth",
    room: "202",
    lesson_type: "practice",
    group_id: "g1",
  },
]

const baseProps = {
  day: "monday",
  label: "Monday",
  lessons: LESSONS,
  isToday: false,
  isOnline: true,
  hasSchedule: true,
  userRole: "student",
  conflictedIds: new Set<string>(),
  onAdd: vi.fn(),
  onLessonDelete: vi.fn(),
  onRetry: vi.fn(),
  getLessonTypeColor: () => "var(--badge-lec)",
  getLessonTypeLabel: (value?: string | null) => `Type:${value ?? "unknown"}`,
}

describe("DayColumn contracts", () => {
  it("forwards compact, index stagger, lesson type color, and label to LessonCard", () => {
    const i18n = createI18nInstance("en")
    const { rerender } = render(
      <I18nextProvider i18n={i18n}>
        <DayColumn {...baseProps} compact={false} />
      </I18nextProvider>
    )

    const firstCard = document.getElementById("lesson-card-l1")!
    const secondCard = document.getElementById("lesson-card-l2")!
    expect(firstCard.style.getPropertyValue("--sched-stagger-i")).toBe("0")
    expect(secondCard.style.getPropertyValue("--sched-stagger-i")).toBe("1")

    const firstBadge = within(firstCard).getByText("Type:lecture")
    expectInlineStyle(firstBadge, { background: "var(--badge-lec)" })
    expect(within(firstCard).getByText("Dr. Ivanova")).toBeInTheDocument()
    expect(within(firstCard).getByText("101")).toBeInTheDocument()
    expect(screen.getByRole("heading", { name: "Linear Algebra" })).toHaveClass(
      "text-sm",
      "line-clamp-2"
    )

    rerender(
      <I18nextProvider i18n={i18n}>
        <DayColumn {...baseProps} compact />
      </I18nextProvider>
    )

    expect(within(firstCard).queryByText("Dr. Ivanova")).not.toBeInTheDocument()
    expect(within(firstCard).queryByText("101")).not.toBeInTheDocument()
    expect(screen.getByRole("heading", { name: "Linear Algebra" })).toHaveClass(
      "text-xs",
      "line-clamp-1"
    )
  })
})
