import { useEffect, type ReactNode } from "react"
import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import i18next, { type BackendModule } from "i18next"
import { I18nextProvider, initReactI18next } from "react-i18next"
import { afterEach, describe, expect, it, vi } from "vitest"
import enCommon from "@/i18n/locales/en/common.json"
import enSchedule from "@/i18n/locales/en/schedule.json"

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)

import { LessonDetailsDialog } from "@/components/schedule/dialogs/LessonDetailsDialog"
import type { Lesson } from "@/components/schedule/scheduleUtils"
import { SchedulePageProvider, useSchedulePage } from "@/contexts/SchedulePageContext"

function createLazyI18n() {
  const bundles: Record<string, Record<string, Record<string, unknown>>> = {
    en: {
      schedule: enSchedule,
      common: enCommon,
    },
  }
  const backend: BackendModule = {
    type: "backend",
    init() {},
    read(language, namespace, callback) {
      const resource = bundles[language]?.[namespace]
      if (resource) {
        callback(null, resource)
      } else {
        callback(new Error(`Missing namespace ${language}/${namespace}`), false)
      }
    },
  }
  const instance = i18next.createInstance()
  void instance
    .use(backend)
    .use(initReactI18next)
    .init({
      lng: "en",
      fallbackLng: false,
      ns: [],
      defaultNS: false,
      interpolation: { escapeValue: false },
      react: { useSuspense: false },
      initAsync: false,
    })
  return instance
}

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

function ActiveDialogProbe() {
  const { activeDialog, selectedLesson } = useSchedulePage()
  return (
    <output aria-label="Dialog state">{`${activeDialog ?? "none"}:${selectedLesson?.id ?? "none"}`}</output>
  )
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe("LessonDetailsDialog", () => {
  it("renders accessible description and localized field labels with the real Dialog", () => {
    const i18n = createLazyI18n()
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
  })

  it("falls back to localized title and em-dash placeholders when optional metadata is empty", () => {
    const i18n = createLazyI18n()
    const sparseLesson: Lesson = {
      ...SAMPLE_LESSON,
      subject: "",
      room: "",
      teacher: "",
      lesson_type: "colloquium",
      lesson_type_display: "Colloquium",
    }

    render(
      <I18nextProvider i18n={i18n}>
        <SchedulePageProvider>
          <OpenDetailsOnMount lesson={sparseLesson}>
            <LessonDetailsDialog
              userRole="student"
              getLessonTypeColor={() => "rgb(99, 102, 241)"}
              getLessonTypeLabel={(type, display) => display ?? type ?? "Lesson"}
            />
          </OpenDetailsOnMount>
        </SchedulePageProvider>
      </I18nextProvider>
    )

    const dialog = screen.getByRole("dialog", { name: "Lesson details" })
    expect(dialog).toHaveAccessibleDescription("Colloquium, 09:00–10:30")
    expect(screen.getAllByText("—")).toHaveLength(2)
  })

  it("opens edit mode for the owning teacher and closes on Close button click", async () => {
    const user = userEvent.setup()
    const i18n = createLazyI18n()

    const { unmount } = render(
      <I18nextProvider i18n={i18n}>
        <SchedulePageProvider>
          <OpenDetailsOnMount lesson={SAMPLE_LESSON}>
            <LessonDetailsDialog
              userRole="teacher"
              userId="teacher-1"
              getLessonTypeColor={() => "rgb(99, 102, 241)"}
              getLessonTypeLabel={(type, display) => display ?? type ?? "Lesson"}
            />
            <ActiveDialogProbe />
          </OpenDetailsOnMount>
        </SchedulePageProvider>
      </I18nextProvider>
    )

    expect(screen.getByRole("status", { name: "Dialog state" })).toHaveTextContent(
      "details:lesson-1"
    )
    await user.click(screen.getByRole("button", { name: "Edit" }))
    expect(screen.getByRole("status", { name: "Dialog state" })).toHaveTextContent("edit:lesson-1")
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
    unmount()

    render(
      <I18nextProvider i18n={i18n}>
        <SchedulePageProvider>
          <OpenDetailsOnMount lesson={SAMPLE_LESSON}>
            <LessonDetailsDialog
              userRole="student"
              getLessonTypeColor={() => "rgb(99, 102, 241)"}
              getLessonTypeLabel={(type, display) => display ?? type ?? "Lesson"}
            />
            <ActiveDialogProbe />
          </OpenDetailsOnMount>
        </SchedulePageProvider>
      </I18nextProvider>
    )

    await user.click(screen.getByRole("button", { name: "Close" }))
    expect(screen.getByRole("status", { name: "Dialog state" })).toHaveTextContent("none:none")
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
  })
})
