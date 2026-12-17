import { render, screen } from "@testing-library/react"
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

    render(
      <I18nextProvider i18n={createEnglishI18n()}>
        <DayColumn
          {...makeBaseProps()}
          lessons={[lesson]}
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

    const addButton = screen.getByRole("button", { name: "Add lesson for Monday" })
    expect(addButton).toHaveAttribute("id", "add-lesson-monday")
  })

  it("enables drag-and-drop and keeps sortable geometry accurate on a mixed-ownership day", async () => {
    const nativeRect = HTMLElement.prototype.getBoundingClientRect
    const measure = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockImplementation(function (this: HTMLElement) {
        if (this.firstElementChild?.getAttribute("aria-label") === "Drag lesson") {
          if (this.querySelector("#lesson-card-l1")) return new DOMRect(0, 0, 100, 20)
          if (this.querySelector("#lesson-card-l3")) return new DOMRect(0, 50, 100, 20)
        }
        return nativeRect.call(this)
      })

    try {
      const user = userEvent.setup()
      const onLessonReorder = vi.fn()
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
          subject: "Shared Lecture",
          start_time: "10:45",
          end_time: "12:15",
          creator_id: "teacher-2",
        }),
        makeLesson({
          id: "l3",
          subject: "Algorithms",
          start_time: "12:30",
          end_time: "14:00",
          creator_id: "teacher-1",
        }),
      ]

      render(
        <I18nextProvider i18n={createEnglishI18n()}>
          <DayColumn
            {...makeBaseProps()}
            lessons={lessons}
            userRole="teacher"
            userId="teacher-1"
            onLessonReorder={onLessonReorder}
          />
        </I18nextProvider>
      )

      const handles = screen.getAllByRole("button", { name: "Drag lesson" })
      expect(handles).toHaveLength(2)
      const [firstHandle, secondHandle] = handles
      if (!firstHandle || !secondHandle) {
        throw new Error("Expected two drag handles")
      }

      firstHandle.focus()
      await user.keyboard(" ")
      await user.keyboard("{ArrowDown}{ArrowDown}")
      await user.keyboard(" ")
      expect(onLessonReorder).toHaveBeenCalledExactlyOnceWith("l1", 2)
    } finally {
      measure.mockRestore()
    }
  })

  it("uses the latest lessons list and reorder callback after props update", async () => {
    const nativeRect = HTMLElement.prototype.getBoundingClientRect
    const measure = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockImplementation(function (this: HTMLElement) {
        if (this.firstElementChild?.getAttribute("aria-label") === "Drag lesson") {
          if (this.querySelector("#lesson-card-l1")) return new DOMRect(0, 0, 100, 20)
          if (this.querySelector("#lesson-card-l3")) return new DOMRect(0, 50, 100, 20)
        }
        return nativeRect.call(this)
      })

    try {
      const user = userEvent.setup()
      const firstReorder = vi.fn()
      const secondReorder = vi.fn()
      const i18n = createEnglishI18n()
      const l1 = makeLesson({ id: "l1", subject: "Linear Algebra", creator_id: "teacher-1" })
      const l2 = makeLesson({ id: "l2", subject: "Discrete Math", creator_id: "teacher-1" })
      const l3 = makeLesson({ id: "l3", subject: "Algorithms", creator_id: "teacher-1" })
      const baseProps = makeBaseProps()

      const { rerender } = render(
        <I18nextProvider i18n={i18n}>
          <DayColumn
            {...baseProps}
            lessons={[l1, l2]}
            userRole="admin"
            onLessonReorder={firstReorder}
          />
        </I18nextProvider>
      )

      rerender(
        <I18nextProvider i18n={i18n}>
          <DayColumn
            {...baseProps}
            lessons={[l1, l3]}
            userRole="admin"
            onLessonReorder={secondReorder}
          />
        </I18nextProvider>
      )

      const [firstHandle] = screen.getAllByRole("button", { name: "Drag lesson" })
      if (!firstHandle) {
        throw new Error("Expected first drag handle")
      }

      firstHandle.focus()
      await user.keyboard(" ")
      await user.keyboard("{ArrowDown}{ArrowDown}")
      await user.keyboard(" ")

      expect(secondReorder).toHaveBeenCalledExactlyOnceWith("l1", 1)
      expect(firstReorder).not.toHaveBeenCalled()
    } finally {
      measure.mockRestore()
    }
  })

  it("does not celebrate or schedule timers when dayComplete defaults to false, and clears the celebration timer on unmount", () => {
    vi.useFakeTimers()
    const i18n = createEnglishI18n()
    const lesson = makeLesson({ id: "l1", subject: "Linear Algebra" })
    const baseProps = makeBaseProps()

    const { rerender, unmount } = render(
      <I18nextProvider i18n={i18n}>
        <DayColumn {...baseProps} isToday lessons={[lesson]} userRole="student" />
      </I18nextProvider>
    )

    expect(screen.queryByRole("status")).not.toBeInTheDocument()
    expect(vi.getTimerCount()).toBe(0)

    rerender(
      <I18nextProvider i18n={i18n}>
        <DayColumn {...baseProps} isToday dayComplete lessons={[lesson]} userRole="student" />
      </I18nextProvider>
    )

    expect(screen.getByRole("status")).toHaveTextContent("Great day! All lessons complete")
    expect(vi.getTimerCount()).toBe(1)

    unmount()
    expect(vi.getTimerCount()).toBe(0)
  })
})
