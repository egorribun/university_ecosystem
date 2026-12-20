import { useEffect, type ReactNode } from "react"
import { fireEvent, render, screen } from "@testing-library/react"
import { I18nextProvider } from "react-i18next"
import { afterEach, describe, expect, it, vi } from "vitest"
import enCommon from "@/i18n/locales/en/common.json"
import enSchedule from "@/i18n/locales/en/schedule.json"
import { createLazyI18n } from "@/tests/__tests__/lazyI18n.helper"

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)

import { LessonDetailsDialog } from "@/components/schedule/dialogs/LessonDetailsDialog"
import type { Lesson } from "@/components/schedule/scheduleUtils"
import { SchedulePageProvider, useSchedulePage } from "@/contexts/SchedulePageContext"

const SAMPLE_LESSON: Lesson = {
  id: "lesson-1",
  weekday: "monday",
  parity: "both",
  start_time: "2026-01-15T09:00:00Z",
  end_time: "2026-01-15T10:30:00Z",
  subject: "Algorithms",
  teacher: "Ada Lovelace",
  room: "A-101",
  lesson_type: "lecture",
  lesson_type_display: "Lecture",
  creator_id: "teacher-1",
}

function OpenDetailsOnMount({ lesson, children }: { lesson: Lesson; children: ReactNode }) {
  const { openDialog } = useSchedulePage()
  useEffect(() => {
    openDialog("details", lesson)
  }, [openDialog, lesson])
  return <>{children}</>
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe("LessonDetailsDialog", () => {
  it("renders accessible description and localized field labels with the real Dialog", () => {
    const i18n = createLazyI18n({
      en: {
        schedule: enSchedule,
        common: enCommon,
      },
    })
    render(
      <I18nextProvider i18n={i18n}>
        <SchedulePageProvider>
          <OpenDetailsOnMount lesson={SAMPLE_LESSON}>
            <LessonDetailsDialog
              userRole="student"
              userId="student-1"
              getLessonTypeColor={() => "rgb(99, 102, 241)"}
              getLessonTypeLabel={(type, display) => display ?? type ?? "Lesson"}
            />
          </OpenDetailsOnMount>
        </SchedulePageProvider>
      </I18nextProvider>
    )

    const dialog = screen.getByRole("dialog", { name: "Algorithms" })
    expect(dialog).toHaveAccessibleDescription("Lecture, 09:00–10:30")
    expect(screen.getByText("Type:")).toBeInTheDocument()
    expect(screen.getByText("Time:")).toBeInTheDocument()
    expect(screen.getByText("Room:")).toBeInTheDocument()
    expect(screen.getByText("Teacher:")).toBeInTheDocument()
    expect(screen.getByText("Lecture")).toBeInTheDocument()
    expect(screen.getByText("09:00–10:30")).toBeInTheDocument()
    expect(screen.getByText("A-101")).toBeInTheDocument()
    expect(screen.getByText("Ada Lovelace")).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "Edit" })).not.toBeInTheDocument()

    fireEvent.keyDown(document, { key: "Escape" })
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
  })
})
