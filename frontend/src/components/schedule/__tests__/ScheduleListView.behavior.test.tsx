import { render, screen } from "@testing-library/react"
import i18next, { type BackendModule } from "i18next"
import { I18nextProvider, initReactI18next } from "react-i18next"
import { describe, expect, it, vi } from "vitest"
import enCommon from "@/i18n/locales/en/common.json"
import enSchedule from "@/i18n/locales/en/schedule.json"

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

function createLazyI18n(
  scheduleBundle: Record<string, unknown> = enSchedule,
  requestedNamespaces: string[] = []
) {
  const bundles: Record<string, Record<string, Record<string, unknown>>> = {
    en: {
      schedule: scheduleBundle,
      common: enCommon as Record<string, unknown>,
    },
  }
  const backend: BackendModule = {
    type: "backend",
    init() {},
    read(language, namespace, callback) {
      requestedNamespaces.push(namespace)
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
    const requestedNamespaces: string[] = []
    const i18n = createLazyI18n(enSchedule, requestedNamespaces)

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

    expect(requestedNamespaces).toContain("schedule")
    expect(requestedNamespaces).not.toContain("")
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
    const i18n = createLazyI18n()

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
    const i18n = createLazyI18n()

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
    const i18n = createLazyI18n(partialSchedule)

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

    const mondayHeading = screen.getByRole("heading", { name: "Monday" })
    const todayBadge = mondayHeading.nextElementSibling
    expect(todayBadge).not.toBeNull()
    expect(todayBadge?.textContent).toBe("")
    expect(screen.getByRole("button", { name: "Add lesson for Monday" })).toBeInTheDocument()
  })
})
