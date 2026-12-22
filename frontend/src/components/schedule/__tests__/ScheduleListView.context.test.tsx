import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { beforeEach, describe, expect, it, vi } from "vitest"

const page = vi.hoisted(() => ({
  current: { openDialog: vi.fn(), setAddDay: vi.fn() } as {
    openDialog: (dialog: string) => void
    setAddDay: (day: string) => void
  },
}))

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
vi.mock("@/contexts/SchedulePageContext", () => ({ useSchedulePage: () => page.current }))
vi.mock("@/components/schedule/LessonCard", () => ({
  // Each card renders the place it was given in the list's entrance stagger.
  LessonCard: ({ lesson, index }: { lesson: { id: string }; index: number }) => (
    <div data-testid={`card-${lesson.id}`} data-stagger={index} />
  ),
}))

import { ScheduleListView } from "@/components/schedule/ScheduleListView"
import type { Lesson } from "@/components/schedule/scheduleUtils"
import type { User } from "@/types/User"

const lesson = (id: string, weekday: string, start: string, end: string): Lesson => ({
  id,
  weekday,
  parity: "both",
  start_time: start,
  end_time: end,
  subject: `Subject ${id}`,
  teacher: "Teacher",
  room: "A-1",
  lesson_type: "lecture",
  group_id: "g1",
  creator_id: "teacher-1",
})

type Props = React.ComponentProps<typeof ScheduleListView>

const baseProps: Props = {
  schedule: [lesson("l1", "monday", "09:00", "10:30"), lesson("l2", "tuesday", "10:45", "12:15")],
  weekdayBackend: ["monday", "tuesday", "wednesday"],
  weekdayLabels: ["Monday", "Tuesday", "Wednesday"],
  hasToday: false,
  todayIdx: -1,
  rawSchedule: [],
  refresh: vi.fn(),
  user: { role: "admin" } as unknown as User,
  conflictedIds: new Set<string>(),
  isOnline: true,
  onDeleteLesson: vi.fn(),
  getLessonTypeColor: () => "#6366f1",
  getLessonTypeLabel: (value?: string | null) => value ?? "Lesson",
  currentLesson: null,
  currentProgress: 0,
  notesMap: new Map<string, boolean>(),
}

beforeEach(() => {
  page.current = { openDialog: vi.fn(), setAddDay: vi.fn() }
})

describe("ScheduleListView with changing page actions and schedule", () => {
  it("adds through the page actions of the latest render", async () => {
    const user = userEvent.setup()
    const first = page.current
    const { rerender } = render(<ScheduleListView {...baseProps} />)

    page.current = { openDialog: vi.fn(), setAddDay: vi.fn() }
    const latest = page.current
    rerender(<ScheduleListView {...baseProps} refresh={vi.fn()} />)
    await user.click(screen.getAllByRole("button", { name: "schedule:actions.addLesson" })[1]!)

    expect(latest.setAddDay).toHaveBeenCalledExactlyOnceWith("tuesday")
    expect(latest.openDialog).toHaveBeenCalledExactlyOnceWith("add")
    expect(first.setAddDay).not.toHaveBeenCalled()
    expect(first.openDialog).not.toHaveBeenCalled()
  })

  it("staggers the later days' cards behind a lesson added to an earlier day", () => {
    const cards = () =>
      screen.getAllByTestId(/^card-/).map(({ dataset }) => [dataset.testid, dataset.stagger])
    const { rerender } = render(<ScheduleListView {...baseProps} />)
    expect(cards()).toEqual([
      ["card-l1", "0"],
      ["card-l2", "1"],
    ])

    rerender(
      <ScheduleListView
        {...baseProps}
        schedule={[
          lesson("l1", "monday", "09:00", "10:30"),
          lesson("l3", "monday", "10:45", "12:15"),
          lesson("l2", "tuesday", "10:45", "12:15"),
        ]}
      />
    )

    expect(cards()).toEqual([
      ["card-l1", "0"],
      ["card-l3", "1"],
      ["card-l2", "2"],
    ])
  })
})
