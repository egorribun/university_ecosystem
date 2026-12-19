import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { describe, it, expect, vi, beforeEach } from "vitest"

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)
vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { language: "en", changeLanguage: () => Promise.resolve() },
  }),
}))
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => () => undefined }))

import { ScheduleListView } from "@/components/schedule/ScheduleListView"
import { SchedulePageProvider, useSchedulePage } from "@/contexts/SchedulePageContext"
import { useScheduleUIStore } from "@/stores/scheduleUIStore"
import type { Lesson } from "@/components/schedule/scheduleUtils"
import type { User } from "@/types/User"

const LESSONS: Lesson[] = [
  {
    id: "l1",
    weekday: "monday",
    parity: "both",
    start_time: "09:00",
    end_time: "10:30",
    subject: "Linear Algebra",
    teacher: "Dr. Ivanova",
    room: "ГУК-305",
    lesson_type: "lecture",
    group_id: "g1",
    creator_id: "teacher-1",
  },
  {
    id: "l2",
    weekday: "tuesday",
    parity: "both",
    start_time: "10:45",
    end_time: "12:15",
    subject: "Discrete Mathematics",
    teacher: "Prof. Petrov",
    room: "ЛК-201",
    lesson_type: "practice",
    group_id: "g1",
    creator_id: "teacher-1",
  },
]

type Props = React.ComponentProps<typeof ScheduleListView>

const baseProps: Props = {
  schedule: LESSONS,
  weekdayBackend: ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday"],
  weekdayLabels: ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"],
  hasToday: true,
  todayIdx: 0,
  rawSchedule: LESSONS,
  refresh: vi.fn(),
  user: null,
  conflictedIds: new Set<string>(),
  isOnline: true,
  onDeleteLesson: vi.fn(),
  getLessonTypeColor: () => "#6366f1",
  getLessonTypeLabel: (v?: string | null) => v ?? "Lesson",
  currentLesson: null,
  currentProgress: 0,
  notesMap: new Map<string, boolean>(),
}

function ContextProbe() {
  const { addDay, activeDialog } = useSchedulePage()
  return <div data-testid="schedule-context-probe">{`${addDay ?? ""}:${activeDialog ?? ""}`}</div>
}

function renderView(props: Props = baseProps, includeProbe = false) {
  return render(
    <SchedulePageProvider>
      <h1>Schedule</h1>
      <ScheduleListView {...props} />
      {includeProbe && <ContextProbe />}
    </SchedulePageProvider>
  )
}

beforeEach(() => {
  useScheduleUIStore.setState({ compactMode: false })
})

describe("ScheduleListView", () => {
  it("renders day headings and lesson subjects grouped by day", () => {
    renderView()
    expect(screen.getByRole("heading", { name: "Schedule", level: 1 })).toBeInTheDocument()
    expect(screen.getByRole("heading", { name: "Monday", level: 2 })).toBeInTheDocument()
    expect(screen.getByRole("heading", { name: "Tuesday", level: 2 })).toBeInTheDocument()
    expect(screen.getByText("Linear Algebra")).toBeInTheDocument()
    expect(screen.getByText("Discrete Mathematics")).toBeInTheDocument()
  })

  it("renders the empty state when there are no lessons", () => {
    renderView({ ...baseProps, schedule: [] })
    expect(screen.getByText("schedule:list.noLessons")).toBeInTheDocument()
  })

  it("renders an offline fallback when offline with no cached schedule", () => {
    renderView({ ...baseProps, schedule: [], rawSchedule: [], isOnline: false })
    expect(screen.queryByText("schedule:list.noLessons")).not.toBeInTheDocument()
  })

  it("wires the offline retry action to the schedule refresh callback", async () => {
    const user = userEvent.setup()
    const refresh = vi.fn()
    renderView({ ...baseProps, schedule: [], rawSchedule: [], isOnline: false, refresh })

    await user.click(screen.getByRole("button", { name: "offlineFallback.retry" }))
    expect(refresh).toHaveBeenCalledOnce()
  })

  it("keeps the regular empty state online even when there is no cached payload", () => {
    renderView({ ...baseProps, schedule: [], rawSchedule: [], isOnline: true })
    expect(screen.getByText("schedule:list.noLessons")).toBeInTheDocument()
    expect(screen.queryByText("schedule:offline.title")).not.toBeInTheDocument()
  })

  it("shows per-day empty states and exposes add actions only to editors", async () => {
    const user = userEvent.setup()
    const initial = renderView()

    expect(screen.getAllByText("schedule:mobile.noLessons")).toHaveLength(4)
    expect(screen.queryAllByRole("button", { name: "schedule:actions.addLesson" })).toHaveLength(0)
    initial.unmount()

    // A student (and an unauthenticated visitor) must not receive editor controls.
    const { unmount } = renderView({ ...baseProps, user: { role: "student" } as unknown as User })
    expect(screen.queryAllByRole("button", { name: "schedule:actions.addLesson" })).toHaveLength(0)
    unmount()

    renderView({ ...baseProps, user: { role: "admin" } as unknown as User }, true)
    const addButtons = screen.getAllByRole("button", { name: "schedule:actions.addLesson" })
    expect(addButtons).toHaveLength(baseProps.weekdayBackend.length)
    await user.click(addButtons[2]!)
    expect(screen.getByTestId("schedule-context-probe")).toHaveTextContent("wednesday:add")
  })

  it("marks only the selected weekday as today and preserves stable stagger indices", () => {
    const tuesday: Lesson = {
      ...LESSONS[1]!,
      id: "tuesday-second",
      weekday: "tuesday",
      start_time: "13:00",
      end_time: "14:00",
    }
    renderView({
      ...baseProps,
      schedule: [...LESSONS, tuesday],
      rawSchedule: [...LESSONS, tuesday],
    })

    const mondayHeader = screen.getByRole("heading", { name: "Monday" }).parentElement!
    const tuesdayHeader = screen.getByRole("heading", { name: "Tuesday" }).parentElement!
    expect(mondayHeader).toHaveClass("sched-today-header")
    expect(tuesdayHeader).not.toHaveClass("sched-today-header")
    expect(screen.getByText("schedule:toolbar.today")).toBeInTheDocument()

    expect(document.getElementById("lesson-card-l1")?.getAttribute("style")).toContain(
      "--sched-stagger-i: 0"
    )
    expect(document.getElementById("lesson-card-l2")?.getAttribute("style")).toContain(
      "--sched-stagger-i: 1"
    )
    expect(document.getElementById("lesson-card-tuesday-second")?.getAttribute("style")).toContain(
      "--sched-stagger-i: 2"
    )
  })

  it("tints the day title with the brand colour for today and keeps the others neutral", () => {
    renderView()

    const mondayTitle = screen.getByRole("heading", { name: "Monday", level: 2 })
    const tuesdayTitle = screen.getByRole("heading", { name: "Tuesday", level: 2 })
    expect(mondayTitle).toHaveClass("text-brand")
    expect(mondayTitle).not.toHaveClass("text-text-primary")
    expect(tuesdayTitle).toHaveClass("text-text-primary")
    expect(tuesdayTitle).not.toHaveClass("text-brand")
  })

  it("keeps every day title neutral when no day is today", () => {
    renderView({ ...baseProps, hasToday: false })

    for (const title of screen.getAllByRole("heading", { level: 2 })) {
      expect(title).toHaveClass("text-text-primary")
      expect(title).not.toHaveClass("text-brand")
    }
  })

  it("does not render a break connector when adjacent lessons touch", () => {
    const touching: Lesson[] = [
      { ...LESSONS[0]!, id: "touch-1", weekday: "monday", start_time: "09:00", end_time: "10:00" },
      { ...LESSONS[1]!, id: "touch-2", weekday: "monday", start_time: "10:00", end_time: "11:00" },
    ]
    renderView({ ...baseProps, schedule: touching, rawSchedule: touching })
    expect(screen.queryByText("schedule:break")).not.toBeInTheDocument()
  })

  it("renders breaks and lesson state indicators while wiring editor actions", async () => {
    const user = userEvent.setup()
    const onDeleteLesson = vi.fn()
    const sameDaySchedule = [LESSONS[0]!, { ...LESSONS[1]!, weekday: "monday" }]

    renderView(
      {
        ...baseProps,
        schedule: sameDaySchedule,
        rawSchedule: sameDaySchedule,
        weekdayLabels: [],
        user: { id: "teacher-1", role: "teacher" } as unknown as User,
        conflictedIds: new Set(["l1"]),
        currentLesson: sameDaySchedule[1]!,
        currentProgress: 42,
        notesMap: new Map([["l2", true]]),
        onDeleteLesson,
      },
      true
    )

    expect(screen.getByText("schedule:break")).toBeInTheDocument()
    expect(screen.getByText("schedule:lesson.conflict")).toBeInTheDocument()
    expect(screen.getByTitle("schedule:notes.hasNote")).toBeInTheDocument()

    const currentCard = document.getElementById("lesson-card-l2")
    expect(currentCard).toHaveAttribute("aria-current", "time")
    expect(currentCard?.getAttribute("style")).toContain("--sched-progress: 42")

    await user.click(screen.getAllByRole("button", { name: "schedule:actions.addLesson" })[0]!)
    expect(screen.getByTestId("schedule-context-probe")).toHaveTextContent("monday:add")

    await user.click(screen.getAllByRole("button", { name: "schedule:aria.deleteLesson" })[0]!)
    expect(onDeleteLesson).toHaveBeenCalledWith("l1")
  })

  it("offers delete only on the lessons the viewer may change", () => {
    const mixed = [LESSONS[0]!, { ...LESSONS[1]!, creator_id: "teacher-2" }]
    const props = { ...baseProps, schedule: mixed, rawSchedule: mixed }

    const { unmount } = renderView(
      { ...props, user: { id: "teacher-1", role: "teacher" } as unknown as User },
      true
    )
    expect(document.getElementById("delete-lesson-l1")).toBeInTheDocument()
    expect(document.getElementById("delete-lesson-l2")).not.toBeInTheDocument()
    // The teacher may still add a lesson of their own to any day.
    expect(
      screen.getAllByRole("button", { name: "schedule:actions.addLesson" }).length
    ).toBeGreaterThan(0)
    unmount()

    renderView({ ...props, user: { id: "admin-1", role: "admin" } as unknown as User }, true)
    expect(document.getElementById("delete-lesson-l1")).toBeInTheDocument()
    expect(document.getElementById("delete-lesson-l2")).toBeInTheDocument()
  })

  it("defaults current progress to zero when the current lesson has no progress", () => {
    renderView({
      ...baseProps,
      currentLesson: LESSONS[0]!,
      // The hook's runtime data can transiently omit progress even though its public type is numeric.
      currentProgress: undefined as unknown as number,
    })

    expect(document.getElementById("lesson-card-l1")).toHaveAttribute("aria-current", "time")
    expect(document.getElementById("lesson-card-l1")?.getAttribute("style")).toContain(
      "--sched-progress: 0"
    )
  })
})
