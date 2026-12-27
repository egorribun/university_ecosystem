import { createElement, forwardRef, type ComponentProps, type ReactNode } from "react"
import { act, createEvent, fireEvent, render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { afterEach, describe, expect, it, vi } from "vitest"

const mockedDayColumn = vi.hoisted(() => vi.fn())
const mockedMotionDiv = vi.hoisted(() => vi.fn())
const motionPrefs = vi.hoisted(() => ({ reduced: true }))
const dayColumnOptions = vi.hoisted(() => ({ attachRef: false, renderControls: false }))

vi.mock("framer-motion", async () => {
  const base = (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
  const m = new Proxy(base.m, {
    get(target, key) {
      if (key === "div") {
        return function MockMotionDiv({
          children,
          initial,
          animate,
          transition,
        }: {
          children?: ReactNode
          initial?: unknown
          animate?: unknown
          transition?: unknown
        }) {
          mockedMotionDiv({ initial, animate, transition })
          return createElement("div", null, children)
        }
      }
      return Reflect.get(target, key)
    },
  })
  return { ...base, m }
})
vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { language: "en", changeLanguage: () => Promise.resolve() },
  }),
}))
vi.mock("@/hooks/useMediaQuery", () => ({ default: () => motionPrefs.reduced }))

type DayColumnStubProps = {
  day: string
  label: ReactNode
  lessons: Lesson[]
  isToday: boolean
  isOnline: boolean
  hasSchedule: boolean
  userRole?: User["role"]
  userId?: string
  conflictedIds: Set<string>
  compact: boolean
  currentLessonId?: string
  currentProgress: number
  dayComplete?: boolean
  notesMap: Map<string, boolean>
  onAdd: () => void
  onLessonDelete: (id: string) => void
  onOpenLesson: (lesson: Lesson) => void
  onRetry: () => void
}

vi.mock("@/components/schedule/DayColumn", () => ({
  DayColumn: forwardRef<HTMLElement, DayColumnStubProps>(function DayColumnStub(props, ref) {
    mockedDayColumn(props)
    const firstLesson = props.lessons[0]
    const controls = dayColumnOptions.renderControls
      ? [
          createElement("button", { key: "add", type: "button", onClick: props.onAdd }, "Add"),
          createElement(
            "button",
            {
              key: "delete",
              type: "button",
              onClick: () => props.onLessonDelete(firstLesson?.id ?? "none"),
            },
            "Delete"
          ),
          createElement(
            "button",
            {
              key: "open",
              type: "button",
              onClick: () => {
                if (firstLesson) props.onOpenLesson(firstLesson)
              },
            },
            "Open"
          ),
          createElement(
            "button",
            { key: "retry", type: "button", onClick: props.onRetry },
            "Retry"
          ),
        ]
      : null
    return createElement(
      "section",
      {
        ref: dayColumnOptions.attachRef ? ref : undefined,
        "data-testid": `stub-day-${props.day}`,
      },
      createElement("h2", null, props.label),
      controls
    )
  }),
}))

import { ScheduleMobileView } from "@/components/schedule/ScheduleMobileView"
import { SchedulePageProvider, useSchedulePage } from "@/contexts/SchedulePageContext"
import { useScheduleUIStore } from "@/stores/scheduleUIStore"
import { testUser } from "@/tests/mocks/handlers"
import type { Lesson } from "@/components/schedule/scheduleUtils"
import type { User } from "@/types/User"

type Props = ComponentProps<typeof ScheduleMobileView>

const LESSONS: Lesson[] = [
  {
    id: "monday-lesson",
    weekday: "monday",
    parity: "both",
    start_time: "09:00",
    end_time: "10:30",
    subject: "Linear Algebra",
  },
]

const baseProps: Props = {
  schedule: LESSONS,
  weekdayBackend: ["monday", "tuesday"],
  weekdayLabels: ["Monday", "Tuesday"],
  weekdayShort: ["Mon", "Tue"],
  hasToday: true,
  todayIdx: 0,
  getDayLabel: (day: string) => day,
  rawSchedule: LESSONS,
  refresh: vi.fn(),
  user: null as User | null,
  conflictedIds: new Set<string>(),
  isOnline: true,
  onDeleteLesson: vi.fn(),
  getLessonTypeColor: () => "#6366f1",
  getLessonTypeLabel: (value?: string | null) => value ?? "Lesson",
  currentLesson: null,
  currentProgress: 0,
  notesMap: new Map<string, boolean>(),
  todayComplete: true,
}

function ContextProbe() {
  const { addDay, activeDialog, selectedLesson } = useSchedulePage()
  return (
    <>
      <output aria-label="Dialog state">{`${addDay ?? ""}:${activeDialog ?? ""}`}</output>
      <output aria-label="Selected lesson">{selectedLesson?.id ?? ""}</output>
    </>
  )
}

function renderView(props: Props = baseProps) {
  return render(
    <SchedulePageProvider>
      <ScheduleMobileView {...props} />
    </SchedulePageProvider>
  )
}

function renderViewWithProbe(props: Props = baseProps) {
  return render(
    <SchedulePageProvider>
      <ScheduleMobileView {...props} />
      <ContextProbe />
    </SchedulePageProvider>
  )
}

afterEach(() => {
  mockedDayColumn.mockClear()
  mockedMotionDiv.mockClear()
  motionPrefs.reduced = true
  dayColumnOptions.attachRef = false
  dayColumnOptions.renderControls = false
  act(() => {
    useScheduleUIStore.setState({ weekOffset: 0, hiddenWeekdays: [], compactMode: false })
  })
})

describe("ScheduleMobileView mutation contracts", () => {
  it("passes completion only to today's active panel and keeps optional refs safe", async () => {
    const user = userEvent.setup()
    renderView()

    const firstCall = mockedDayColumn.mock.calls.at(-1)?.[0] as Record<string, unknown>
    expect(firstCall.day).toBe("monday")
    expect(firstCall.isToday).toBe(true)
    expect(firstCall.dayComplete).toBe(true)
    expect(screen.getByTestId("stub-day-monday")).toBeInTheDocument()

    // The stub deliberately does not attach the ref callback. Clicking the
    // active tab or switching tabs must still succeed because scrolling an
    // unmounted panel is optional.
    await expect(user.click(screen.getByRole("tab", { name: /Mon/ }))).resolves.toBeUndefined()
    await expect(user.click(screen.getByRole("tab", { name: /Tue/ }))).resolves.toBeUndefined()

    const secondCall = mockedDayColumn.mock.calls.at(-1)?.[0] as Record<string, unknown>
    expect(secondCall.day).toBe("tuesday")
    expect(secondCall.isToday).toBe(false)
    expect(secondCall.dayComplete).toBe(false)
  })

  it("does not mark a non-today panel complete when the completion flag is true", () => {
    renderView({ ...baseProps, hasToday: false, todayIdx: -1, todayComplete: true })

    const call = mockedDayColumn.mock.calls.at(-1)?.[0] as Record<string, unknown>
    expect(call.isToday).toBe(false)
    expect(call.dayComplete).toBe(false)
  })

  it.each([
    { reduced: true, behavior: "instant" },
    { reduced: false, behavior: "smooth" },
  ])(
    "scrolls the mounted day panel with $behavior behavior when clicking the already active tab",
    async ({ reduced, behavior }) => {
      const user = userEvent.setup()
      motionPrefs.reduced = reduced
      dayColumnOptions.attachRef = true
      const calls: Array<{ id: string; testId: string | null; arg: unknown }> = []
      const scrollSpy = vi
        .spyOn(HTMLElement.prototype, "scrollIntoView")
        .mockImplementation(function (this: HTMLElement, arg?: boolean | ScrollIntoViewOptions) {
          calls.push({ id: this.id, testId: this.getAttribute("data-testid"), arg })
        })

      try {
        renderView()
        calls.length = 0

        await user.click(screen.getByRole("tab", { name: /Mon/ }))

        expect(calls).toEqual([
          {
            id: "",
            testId: "stub-day-monday",
            arg: { behavior, block: "start" },
          },
        ])
      } finally {
        scrollSpy.mockRestore()
      }
    }
  )

  it.each([
    { reduced: true, behavior: "instant" },
    { reduced: false, behavior: "smooth" },
  ])(
    "scrolls both the new tab and newly mounted panel with $behavior behavior and clears pending scroll",
    async ({ reduced, behavior }) => {
      const user = userEvent.setup()
      motionPrefs.reduced = reduced
      dayColumnOptions.attachRef = true
      const calls: Array<{ id: string; testId: string | null; arg: unknown }> = []
      const scrollSpy = vi
        .spyOn(HTMLElement.prototype, "scrollIntoView")
        .mockImplementation(function (this: HTMLElement, arg?: boolean | ScrollIntoViewOptions) {
          calls.push({ id: this.id, testId: this.getAttribute("data-testid"), arg })
        })

      try {
        const { rerender } = renderView()
        calls.length = 0

        await user.click(screen.getByRole("tab", { name: /Tue/ }))

        expect(calls).toEqual([
          {
            id: "day-tab-tuesday",
            testId: null,
            arg: { behavior, block: "nearest", inline: "nearest" },
          },
          {
            id: "",
            testId: "stub-day-tuesday",
            arg: { behavior, block: "start" },
          },
        ])

        calls.length = 0
        rerender(
          <SchedulePageProvider>
            <ScheduleMobileView {...baseProps} weekdayBackend={[...baseProps.weekdayBackend]} />
          </SchedulePageProvider>
        )

        expect(calls).toEqual([
          {
            id: "day-tab-tuesday",
            testId: null,
            arg: { behavior, block: "nearest", inline: "nearest" },
          },
        ])
      } finally {
        scrollSpy.mockRestore()
      }
    }
  )

  it("wraps ArrowLeft and ArrowRight across visible tabs, prevents default, and ignores other keys", () => {
    useScheduleUIStore.setState({ hiddenWeekdays: [1] })
    renderView({
      ...baseProps,
      weekdayBackend: ["monday", "tuesday", "wednesday", "thursday"],
      weekdayLabels: ["Monday", "Tuesday", "Wednesday", "Thursday"],
      weekdayShort: ["Mon", "Tue", "Wed", "Thu"],
    })

    const monTab = screen.getByRole("tab", { name: /Mon/ })
    const thuTab = screen.getByRole("tab", { name: /Thu/ })
    const wedTab = screen.getByRole("tab", { name: /Wed/ })
    monTab.focus()

    const downEvent = createEvent.keyDown(monTab, { key: "ArrowDown", cancelable: true })
    fireEvent(monTab, downEvent)
    expect(downEvent.defaultPrevented).toBe(false)
    expect(monTab).toHaveFocus()
    expect(screen.getByTestId("stub-day-monday")).toBeInTheDocument()

    const tabKeyEvent = createEvent.keyDown(monTab, { key: "Tab", cancelable: true })
    fireEvent(monTab, tabKeyEvent)
    expect(tabKeyEvent.defaultPrevented).toBe(false)
    expect(monTab).toHaveFocus()

    const leftEvent = createEvent.keyDown(monTab, { key: "ArrowLeft", cancelable: true })
    fireEvent(monTab, leftEvent)
    expect(leftEvent.defaultPrevented).toBe(true)
    expect(thuTab).toHaveFocus()
    expect(screen.getByTestId("stub-day-thursday")).toBeInTheDocument()

    const rightEvent = createEvent.keyDown(thuTab, { key: "ArrowRight", cancelable: true })
    fireEvent(thuTab, rightEvent)
    expect(rightEvent.defaultPrevented).toBe(true)
    expect(monTab).toHaveFocus()
    expect(screen.getByTestId("stub-day-monday")).toBeInTheDocument()

    const skipHiddenRight = createEvent.keyDown(monTab, { key: "ArrowRight", cancelable: true })
    fireEvent(monTab, skipHiddenRight)
    expect(skipHiddenRight.defaultPrevented).toBe(true)
    expect(wedTab).toHaveFocus()
    expect(screen.getByTestId("stub-day-wednesday")).toBeInTheDocument()
  })

  it("falls back to getDayLabel for missing weekdayShort entries and weekdayBackend for missing weekdayLabels", async () => {
    const user = userEvent.setup()
    renderView({
      ...baseProps,
      weekdayShort: ["M"],
      weekdayLabels: ["Monday Full"],
      getDayLabel: (day) => `fallback-${day}`,
    })

    expect(screen.getByRole("tab", { name: /M/ })).toBeInTheDocument()
    expect(screen.getByRole("tab", { name: /fallback-tuesday/ })).toBeInTheDocument()
    expect(screen.getByRole("heading", { level: 2, name: "Monday Full" })).toBeInTheDocument()

    await user.click(screen.getByRole("tab", { name: /fallback-tuesday/ }))
    expect(screen.getByRole("heading", { level: 2, name: "tuesday" })).toBeInTheDocument()
  })

  it("omits aria-labelledby on hidden inactive tabpanels for filtered weekdays", () => {
    useScheduleUIStore.setState({ hiddenWeekdays: [1] })
    renderView({
      ...baseProps,
      weekdayBackend: ["monday", "tuesday", "wednesday"],
      weekdayLabels: ["Monday", "Tuesday", "Wednesday"],
      weekdayShort: ["Mon", "Tue", "Wed"],
    })

    const hiddenPanel = document.getElementById("day-panel-tuesday")
    const visibleInactivePanel = document.getElementById("day-panel-wednesday")

    expect(hiddenPanel).toHaveAttribute("hidden")
    expect(hiddenPanel).not.toHaveAttribute("aria-labelledby")
    expect(visibleInactivePanel).toHaveAttribute("hidden")
    expect(visibleInactivePanel).toHaveAttribute("aria-labelledby", "day-tab-wednesday")
  })

  it("wires DayColumn callbacks and forwards schedule, user, conflict, and progress props", async () => {
    const user = userEvent.setup()
    const onDeleteLesson = vi.fn()
    const refresh = vi.fn()
    const conflictedIds = new Set(["monday-lesson"])
    const notesMap = new Map([["monday-lesson", true]])
    const teacher: User = { ...testUser, id: "teacher-1", role: "teacher" }
    dayColumnOptions.renderControls = true
    useScheduleUIStore.setState({ compactMode: true })

    renderViewWithProbe({
      ...baseProps,
      user: teacher,
      isOnline: false,
      rawSchedule: [],
      conflictedIds,
      notesMap,
      currentLesson: LESSONS[0]!,
      currentProgress: 55,
      onDeleteLesson,
      refresh,
    })

    const forwarded = mockedDayColumn.mock.calls.at(-1)?.[0]
    expect(forwarded).toMatchObject({
      day: "monday",
      isOnline: false,
      hasSchedule: false,
      userRole: "teacher",
      userId: "teacher-1",
      conflictedIds,
      compact: true,
      currentLessonId: "monday-lesson",
      currentProgress: 55,
      notesMap,
    })

    await user.click(screen.getByRole("button", { name: "Add" }))
    expect(screen.getByLabelText("Dialog state")).toHaveTextContent("monday:add")

    await user.click(screen.getByRole("button", { name: "Open" }))
    expect(screen.getByLabelText("Dialog state")).toHaveTextContent("monday:details")
    expect(screen.getByLabelText("Selected lesson")).toHaveTextContent("monday-lesson")

    await user.click(screen.getByRole("button", { name: "Delete" }))
    expect(onDeleteLesson).toHaveBeenCalledExactlyOnceWith("monday-lesson")

    await user.click(screen.getByRole("button", { name: "Retry" }))
    expect(refresh).toHaveBeenCalledOnce()

    await user.click(screen.getByRole("tab", { name: /Tue/ }))
    await user.click(screen.getByRole("button", { name: "Add" }))
    expect(screen.getByLabelText("Dialog state")).toHaveTextContent("tuesday:add")
  })

  it("updates slide direction on weekOffset increases and decreases and respects reduced motion", () => {
    motionPrefs.reduced = false
    const { rerender } = renderView()

    expect(mockedMotionDiv.mock.calls.at(-1)?.[0]).toEqual({
      initial: { x: 16 },
      animate: { x: 0 },
      transition: { type: "spring", stiffness: 260, damping: 26, mass: 0.9 },
    })

    act(() => {
      useScheduleUIStore.getState().nextWeek()
    })
    expect(mockedMotionDiv.mock.calls.at(-1)?.[0]).toMatchObject({ initial: { x: 16 } })

    act(() => {
      useScheduleUIStore.getState().previousWeek()
    })
    expect(mockedMotionDiv.mock.calls.at(-1)?.[0]).toMatchObject({ initial: { x: -16 } })

    act(() => {
      useScheduleUIStore.getState().previousWeek()
    })
    expect(mockedMotionDiv.mock.calls.at(-1)?.[0]).toMatchObject({ initial: { x: -16 } })

    act(() => {
      useScheduleUIStore.getState().nextWeek()
    })
    expect(mockedMotionDiv.mock.calls.at(-1)?.[0]).toMatchObject({ initial: { x: 16 } })

    motionPrefs.reduced = true
    rerender(
      <SchedulePageProvider>
        <ScheduleMobileView {...baseProps} />
      </SchedulePageProvider>
    )
    expect(mockedMotionDiv.mock.calls.at(-1)?.[0]).toEqual({
      initial: false,
      animate: { x: 0 },
      transition: { duration: 0 },
    })
  })

  it("renders count badges, inactive today ring, and completion states accurately", async () => {
    const user = userEvent.setup()
    const multiDayLessons: Lesson[] = [
      LESSONS[0]!,
      { ...LESSONS[0]!, id: "monday-lesson-2", start_time: "11:00", end_time: "12:30" },
      { ...LESSONS[0]!, id: "wednesday-lesson", weekday: "wednesday" },
    ]

    const { rerender } = renderView({
      ...baseProps,
      schedule: multiDayLessons,
      rawSchedule: multiDayLessons,
      weekdayBackend: ["monday", "tuesday", "wednesday"],
      weekdayLabels: ["Monday", "Tuesday", "Wednesday"],
      weekdayShort: ["Mon", "Tue", "Wed"],
      hasToday: true,
      todayIdx: 1,
      todayComplete: true,
    })

    const monTab = screen.getByRole("tab", { name: /Mon/ })
    const tueTab = screen.getByRole("tab", { name: /Tue/ })
    const wedTab = screen.getByRole("tab", { name: /Wed/ })

    expect(tueTab).toHaveAttribute("aria-selected", "true")
    expect(tueTab).not.toHaveClass("ring-1", "ring-brand")
    expect(tueTab.querySelector("sup")).toBeNull()
    expect(mockedDayColumn.mock.calls.at(-1)?.[0]).toMatchObject({
      isToday: true,
      dayComplete: true,
    })

    expect(monTab).toHaveClass("border")
    expect(monTab.querySelector("sup")).toHaveTextContent("2")
    expect(monTab.querySelector("sup")).toHaveClass("opacity-70")
    expect(wedTab).toHaveClass("border")
    expect(wedTab.querySelector("sup")).toHaveTextContent("1")
    expect(wedTab.querySelector("sup")).toHaveClass("opacity-70")
    expect(wedTab).not.toHaveClass("ring-1")

    await user.click(monTab)
    expect(monTab.querySelector("sup")).not.toHaveClass("opacity-70")
    expect(tueTab).toHaveClass("ring-1", "ring-brand")
    expect(mockedDayColumn.mock.calls.at(-1)?.[0]).toMatchObject({
      isToday: false,
      dayComplete: false,
    })

    await user.click(tueTab)
    rerender(
      <SchedulePageProvider>
        <ScheduleMobileView
          {...baseProps}
          schedule={multiDayLessons}
          rawSchedule={multiDayLessons}
          weekdayBackend={["monday", "tuesday", "wednesday"]}
          weekdayLabels={["Monday", "Tuesday", "Wednesday"]}
          weekdayShort={["Mon", "Tue", "Wed"]}
          hasToday
          todayIdx={1}
          todayComplete={false}
        />
      </SchedulePageProvider>
    )
    expect(mockedDayColumn.mock.calls.at(-1)?.[0]).toMatchObject({
      isToday: true,
      dayComplete: false,
    })
  })
})
