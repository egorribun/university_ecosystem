import { fireEvent, render, screen } from "@testing-library/react"
import { I18nextProvider } from "react-i18next"
import { describe, expect, it, vi } from "vitest"
import enCommon from "@/i18n/locales/en/common.json"
import enSchedule from "@/i18n/locales/en/schedule.json"
import { createLazyI18n } from "@/tests/__tests__/lazyI18n.helper"

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)
vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => vi.fn(),
}))

import { ScheduleListView } from "@/components/schedule/ScheduleListView"
import { SchedulePageProvider } from "@/contexts/SchedulePageContext"
import type { Lesson } from "@/components/schedule/scheduleUtils"
import type { User } from "@/types/User"

const I18N_RESOURCES = {
  en: {
    schedule: enSchedule,
    common: enCommon,
  },
}

function makeLesson(overrides: Partial<Lesson> = {}): Lesson {
  return {
    id: "l1",
    weekday: "monday",
    parity: "both",
    start_time: "09:00",
    end_time: "10:30",
    subject: "Linear Algebra",
    teacher: "Dr. Ivanova",
    room: "A-101",
    lesson_type: "lecture",
    ...overrides,
  }
}

const adminUser: User = {
  id: "u1",
  email: "admin@university.edu",
  full_name: "Admin",
  is_active: true,
  role: "admin",
}

const baseProps = {
  schedule: [] as Lesson[],
  weekdayBackend: ["monday", "tuesday"],
  weekdayLabels: ["Monday", "Tuesday"],
  hasToday: true,
  todayIdx: 0,
  rawSchedule: [] as Lesson[],
  refresh: vi.fn(),
  user: adminUser,
  conflictedIds: new Set<string>(),
  isOnline: true,
  onDeleteLesson: vi.fn(),
  getLessonTypeColor: () => "#6366f1",
  getLessonTypeLabel: (type?: string | null) => type ?? "Lesson",
  currentLesson: null as Lesson | null,
  currentProgress: 0,
  notesMap: new Map<string, boolean>(),
}

describe("ScheduleListView behavior and translations", () => {
  it("loads schedule translations lazily, formats breaks, and marks only the current lesson", () => {
    const first = makeLesson({
      id: "l1",
      start_time: "09:00",
      end_time: "10:30",
      subject: "Linear Algebra",
    })
    const second = makeLesson({
      id: "l2",
      start_time: "10:45",
      end_time: "12:15",
      subject: "Discrete Math",
    })
    const i18n = createLazyI18n(I18N_RESOURCES)

    render(
      <I18nextProvider i18n={i18n}>
        <SchedulePageProvider>
          <ScheduleListView
            {...baseProps}
            schedule={[first, second]}
            rawSchedule={[first, second]}
            currentLesson={second}
            currentProgress={50}
          />
        </SchedulePageProvider>
      </I18nextProvider>
    )

    expect(screen.getByText("Today")).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Add lesson for Monday" })).toBeInTheDocument()
    expect(screen.getByText("Break — 15 min")).toBeInTheDocument()
    expect(screen.getByText("No lessons for this day")).toBeInTheDocument()

    const firstCard = screen.getByRole("heading", { name: "Linear Algebra" }).parentElement!
    const secondCard = screen.getByRole("heading", { name: "Discrete Math" }).parentElement!
    expect(firstCard).not.toHaveAttribute("aria-current")
    expect(secondCard).toHaveAttribute("aria-current", "time")
  })

  it("recomputes grouped lessons when schedule props update", () => {
    const mondayFirst = makeLesson({
      id: "m1",
      weekday: "monday",
      subject: "Linear Algebra",
    })
    const mondaySecond = makeLesson({
      id: "m2",
      weekday: "monday",
      start_time: "10:45",
      end_time: "12:15",
      subject: "Physics",
    })
    const tuesdayLesson = makeLesson({
      id: "t1",
      weekday: "tuesday",
      subject: "Calculus",
    })
    const i18n = createLazyI18n(I18N_RESOURCES)

    const { rerender } = render(
      <I18nextProvider i18n={i18n}>
        <SchedulePageProvider>
          <ScheduleListView
            {...baseProps}
            schedule={[mondayFirst, tuesdayLesson]}
            rawSchedule={[mondayFirst, tuesdayLesson]}
          />
        </SchedulePageProvider>
      </I18nextProvider>
    )

    expect(screen.getByRole("heading", { name: "Linear Algebra" })).toBeInTheDocument()
    expect(screen.getByRole("heading", { name: "Calculus" })).toBeInTheDocument()
    expect(screen.queryByRole("heading", { name: "Physics" })).not.toBeInTheDocument()

    rerender(
      <I18nextProvider i18n={i18n}>
        <SchedulePageProvider>
          <ScheduleListView
            {...baseProps}
            schedule={[mondayFirst, mondaySecond, tuesdayLesson]}
            rawSchedule={[mondayFirst, mondaySecond, tuesdayLesson]}
          />
        </SchedulePageProvider>
      </I18nextProvider>
    )

    expect(screen.getByRole("heading", { name: "Physics" })).toBeInTheDocument()
    expect(screen.getByRole("heading", { name: "Calculus" })).toBeInTheDocument()
  })

  it("shows the empty filtered state instead of offline fallback when cached rawSchedule exists", () => {
    const cached = makeLesson()
    const i18n = createLazyI18n(I18N_RESOURCES)

    render(
      <I18nextProvider i18n={i18n}>
        <SchedulePageProvider>
          <ScheduleListView {...baseProps} isOnline={false} schedule={[]} rawSchedule={[cached]} />
        </SchedulePageProvider>
      </I18nextProvider>
    )

    expect(screen.getByText("No lessons this week")).toBeInTheDocument()
    expect(screen.getByText("Select a group to view schedule")).toBeInTheDocument()
  })

  it("uses fallback translations when optional schedule keys are missing", () => {
    const partialSchedule = {
      table: { noLessons: "No lessons scheduled" },
      empty: { selectGroup: "Select a group to view schedule" },
      mobile: { noLessons: "No lessons for this day" },
      break: "Break — {{minutes}} min",
      lesson: { conflict: "Schedule conflict", details: "View details" },
      aria: { deleteLesson: "Delete lesson" },
      notes: { hasNote: "Has a note" },
    }
    const i18n = createLazyI18n({
      en: {
        schedule: partialSchedule,
        common: enCommon,
      },
    })

    const { rerender } = render(
      <I18nextProvider i18n={i18n}>
        <SchedulePageProvider>
          <ScheduleListView {...baseProps} schedule={[]} rawSchedule={[]} />
        </SchedulePageProvider>
      </I18nextProvider>
    )

    expect(screen.getByText("No lessons scheduled")).toBeInTheDocument()

    const mondayLesson = makeLesson()
    rerender(
      <I18nextProvider i18n={i18n}>
        <SchedulePageProvider>
          <ScheduleListView {...baseProps} schedule={[mondayLesson]} rawSchedule={[mondayLesson]} />
        </SchedulePageProvider>
      </I18nextProvider>
    )

    expect(screen.getByRole("button", { name: "Add lesson for Monday" })).toBeInTheDocument()
  })

  it("deletes the targeted second lesson, hides today badge when hasToday is false, and skips breaks on overlapping lessons", () => {
    const onDeleteLesson = vi.fn()
    const i18n = createLazyI18n(I18N_RESOURCES)
    const first = makeLesson({
      id: "l-first",
      subject: "First Lesson",
      start_time: "09:00",
      end_time: "10:30",
    })
    const overlapping = makeLesson({
      id: "l-second",
      subject: "Overlapping Lesson",
      start_time: "10:00",
      end_time: "11:30",
    })

    const { rerender } = render(
      <I18nextProvider i18n={i18n}>
        <SchedulePageProvider>
          <ScheduleListView
            {...baseProps}
            hasToday={false}
            todayIdx={0}
            schedule={[first, overlapping]}
            rawSchedule={[first, overlapping]}
            onDeleteLesson={onDeleteLesson}
          />
        </SchedulePageProvider>
      </I18nextProvider>
    )

    expect(screen.queryByText(enSchedule.toolbar.today)).not.toBeInTheDocument()
    expect(screen.queryByText(/Break/i)).not.toBeInTheDocument()

    const deleteButtons = screen.getAllByRole("button", { name: enSchedule.aria.deleteLesson })
    expect(deleteButtons).toHaveLength(2)
    fireEvent.click(deleteButtons[1]!)
    expect(onDeleteLesson).toHaveBeenCalledWith("l-second")

    const separated = makeLesson({
      id: "l-third",
      subject: "Afternoon Lesson",
      start_time: "10:45",
      end_time: "12:15",
    })
    rerender(
      <I18nextProvider i18n={i18n}>
        <SchedulePageProvider>
          <ScheduleListView
            {...baseProps}
            hasToday
            todayIdx={0}
            schedule={[first, separated]}
            rawSchedule={[first, separated]}
            onDeleteLesson={onDeleteLesson}
          />
        </SchedulePageProvider>
      </I18nextProvider>
    )

    expect(screen.getByText(enSchedule.toolbar.today)).toBeInTheDocument()
    expect(screen.getByText("Break — 15 min")).toBeInTheDocument()
  })
})
