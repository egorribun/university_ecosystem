/**
 * Verifies that the schedule page auto-scrolls to the current lesson at most
 * once even when navigating between weeks with the real scroll hook.
 */
import type { ReactNode } from "react"
import { QueryClient } from "@tanstack/react-query"
import { act, cleanup, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { pageScheduleQueryOptions, scheduleGroupsQueryOptions } from "@/api/hooks/schedule"
import { setQueryCacheIdentity } from "@/app/queryClient"
import type { Lesson } from "@/components/schedule/scheduleUtils"
import { CampusTimezoneProvider } from "@/contexts/CampusTimezoneContext"
import Schedule from "@/pages/Schedule"
import { useScheduleUIStore } from "@/stores/scheduleUIStore"
import { acceptBrowserSessionGeneration } from "@/stores/sessionEpoch"
import { useAuthStore } from "@/stores/useAuthStore"
import { renderWithRouter } from "@/tests/helpers/renderWithRouter"
import type { UserState } from "@/types/Auth"

const GROUP_ID = "scroll-once-group"

type MockUser = { id: string; role: "student" | "teacher"; group_id: string | null }

const STUDENT_USER: MockUser = { id: "student-1", role: "student", group_id: GROUP_ID }

const auth = vi.hoisted(() => ({
  value: {
    user: null as MockUser | null,
    loading: false,
  },
}))

vi.mock("@/api/client", () => ({
  default: {
    get: vi.fn(() => new Promise(() => {})),
    delete: vi.fn(() => new Promise(() => {})),
  },
}))
vi.mock("@/contexts/AuthContext", () => ({ useAuth: () => auth.value }))
vi.mock("@/contexts/AuthBootstrapContext", () => ({ useAuthBootstrapPending: () => false }))
vi.mock("@/hooks/useLessonNotes", () => ({ useLessonNotesMap: () => new Map() }))
vi.mock("@/components/layout/PageLayout", () => ({
  PageLayout: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}))
vi.mock("@/components/ui/SEO", () => ({ SEO: () => null }))
vi.mock("@/hooks/useMediaQuery", () => ({
  default: (query: string) => query.includes("prefers-reduced-motion"),
}))
vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)

class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}

const OFFSCREEN_RECT: DOMRectReadOnly = {
  x: 0,
  y: 500,
  width: 100,
  height: 100,
  top: 500,
  right: 100,
  bottom: 600,
  left: 0,
  toJSON: () => ({}),
}

class IntersectionObserverStub {
  private readonly callback: (
    entries: Partial<IntersectionObserverEntry>[],
    observer: IntersectionObserverStub
  ) => void

  constructor(
    callback: (
      entries: Partial<IntersectionObserverEntry>[],
      observer: IntersectionObserverStub
    ) => void
  ) {
    this.callback = callback
  }

  observe() {
    this.callback(
      [
        {
          intersectionRatio: 0,
          boundingClientRect: OFFSCREEN_RECT,
          rootBounds: null,
        },
      ],
      this
    )
  }

  unobserve() {}
  disconnect() {}
}

const makeLesson = (
  id: string,
  weekday: string,
  parity: Lesson["parity"],
  startTime: string,
  endTime: string,
  subject: string
): Lesson => ({
  id,
  group_id: GROUP_ID,
  weekday,
  parity,
  start_time: startTime,
  end_time: endTime,
  subject,
  teacher: "Teacher",
  room: "101",
  lesson_type: "lecture",
})

const WEEK_LESSONS: Lesson[] = [
  makeLesson("odd-morning", "monday", "odd", "09:00", "10:30", "Odd Morning"),
  makeLesson("odd-later", "monday", "odd", "11:00", "12:30", "Odd Later"),
  makeLesson("even-morning", "monday", "even", "09:00", "10:30", "Even Morning"),
  makeLesson("even-tuesday", "tuesday", "even", "10:00", "11:30", "Even Tuesday"),
  makeLesson("both-wed", "wednesday", "both", "13:00", "14:30", "Weekly Wednesday"),
]

type User = ReturnType<typeof userEvent.setup>

interface RenderScheduleOptions {
  initialPath?: string
  timeZone?: string | null
  lessons?: Lesson[]
  user?: MockUser
}

function renderSchedule({
  initialPath = "/schedule",
  timeZone = "UTC",
  lessons = WEEK_LESSONS,
  user = STUDENT_USER,
}: RenderScheduleOptions = {}) {
  auth.value = { user, loading: false }
  useAuthStore.setState({ user: user as UserState, loading: false })
  setQueryCacheIdentity(user.id)

  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  })
  queryClient.setQueryData(scheduleGroupsQueryOptions(false, "en").queryKey, [
    { id: GROUP_ID, name: "ZI-301" },
  ])
  queryClient.setQueryData(pageScheduleQueryOptions(GROUP_ID, false, "en").queryKey, lessons)

  function ScheduleAtZone() {
    return (
      <CampusTimezoneProvider timeZone={timeZone}>
        <Schedule />
      </CampusTimezoneProvider>
    )
  }

  return renderWithRouter({
    ui: ScheduleAtZone,
    path: "/schedule",
    initialPath,
    queryClient,
    authProvider: false,
  })
}

const timetable = () => screen.getByRole("grid", { name: "Schedule" })

async function inSettings(user: User, steps: (panel: HTMLElement) => Promise<void>) {
  await user.click(screen.getByRole("button", { name: "Settings" }))
  const panel = await screen.findByRole("dialog", { name: "Schedule settings" })
  await steps(panel)
  await user.click(within(panel).getByRole("button", { name: "Close" }))
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument())
}

const clickSettingsButton = (user: User, name: string) =>
  inSettings(user, (panel) => user.click(within(panel).getByRole("button", { name })))

const spyOnScrollIntoView = () =>
  vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(() => undefined)

const originalResizeObserver: unknown = Reflect.get(globalThis, "ResizeObserver")

describe("Schedule — scroll to current lesson once", () => {
  let scrollIntoView: ReturnType<typeof spyOnScrollIntoView>

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.setSystemTime(new Date("2026-06-15T09:30:00.000Z"))
    localStorage.clear()
    acceptBrowserSessionGeneration()
    useScheduleUIStore.getState().resetPreferences()
    setQueryCacheIdentity(null)
    auth.value = { user: null, loading: false }
    useAuthStore.setState({ user: null, loading: false })
    Object.defineProperty(globalThis, "ResizeObserver", {
      value: ResizeObserverStub,
      writable: true,
      configurable: true,
    })
    vi.stubGlobal("IntersectionObserver", IntersectionObserverStub)
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      cb(0)
      return 1
    })
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => undefined)
    scrollIntoView = spyOnScrollIntoView()
  })

  afterEach(() => {
    cleanup()
    scrollIntoView.mockRestore()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    vi.useRealTimers()
    setQueryCacheIdentity(null)
    auth.value = { user: null, loading: true }
    useAuthStore.setState({ user: null, loading: true })
    useScheduleUIStore.getState().resetPreferences()
    localStorage.clear()
    if (originalResizeObserver === undefined) {
      Reflect.deleteProperty(globalThis, "ResizeObserver")
    } else {
      Object.defineProperty(globalThis, "ResizeObserver", {
        value: originalResizeObserver,
        writable: true,
        configurable: true,
      })
    }
  })

  it("scrolls to the current lesson once even after viewing another week and returning", async () => {
    const user = userEvent.setup()
    vi.setSystemTime(new Date("2026-06-15T09:30:00.000Z"))
    await renderSchedule({ initialPath: "/schedule" })

    await waitFor(() => expect(scrollIntoView).toHaveBeenCalledTimes(1))

    await clickSettingsButton(user, "Next week")
    await waitFor(() => expect(useScheduleUIStore.getState().weekOffset).toBe(1))

    await clickSettingsButton(user, "Previous week")
    await waitFor(() => {
      expect(useScheduleUIStore.getState().weekOffset).toBe(0)
      expect(within(timetable()).getByText("Odd Morning")).toBeInTheDocument()
    })

    await act(async () => undefined)
    expect(scrollIntoView).toHaveBeenCalledTimes(1)
  })

  it("scrolls once when arriving on another week and later navigating to this week", async () => {
    const user = userEvent.setup()
    vi.setSystemTime(new Date("2026-06-15T09:30:00.000Z"))
    useScheduleUIStore.getState().setWeekOffset(1)
    await renderSchedule({ initialPath: "/schedule?w=1" })

    await waitFor(() => expect(useScheduleUIStore.getState().weekOffset).toBe(1))
    expect(scrollIntoView).not.toHaveBeenCalled()

    await clickSettingsButton(user, "Previous week")
    await waitFor(() => {
      expect(useScheduleUIStore.getState().weekOffset).toBe(0)
      expect(scrollIntoView).toHaveBeenCalledTimes(1)
    })

    await clickSettingsButton(user, "Next week")
    await waitFor(() => expect(useScheduleUIStore.getState().weekOffset).toBe(1))

    await clickSettingsButton(user, "Previous week")
    await waitFor(() => {
      expect(useScheduleUIStore.getState().weekOffset).toBe(0)
      expect(within(timetable()).getByText("Odd Morning")).toBeInTheDocument()
    })

    await act(async () => undefined)
    expect(scrollIntoView).toHaveBeenCalledTimes(1)
  })
})
