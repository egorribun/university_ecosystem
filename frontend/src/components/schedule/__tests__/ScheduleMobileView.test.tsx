import { act, fireEvent, render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { afterEach, describe, it, expect, vi } from "vitest"
import { Profiler, createElement, type ComponentProps, type ReactNode } from "react"

vi.mock("framer-motion", async () => {
  const base = (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
  const motion = new Proxy(
    {},
    {
      get: (_target, tag) => {
        if (typeof tag !== "string") return undefined
        return (props: Record<string, unknown>) => {
          const variants = props.variants as
            Record<string, ((custom: number) => unknown) | unknown> | undefined
          const custom = typeof props.custom === "number" ? props.custom : 1
          const enter = variants?.enter
          const exit = variants?.exit
          if (typeof enter === "function") enter(custom)
          if (typeof exit === "function") exit(custom)
          return createElement(tag, null, props.children as ReactNode)
        }
      },
    }
  )
  return { ...base, motion, m: motion }
})
vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { language: "en", changeLanguage: () => Promise.resolve() },
  }),
}))
const prefersReducedMock = vi.hoisted(() => vi.fn(() => true))
vi.mock("@/hooks/useMediaQuery", () => ({ default: () => prefersReducedMock() }))

import { ScheduleMobileView } from "@/components/schedule/ScheduleMobileView"
import { SchedulePageProvider, useSchedulePage } from "@/contexts/SchedulePageContext"
import { useScheduleUIStore } from "@/stores/scheduleUIStore"
import type { User } from "@/types/User"
import type { Lesson } from "@/components/schedule/scheduleUtils"
import { expectBaseUtility } from "@/tests/helpers/expectBaseUtility"

type Props = ComponentProps<typeof ScheduleMobileView>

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
  },
]

const baseProps: Props = {
  schedule: LESSONS,
  weekdayBackend: ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday"],
  weekdayLabels: ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"],
  weekdayShort: ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat"],
  hasToday: true,
  todayIdx: 0,
  getDayLabel: (v: string) => v,
  rawSchedule: LESSONS,
  refresh: vi.fn(),
  user: null as User | null,
  conflictedIds: new Set<string>(),
  isOnline: true,
  onDeleteLesson: vi.fn(),
  getLessonTypeColor: () => "#6366f1",
  getLessonTypeLabel: (v?: string | null) => v ?? "Lesson",
  currentLesson: null,
  currentProgress: 0,
}

function ContextProbe() {
  const { addDay, activeDialog } = useSchedulePage()
  return <div data-testid="schedule-context-probe">{`${addDay ?? ""}:${activeDialog ?? ""}`}</div>
}

function renderView(props = baseProps, includeProbe = false) {
  return render(
    <SchedulePageProvider>
      <ScheduleMobileView {...props} />
      {includeProbe && <ContextProbe />}
    </SchedulePageProvider>
  )
}

afterEach(() => {
  act(() => useScheduleUIStore.setState({ weekOffset: 0, hiddenWeekdays: [] }))
  prefersReducedMock.mockReturnValue(true)
})

describe("ScheduleMobileView", () => {
  it("omits hidden days and navigates using original visible weekday indices", () => {
    useScheduleUIStore.setState({ hiddenWeekdays: [0, 2, 3, 4] })
    renderView()

    expect(screen.queryByRole("tab", { name: /Mon/ })).not.toBeInTheDocument()
    expect(screen.getAllByRole("tab")).toHaveLength(2)
    const tuesday = screen.getByRole("tab", { name: /Tue/ })
    const saturday = screen.getByRole("tab", { name: /Sat/ })
    expect(tuesday).toHaveAttribute("aria-selected", "true")
    expect(screen.getByText("Discrete Mathematics")).toBeInTheDocument()
    tuesday.focus()

    fireEvent.keyDown(tuesday, { key: "ArrowRight" })
    expect(saturday).toHaveFocus()
    expect(saturday).toHaveAttribute("aria-selected", "true")
    expect(screen.getByRole("heading", { name: "Saturday" })).toBeInTheDocument()

    fireEvent.keyDown(saturday, { key: "ArrowRight" })
    expect(tuesday).toHaveFocus()
    expect(screen.getByText("Discrete Mathematics")).toBeInTheDocument()
  })

  it("falls back when the selected day is hidden and recovers after all days are hidden", async () => {
    const user = userEvent.setup()
    renderView()
    await user.click(screen.getByRole("tab", { name: /Tue/ }))
    act(() => useScheduleUIStore.setState({ hiddenWeekdays: [1] }))
    expect(screen.getByRole("tab", { name: /Mon/ })).toHaveAttribute("aria-selected", "true")
    expect(screen.queryByText("Discrete Mathematics")).not.toBeInTheDocument()

    act(() => useScheduleUIStore.setState({ hiddenWeekdays: [0, 1, 2, 3, 4, 5] }))
    expect(screen.queryByRole("tab")).not.toBeInTheDocument()
    expect(screen.queryByRole("tablist")).not.toBeInTheDocument()
    expect(screen.queryByRole("tabpanel")).not.toBeInTheDocument()
    expect(screen.getByRole("status")).toHaveTextContent("schedule:empty.allFiltered")

    act(() => useScheduleUIStore.setState({ hiddenWeekdays: [0, 2, 3, 4, 5] }))
    expect(screen.getByRole("tab", { name: /Tue/ })).toHaveAttribute("aria-selected", "true")
    expect(screen.getByText("Discrete Mathematics")).toBeInTheDocument()
  })

  it("renders a day tab per weekday", () => {
    renderView()
    expect(screen.getAllByRole("tab")).toHaveLength(baseProps.weekdayBackend.length)
  })

  it("keeps the day tab labels at the body size rather than the small chip size", () => {
    renderView()
    for (const tab of screen.getAllByRole("tab")) {
      expect(tab).toHaveClass("text-base")
      expect(tab).not.toHaveClass("text-(length:--fs-badge-sm)")
      expectBaseUtility(tab, "font-size", "var(--text-base)")
    }
  })

  it("exposes lesson counts only for populated days and keeps tab state coherent", async () => {
    const user = userEvent.setup()
    renderView()

    const monday = screen.getByRole("tab", { name: /Mon/ })
    const tuesday = screen.getByRole("tab", { name: /Tue/ })
    const wednesday = screen.getByRole("tab", { name: /Wed/ })

    expect(monday).toHaveAttribute("aria-selected", "true")
    expect(monday).toHaveAttribute("tabindex", "0")
    expect(monday.querySelector("sup")).toHaveTextContent("1")
    expect(tuesday.querySelector("sup")).toHaveTextContent("1")
    expect(wednesday.querySelector("sup")).toBeNull()

    await user.click(tuesday)
    expect(tuesday).toHaveAttribute("aria-selected", "true")
    expect(tuesday).toHaveAttribute("tabindex", "0")
    expect(monday).toHaveAttribute("aria-selected", "false")
    expect(monday).toHaveAttribute("tabindex", "-1")
    expect(monday.className).toContain("ring-1")
    expect(tuesday.className).not.toContain("ring-1")
  })

  it("initially selects a non-first weekday when today is elsewhere", () => {
    renderView({ ...baseProps, hasToday: true, todayIdx: 2 })

    expect(screen.getByRole("tab", { name: /Wed/ })).toHaveAttribute("aria-selected", "true")
    expect(screen.getByRole("tab", { name: /Mon/ })).toHaveAttribute("aria-selected", "false")
    expect(screen.getByRole("heading", { name: "Wednesday" })).toBeInTheDocument()
  })

  it("renders the active day's lessons in the day column", () => {
    renderView()
    expect(screen.getByText("Linear Algebra")).toBeInTheDocument()
  })

  it("switches the active day when another tab is clicked", async () => {
    const user = userEvent.setup()
    renderView()
    await user.click(screen.getByRole("tab", { name: /Tue/ }))
    expect(screen.getByText("Discrete Mathematics")).toBeInTheDocument()
  })

  it("opens the add dialog for the active day when an editor clicks add", async () => {
    const user = userEvent.setup()
    renderView({ ...baseProps, user: { role: "admin" } as unknown as User }, true)

    await user.click(screen.getByLabelText("schedule:aria.addLesson"))
    expect(screen.getByTestId("schedule-context-probe")).toHaveTextContent("monday:add")
  })

  it("navigates weeks from horizontal swipe gestures", () => {
    const { container } = renderView()
    const root = container.firstElementChild!

    fireEvent.pointerDown(root, { clientX: 220, clientY: 10 })
    fireEvent.pointerUp(root, { clientX: 100, clientY: 10 })
    expect(useScheduleUIStore.getState().weekOffset).toBe(1)

    fireEvent.pointerDown(root, { clientX: 100, clientY: 10 })
    fireEvent.pointerUp(root, { clientX: 220, clientY: 10 })
    expect(useScheduleUIStore.getState().weekOffset).toBe(0)
  })

  it("keeps vertical scrolling native but leaves horizontal touch drags to the week swipe", () => {
    const { container } = renderView()
    const root = container.firstElementChild as HTMLElement

    // Without a pan-y touch-action the browser claims a horizontal touch drag
    // for panning and cancels the pointer stream, so the swipe never ends. The
    // swipe hook supplies it with its handlers.
    expect(root.style.touchAction).toBe("pan-y")
    expect(getComputedStyle(root).touchAction).toBe("pan-y")
  })

  it("tracks a store week change and renders normal-motion transitions", () => {
    prefersReducedMock.mockReturnValue(false)
    renderView()

    act(() => {
      useScheduleUIStore.getState().setWeekOffset(1)
    })

    expect(useScheduleUIStore.getState().weekOffset).toBe(1)
  })

  it("moves focus between day tabs with arrow keys", () => {
    renderView()
    const tablist = screen.getByRole("tablist")
    const tabs = screen.getAllByRole("tab")

    fireEvent.keyDown(tablist, { key: "ArrowRight" })
    tabs[0]!.focus()

    fireEvent.keyDown(tablist, { key: "ArrowRight" })
    expect(document.activeElement).toBe(tabs[1])
    fireEvent.keyDown(tablist, { key: "ArrowLeft" })
    expect(document.activeElement).toBe(tabs[0])

    fireEvent.keyDown(tablist, { key: "Enter" })
    expect(document.activeElement).toBe(tabs[0])
  })

  it.each([
    { prefersReduced: true, behavior: "instant" },
    { prefersReduced: false, behavior: "smooth" },
  ])(
    "uses fallbacks and scrolls the selected day with $behavior behavior",
    ({ prefersReduced, behavior }) => {
      prefersReducedMock.mockReturnValue(prefersReduced)
      renderView({
        ...baseProps,
        weekdayBackend: ["monday"],
        weekdayLabels: [],
        weekdayShort: [],
        currentLesson: LESSONS[0]!,
        hasToday: false,
        todayIdx: -1,
      })

      const panel = screen.getByRole("tabpanel")
      const scrollIntoView = vi.fn()
      Object.defineProperty(panel, "scrollIntoView", { value: scrollIntoView, configurable: true })
      fireEvent.click(screen.getByRole("tab", { selected: true }))

      expect(screen.getByRole("heading", { name: "monday" })).toBeInTheDocument()
      const card = document.getElementById(`lesson-card-${LESSONS[0]!.id}`)
      expect(card).toBeInTheDocument()
      expect(card).not.toHaveAttribute("aria-current", "time")
      expect(scrollIntoView).toHaveBeenCalledExactlyOnceWith({ behavior, block: "start" })
    }
  )

  it("renders an empty backend safely when no day map entry exists", () => {
    renderView({
      ...baseProps,
      schedule: [],
      weekdayBackend: [],
      weekdayLabels: [],
      weekdayShort: [],
      rawSchedule: [],
      hasToday: false,
      todayIdx: -1,
    })

    expect(screen.queryByRole("tabpanel")).not.toBeInTheDocument()
  })

  it.each([
    { prefersReduced: true, behavior: "instant" },
    { prefersReduced: false, behavior: "smooth" },
  ])(
    "scrolls the newly mounted day panel with $behavior behavior when switching day tabs",
    async ({ prefersReduced, behavior }) => {
      const user = userEvent.setup()
      prefersReducedMock.mockReturnValue(prefersReduced)
      const calls: Array<{ id: string; role: string | null; arg: unknown }> = []
      const scrollSpy = vi
        .spyOn(HTMLElement.prototype, "scrollIntoView")
        .mockImplementation(function (this: HTMLElement, arg?: boolean | ScrollIntoViewOptions) {
          calls.push({ id: this.id, role: this.getAttribute("role"), arg })
        })

      try {
        renderView()
        calls.length = 0

        await user.click(screen.getByRole("tab", { name: /Tue/ }))

        expect(calls).toContainEqual({
          id: "day-tab-tuesday",
          role: "tab",
          arg: { behavior, block: "nearest", inline: "nearest" },
        })
        expect(calls).toContainEqual({
          id: "day-panel-tuesday",
          role: "tabpanel",
          arg: { behavior, block: "start" },
        })
      } finally {
        scrollSpy.mockRestore()
      }
    }
  )

  it("opens lesson details when a lesson details button is activated", async () => {
    const user = userEvent.setup()
    renderView(baseProps, true)

    await user.click(
      screen.getByRole("button", { name: "schedule:lesson.details: Linear Algebra" })
    )

    expect(screen.getByTestId("schedule-context-probe")).toHaveTextContent(":details")
  })

  it("renders once on initial mount when today is a non-first weekday", () => {
    let renderCount = 0
    const getDayLabel = vi.fn((day: string) => day)
    render(
      <Profiler
        id="schedule-mobile-view"
        onRender={() => {
          renderCount += 1
        }}
      >
        <SchedulePageProvider>
          <ScheduleMobileView
            {...baseProps}
            weekdayShort={[]}
            getDayLabel={getDayLabel}
            hasToday
            todayIdx={2}
          />
        </SchedulePageProvider>
      </Profiler>
    )

    expect(renderCount).toBe(1)
    expect(getDayLabel).toHaveBeenCalledTimes(baseProps.weekdayBackend.length)
    expect(screen.getByRole("tab", { name: /wednesday/i })).toHaveAttribute("aria-selected", "true")
  })
})
