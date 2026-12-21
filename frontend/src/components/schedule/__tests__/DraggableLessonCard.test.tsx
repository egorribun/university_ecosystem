import { DndContext } from "@dnd-kit/core"
import { SortableContext, verticalListSortingStrategy } from "@dnd-kit/sortable"
import { render, screen } from "@testing-library/react"
import { I18nextProvider } from "react-i18next"
import { describe, expect, it, vi } from "vitest"
import { createLazyI18n } from "@/tests/helpers/lazyI18n"
import type { LessonCardProps } from "@/components/schedule/LessonCard"
import type { Lesson } from "@/components/schedule/scheduleUtils"
import enSchedule from "@/i18n/locales/en/schedule.json"

vi.mock("@/components/schedule/LessonCard", () => ({
  LessonCard: ({ lesson }: LessonCardProps) => <div>{lesson.subject}</div>,
}))

import { DraggableLessonCard } from "@/components/schedule/DraggableLessonCard"

const lesson: Lesson = {
  id: "l1",
  weekday: "monday",
  parity: "both",
  start_time: "09:00",
  end_time: "10:30",
  subject: "Linear Algebra",
  teacher: "Dr. Ivanova",
  room: "101",
  lesson_type: "lecture",
}

describe("DraggableLessonCard translations", () => {
  it("loads the schedule namespace to label the drag handle when dragging is enabled", () => {
    const i18n = createLazyI18n({ schedule: enSchedule }, { defaultNS: "common" })

    render(
      <I18nextProvider i18n={i18n}>
        <DndContext>
          <SortableContext items={[lesson.id]} strategy={verticalListSortingStrategy}>
            <DraggableLessonCard
              dragId={lesson.id}
              dragEnabled
              lesson={lesson}
              isConflict={false}
              onDelete={vi.fn()}
              getLessonTypeColor={() => "#6366f1"}
              getLessonTypeLabel={() => "Lecture"}
            />
          </SortableContext>
        </DndContext>
      </I18nextProvider>
    )

    expect(screen.getByRole("button", { name: "Drag lesson" })).toBeInTheDocument()
    expect(screen.getByText("Linear Algebra")).toBeInTheDocument()
  })
})
