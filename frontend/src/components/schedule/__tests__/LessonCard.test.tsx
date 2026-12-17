import { fireEvent, render, screen } from "@testing-library/react"
import { I18nextProvider } from "react-i18next"
import { describe, expect, it, vi } from "vitest"
import { createOnDemandI18n } from "@/components/__tests__/onDemandI18n"
import { LessonCard } from "@/components/schedule/LessonCard"
import type { Lesson } from "@/components/schedule/scheduleUtils"
import enSchedule from "@/i18n/locales/en/schedule.json"

function makeLesson(overrides: Partial<Lesson> = {}): Lesson {
  return {
    id: "lesson-1",
    weekday: "monday",
    parity: "both",
    start_time: "09:00",
    end_time: "10:30",
    subject: "Linear Algebra",
    teacher: "Dr. Ivanova",
    room: "101",
    lesson_type: "lecture",
    ...overrides,
  }
}

describe("LessonCard", () => {
  it("omits the note indicator by default on a full card", () => {
    render(
      <LessonCard
        lesson={makeLesson()}
        isConflict={false}
        onDelete={vi.fn()}
        getLessonTypeColor={() => "#6366f1"}
        getLessonTypeLabel={(value) => value ?? "Lesson"}
      />
    )

    expect(screen.queryByTitle("Has a note")).not.toBeInTheDocument()
  })

  it("loads the schedule translation namespace on demand when rendering localized labels", () => {
    const instance = createOnDemandI18n({ schedule: enSchedule })
    render(
      <I18nextProvider i18n={instance}>
        <LessonCard
          lesson={makeLesson()}
          isConflict
          canEdit
          onDelete={vi.fn()}
          getLessonTypeColor={() => "#6366f1"}
          getLessonTypeLabel={(value) => value ?? "Lesson"}
        />
      </I18nextProvider>
    )

    expect(screen.getByText("Schedule conflict")).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Delete lesson" })).toBeInTheDocument()
  })

  it("prevents default browser behavior on Enter and Space when opening a card", () => {
    const onOpen = vi.fn()
    render(
      <LessonCard
        lesson={makeLesson()}
        isConflict={false}
        onDelete={vi.fn()}
        onOpen={onOpen}
        getLessonTypeColor={() => "#6366f1"}
        getLessonTypeLabel={(value) => value ?? "Lesson"}
      />
    )

    const card = screen.getByRole("button", { name: /Linear Algebra/ })
    expect(fireEvent.keyDown(card, { key: " " })).toBe(false)
    expect(fireEvent.keyDown(card, { key: "Enter" })).toBe(false)
    expect(fireEvent.keyDown(card, { key: "Escape" })).toBe(true)
    expect(onOpen).toHaveBeenCalledTimes(2)
  })

  it("omits teacher markup and icon when a lesson has no teacher", () => {
    render(
      <LessonCard
        lesson={makeLesson({ teacher: null, room: null })}
        isConflict={false}
        compact={false}
        hasNote={false}
        onDelete={vi.fn()}
        getLessonTypeColor={() => "#6366f1"}
        getLessonTypeLabel={(value) => value ?? "Lesson"}
      />
    )

    const detailsRow = screen.getByRole("heading", { name: "Linear Algebra" }).nextElementSibling
    expect(detailsRow).not.toBeNull()
    expect(detailsRow).toBeEmptyDOMElement()
  })
})
