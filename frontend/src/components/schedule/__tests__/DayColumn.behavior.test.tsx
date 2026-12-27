import { act, render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { I18nextProvider } from "react-i18next"
import { afterEach, describe, expect, it, vi } from "vitest"
import { DayColumn } from "@/components/schedule/DayColumn"
import type { Lesson } from "@/components/schedule/scheduleUtils"
import { createI18nInstance } from "@/i18n/config"

const createEnglishI18n = () => createI18nInstance("en")

function makeLesson(overrides: Partial<Lesson> & Pick<Lesson, "id" | "subject">): Lesson {
  return {
    weekday: "monday",
    parity: "both",
    start_time: "09:00",
    end_time: "10:30",
    teacher: "Dr. Ivanova",
    room: "101",
    lesson_type: "lecture",
    group_id: "g1",
    ...overrides,
  }
}

function makeBaseProps() {
  return {
    day: "monday",
    label: "Monday",
    isToday: false,
    isOnline: true,
    hasSchedule: true,
    conflictedIds: new Set<string>(),
    notesMap: new Map<string, boolean>(),
    onAdd: vi.fn(),
    onLessonDelete: vi.fn(),
    onRetry: vi.fn(),
    getLessonTypeColor: () => "#6366f1",
    getLessonTypeLabel: (value?: string | null) => value ?? "Lesson",
  }
}

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe("DayColumn behavior", () => {
  it("renders exact break durations only when there is a positive gap between lessons", () => {
    const lessons = [
      makeLesson({ id: "l1", subject: "Linear Algebra", start_time: "09:00", end_time: "10:30" }),
      makeLesson({ id: "l2", subject: "Discrete Math", start_time: "10:30", end_time: "12:00" }),
      makeLesson({ id: "l3", subject: "Algorithms", start_time: "12:15", end_time: "13:45" }),
    ]

    render(
      <I18nextProvider i18n={createEnglishI18n()}>
        <DayColumn {...makeBaseProps()} lessons={lessons} userRole="student" />
      </I18nextProvider>
    )

    expect(screen.getByText("Break — 15 min")).toBeInTheDocument()
    expect(screen.queryByText("Break — 0 min")).not.toBeInTheDocument()
    expect(screen.getAllByText(/^Break —/)).toHaveLength(1)
  })

  it("renders visible details text, accessible label, and unique per-day add button id", async () => {
    const user = userEvent.setup()
    const onOpenLesson = vi.fn()
    const onAdd = vi.fn()
    const lesson = makeLesson({ id: "l1", subject: "Linear Algebra", creator_id: "teacher-1" })
    const untitledLesson = makeLesson({ id: "l2", subject: "", creator_id: "teacher-1" })

    render(
      <I18nextProvider i18n={createEnglishI18n()}>
        <DayColumn
          {...makeBaseProps()}
          lessons={[lesson, untitledLesson]}
          userRole="teacher"
          userId="teacher-1"
          onOpenLesson={onOpenLesson}
          onAdd={onAdd}
        />
      </I18nextProvider>
    )

    const detailsButton = screen.getByRole("button", { name: "View details: Linear Algebra" })
    expect(detailsButton).toHaveTextContent("View details")
    await user.click(detailsButton)
    expect(onOpenLesson).toHaveBeenCalledExactlyOnceWith(lesson)

    const fallbackDetailsButton = screen.getByRole("button", {
      name: "View details: Lesson details",
    })
    await user.click(fallbackDetailsButton)
    expect(onOpenLesson).toHaveBeenNthCalledWith(2, untitledLesson)

    const addButton = screen.getByRole("button", { name: "Add lesson for Monday" })
    expect(addButton).toBeInTheDocument()
  })

  it("does not celebrate when dayComplete defaults to false and hides the banner after 2000ms once complete", () => {
    vi.useFakeTimers()
    const i18n = createEnglishI18n()
    const lesson = makeLesson({ id: "l1", subject: "Linear Algebra" })
    const baseProps = makeBaseProps()

    const { rerender } = render(
      <I18nextProvider i18n={i18n}>
        <DayColumn {...baseProps} isToday lessons={[lesson]} userRole="student" />
      </I18nextProvider>
    )

    expect(screen.queryByRole("status")).not.toBeInTheDocument()

    rerender(
      <I18nextProvider i18n={i18n}>
        <DayColumn {...baseProps} isToday dayComplete lessons={[lesson]} userRole="student" />
      </I18nextProvider>
    )

    expect(screen.getByRole("status")).toHaveTextContent("Great day! All lessons complete")

    act(() => {
      vi.advanceTimersByTime(1999)
    })
    expect(screen.getByRole("status")).toBeInTheDocument()

    act(() => {
      vi.advanceTimersByTime(1)
    })
    expect(screen.queryByRole("status")).not.toBeInTheDocument()
  })

  it("does not render a drag handle for editable lessons", () => {
    const lessons = [
      makeLesson({
        id: "l1",
        subject: "Linear Algebra",
        start_time: "09:00",
        end_time: "10:30",
        creator_id: "teacher-1",
      }),
      makeLesson({
        id: "l2",
        subject: "Algorithms",
        start_time: "10:45",
        end_time: "12:15",
        creator_id: "teacher-1",
      }),
    ]

    render(
      <I18nextProvider i18n={createEnglishI18n()}>
        <DayColumn {...makeBaseProps()} lessons={lessons} userRole="teacher" userId="teacher-1" />
      </I18nextProvider>
    )

    expect(screen.getByText("Linear Algebra")).toBeInTheDocument()
    expect(screen.getByText("Algorithms")).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "Drag lesson" })).not.toBeInTheDocument()
  })
})
