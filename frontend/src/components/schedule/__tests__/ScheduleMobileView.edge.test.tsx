import { type ComponentProps } from "react"
import { act, fireEvent, render, screen } from "@testing-library/react"
import { I18nextProvider } from "react-i18next"
import { afterEach, describe, expect, it, vi } from "vitest"
import enSchedule from "@/i18n/locales/en/schedule.json"
import { createLazyI18n } from "@/tests/__tests__/lazyI18n.helper"

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)

import { ScheduleMobileView } from "@/components/schedule/ScheduleMobileView"
import { SchedulePageProvider } from "@/contexts/SchedulePageContext"
import { useScheduleUIStore } from "@/stores/scheduleUIStore"
import type { Lesson } from "@/components/schedule/scheduleUtils"
import type { User } from "@/types/User"

type Props = ComponentProps<typeof ScheduleMobileView>

const I18N_RESOURCES = {
  en: { schedule: enSchedule },
}

function makeUser(id: string, role: User["role"]): User {
  return {
    id,
    email: `${id}@university.edu`,
    full_name: `User ${id}`,
    is_active: true,
    role,
  }
}

const LESSONS: Lesson[] = [
  {
    id: "l1",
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
  user: null,
  conflictedIds: new Set<string>(),
  isOnline: true,
  onDeleteLesson: vi.fn(),
  getLessonTypeColor: () => "#6366f1",
  getLessonTypeLabel: (value?: string | null) => value ?? "Lesson",
  currentLesson: null,
  currentProgress: 0,
  notesMap: new Map<string, boolean>(),
}

afterEach(() => {
  act(() => useScheduleUIStore.setState({ weekOffset: 0, hiddenWeekdays: [] }))
  vi.restoreAllMocks()
})

describe("ScheduleMobileView edge behaviors", () => {
  it("loads schedule translations lazily for the tablist label and all-hidden status", () => {
    const i18n = createLazyI18n(I18N_RESOURCES)
    render(
      <I18nextProvider i18n={i18n}>
        <SchedulePageProvider>
          <ScheduleMobileView {...baseProps} />
        </SchedulePageProvider>
      </I18nextProvider>
    )

    expect(screen.getByRole("tablist", { name: "Schedule" })).toBeInTheDocument()

    act(() => useScheduleUIStore.getState().setHiddenWeekdays([0, 1, 2]))
    expect(screen.getByRole("status")).toHaveTextContent(
      "All lessons are hidden by current filters"
    )
  })

  it("prevents teachers from deleting another creator's lesson while allowing admins", () => {
    const i18n = createLazyI18n(I18N_RESOURCES)
    const foreignLesson: Lesson = {
      ...LESSONS[0]!,
      id: "l-foreign",
      creator_id: "teacher-owner",
    }

    const { rerender } = render(
      <I18nextProvider i18n={i18n}>
        <SchedulePageProvider>
          <ScheduleMobileView
            {...baseProps}
            schedule={[foreignLesson]}
            rawSchedule={[foreignLesson]}
            user={makeUser("teacher-other", "teacher")}
          />
        </SchedulePageProvider>
      </I18nextProvider>
    )

    expect(screen.queryByRole("button", { name: /Delete lesson/i })).not.toBeInTheDocument()

    rerender(
      <I18nextProvider i18n={i18n}>
        <SchedulePageProvider>
          <ScheduleMobileView
            {...baseProps}
            schedule={[foreignLesson]}
            rawSchedule={[foreignLesson]}
            user={makeUser("admin-1", "admin")}
          />
        </SchedulePageProvider>
      </I18nextProvider>
    )

    expect(screen.getByRole("button", { name: /Delete lesson/i })).toBeInTheDocument()
  })

  it("selects the first weekday on initial mount when hasToday is false even if todayIdx is non-negative", () => {
    const i18n = createLazyI18n(I18N_RESOURCES)
    render(
      <I18nextProvider i18n={i18n}>
        <SchedulePageProvider>
          <ScheduleMobileView {...baseProps} hasToday={false} todayIdx={2} />
        </SchedulePageProvider>
      </I18nextProvider>
    )

    expect(screen.getByRole("tab", { name: /Mon/ })).toHaveAttribute("aria-selected", "true")
    expect(screen.getByRole("tab", { name: /Wed/ })).toHaveAttribute("aria-selected", "false")
  })

  it("ignores arrow key presses on the tablist when focus is outside day tabs", () => {
    const i18n = createLazyI18n(I18N_RESOURCES)
    render(
      <I18nextProvider i18n={i18n}>
        <SchedulePageProvider>
          <button type="button">Outside control</button>
          <ScheduleMobileView {...baseProps} />
        </SchedulePageProvider>
      </I18nextProvider>
    )

    const outside = screen.getByRole("button", { name: "Outside control" })
    outside.focus()
    fireEvent.keyDown(screen.getByRole("tablist"), { key: "ArrowRight" })

    expect(outside).toHaveFocus()
  })

  it("omits the filtered-empty status banner when weekdayBackend is empty", () => {
    const i18n = createLazyI18n(I18N_RESOURCES)
    render(
      <I18nextProvider i18n={i18n}>
        <SchedulePageProvider>
          <ScheduleMobileView
            {...baseProps}
            schedule={[]}
            rawSchedule={[]}
            weekdayBackend={[]}
            weekdayLabels={[]}
            weekdayShort={[]}
            hasToday={false}
            todayIdx={-1}
          />
        </SchedulePageProvider>
      </I18nextProvider>
    )

    expect(screen.queryByRole("tablist")).not.toBeInTheDocument()
    expect(screen.queryByRole("status")).not.toBeInTheDocument()
  })
})
