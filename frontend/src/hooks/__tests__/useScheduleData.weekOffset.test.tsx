// Tests for week-offset parity, today gating, and per-date calendar logic in useScheduleData.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act, cleanup, renderHook } from "@testing-library/react"
import type { PropsWithChildren } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { pageScheduleQueryOptions, scheduleGroupsQueryOptions } from "@/api/hooks/schedule"
import { setQueryCacheIdentity } from "@/app/queryClient"
import type { Lesson, ScheduleGroup } from "@/components/schedule/scheduleUtils"
import { CampusTimezoneProvider } from "@/contexts/CampusTimezoneContext"
import { useScheduleData } from "@/hooks/useScheduleData"
import { useScheduleUIStore } from "@/stores/scheduleUIStore"
import { acceptBrowserSessionGeneration } from "@/stores/sessionEpoch"
import { useAuthStore } from "@/stores/useAuthStore"
import type { User } from "@/types/User"

type ApiClientModule = typeof import("@/api/client")

const hoisted = vi.hoisted(() => ({
  apiGet: vi.fn<(url: string, config?: unknown) => Promise<{ data: unknown; status?: number }>>(),
}))

vi.mock("@/api/client", async (importOriginal) => {
  const actual = await importOriginal<ApiClientModule>()
  return {
    ...actual,
    default: {
      ...actual.default,
      get: hoisted.apiGet,
    },
  }
})

function makeUser(overrides: Partial<User> & { id: string }): User {
  return {
    email: `${overrides.id}@example.invalid`,
    is_active: true,
    role: "student",
    group_id: null,
    ...overrides,
  }
}

function makeLesson(overrides: Partial<Lesson> & { id: string }): Lesson {
  return {
    weekday: "monday",
    parity: "both",
    start_time: "09:00",
    end_time: "10:00",
    subject: "Course",
    teacher: "Instructor",
    room: "101",
    lesson_type: "lecture",
    group_id: "group-a",
    ...overrides,
  }
}

function makeClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: { gcTime: Infinity },
    },
  })
}

function seedSchedule(
  client: QueryClient,
  groups: ScheduleGroup[],
  lessonsByGroup: Record<string, Lesson[]>
) {
  client.setQueryData(scheduleGroupsQueryOptions().queryKey, groups)
  for (const group of groups) {
    client.setQueryData(
      pageScheduleQueryOptions(group.id, false, "en").queryKey,
      lessonsByGroup[group.id] ?? []
    )
  }
}

function clientWrapper(client: QueryClient, timeZone: string | null) {
  return function Wrapper({ children }: PropsWithChildren) {
    return (
      <QueryClientProvider client={client}>
        <CampusTimezoneProvider timeZone={timeZone}>{children}</CampusTimezoneProvider>
      </QueryClientProvider>
    )
  }
}

function sortedDays(days: Set<number>): number[] {
  return [...days].sort((a, b) => a - b)
}

function lessonIds(lessons: Lesson[]): string[] {
  return lessons.map((lesson) => lesson.id)
}

function stubPendingFetch() {
  vi.stubGlobal(
    "fetch",
    vi.fn(() => new Promise<Response>(() => undefined))
  )
}

describe("useScheduleData — week offset parity, today gating, and calendar days", () => {
  beforeEach(() => {
    hoisted.apiGet.mockReset()
    hoisted.apiGet.mockImplementation(() => new Promise(() => undefined))
    window.localStorage.clear()
    useScheduleUIStore.getState().resetPreferences()
    acceptBrowserSessionGeneration()
    setQueryCacheIdentity(null)
    useAuthStore.setState({ user: null, loading: false })
  })

  afterEach(() => {
    vi.useRealTimers()
    cleanup()
    useScheduleUIStore.getState().resetPreferences()
    useAuthStore.setState({ user: null, loading: true })
    setQueryCacheIdentity(null)
    window.localStorage.clear()
    acceptBrowserSessionGeneration()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it("computes automatic parity and filtered lessons from the shown week offset", () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    // Monday 2026-06-15 is ISO week 25 (odd) in UTC.
    vi.setSystemTime(new Date("2026-06-15T12:00:00.000Z"))

    const owner = makeUser({ id: "student-auto-parity", role: "student", group_id: "group-a" })
    useAuthStore.setState({ user: owner, loading: false })
    const client = makeClient()
    seedSchedule(client, [{ id: "group-a", name: "Group A" }], {
      "group-a": [
        makeLesson({ id: "odd-mon", weekday: "monday", parity: "odd" }),
        makeLesson({ id: "even-mon", weekday: "monday", parity: "even" }),
        makeLesson({ id: "both-wed", weekday: "wednesday", parity: "both" }),
      ],
    })

    const { result } = renderHook(() => useScheduleData(), {
      wrapper: clientWrapper(client, "UTC"),
    })
    expect(result.current.selectedGroup).toBe("group-a")
    expect(result.current.currentParity).toBe("odd")
    expect(lessonIds(result.current.schedule)).toEqual(["odd-mon", "both-wed"])

    act(() => useScheduleUIStore.getState().setWeekOffset(1))
    expect(result.current.currentParity).toBe("even")
    expect(lessonIds(result.current.schedule)).toEqual(["even-mon", "both-wed"])

    act(() => useScheduleUIStore.getState().setWeekOffset(-1))
    expect(result.current.currentParity).toBe("even")
    expect(lessonIds(result.current.schedule)).toEqual(["even-mon", "both-wed"])

    act(() => useScheduleUIStore.getState().setWeekOffset(2))
    expect(result.current.currentParity).toBe("odd")
    expect(lessonIds(result.current.schedule)).toEqual(["odd-mon", "both-wed"])
  })

  it("preserves a manual parity override across week offsets", () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    // Monday 2026-06-15 is ISO week 25 (odd) in UTC.
    vi.setSystemTime(new Date("2026-06-15T12:00:00.000Z"))

    const owner = makeUser({ id: "student-manual-parity", role: "student", group_id: "group-a" })
    useAuthStore.setState({ user: owner, loading: false })
    const client = makeClient()
    seedSchedule(client, [{ id: "group-a", name: "Group A" }], {
      "group-a": [
        makeLesson({ id: "odd-mon", weekday: "monday", parity: "odd" }),
        makeLesson({ id: "even-mon", weekday: "monday", parity: "even" }),
        makeLesson({ id: "both-wed", weekday: "wednesday", parity: "both" }),
      ],
    })

    const { result } = renderHook(() => useScheduleData(), {
      wrapper: clientWrapper(client, "UTC"),
    })
    expect(result.current.selectedGroup).toBe("group-a")
    expect(result.current.currentParity).toBe("odd")

    act(() => result.current.setCurrentParity("odd"))
    act(() => useScheduleUIStore.getState().setWeekOffset(1))
    expect(result.current.currentParity).toBe("odd")
    expect(lessonIds(result.current.schedule)).toEqual(["odd-mon", "both-wed"])

    act(() => useScheduleUIStore.getState().setWeekOffset(0))
    expect(result.current.currentParity).toBe("odd")
    expect(lessonIds(result.current.schedule)).toEqual(["odd-mon", "both-wed"])
  })

  it("passes the shown week parity into a functional setCurrentParity updater", () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    // Monday 2026-06-15 is ISO week 25 (odd); weekOffset 1 is ISO week 26 (even).
    vi.setSystemTime(new Date("2026-06-15T12:00:00.000Z"))

    const owner = makeUser({ id: "student-updater-parity", role: "student", group_id: "group-a" })
    useAuthStore.setState({ user: owner, loading: false })
    const client = makeClient()
    seedSchedule(client, [{ id: "group-a", name: "Group A" }], { "group-a": [] })

    const { result } = renderHook(() => useScheduleData(), {
      wrapper: clientWrapper(client, "UTC"),
    })
    expect(result.current.selectedGroup).toBe("group-a")

    act(() => useScheduleUIStore.getState().setWeekOffset(1))
    expect(result.current.currentParity).toBe("even")

    const observed: Array<"odd" | "even"> = []
    act(() => {
      result.current.setCurrentParity((previous) => {
        observed.push(previous)
        return previous === "even" ? "odd" : "even"
      })
    })
    expect(observed).toEqual(["even"])
    expect(result.current.currentParity).toBe("odd")

    act(() => useScheduleUIStore.getState().setWeekOffset(0))
    expect(result.current.currentParity).toBe("odd")
  })

  it("handles year boundaries and consecutive odd weeks from ISO week 53 to week 1", () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    // Monday 2026-12-28 is ISO week 53 of 2026 (odd); 2027-01-04 is ISO week 1 of 2027 (odd).
    vi.setSystemTime(new Date("2026-12-28T12:00:00.000Z"))

    const owner = makeUser({ id: "student-year-boundary", role: "student", group_id: "group-a" })
    useAuthStore.setState({ user: owner, loading: false })
    const client = makeClient()
    seedSchedule(client, [{ id: "group-a", name: "Group A" }], { "group-a": [] })

    const week53Hook = renderHook(() => useScheduleData(), {
      wrapper: clientWrapper(client, "UTC"),
    })
    expect(week53Hook.result.current.selectedGroup).toBe("group-a")
    expect(week53Hook.result.current.currentParity).toBe("odd")

    act(() => useScheduleUIStore.getState().setWeekOffset(1))
    expect(week53Hook.result.current.currentParity).toBe("odd")

    act(() => useScheduleUIStore.getState().setWeekOffset(2))
    expect(week53Hook.result.current.currentParity).toBe("even")

    act(() => useScheduleUIStore.getState().setWeekOffset(-1))
    expect(week53Hook.result.current.currentParity).toBe("even")
    week53Hook.unmount()

    // Monday 2025-12-22 is ISO week 52 of 2025 (even); 2025-12-29 is ISO week 1 of 2026 (odd).
    vi.setSystemTime(new Date("2025-12-22T12:00:00.000Z"))
    act(() => useScheduleUIStore.getState().setWeekOffset(0))

    const week52Client = makeClient()
    seedSchedule(week52Client, [{ id: "group-a", name: "Group A" }], { "group-a": [] })

    const week52Hook = renderHook(() => useScheduleData(), {
      wrapper: clientWrapper(week52Client, "UTC"),
    })
    expect(week52Hook.result.current.selectedGroup).toBe("group-a")
    expect(week52Hook.result.current.currentParity).toBe("even")

    act(() => useScheduleUIStore.getState().setWeekOffset(1))
    expect(week52Hook.result.current.currentParity).toBe("odd")
  })

  it("shifts week offset parity across the campus timezone boundary", () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    // Sunday week 42 (even) in UTC; Monday week 43 (odd) in Europe/Moscow.
    vi.setSystemTime(new Date("2026-10-18T21:30:00.000Z"))

    const owner = makeUser({ id: "student-tz-boundary", role: "student", group_id: "group-a" })
    useAuthStore.setState({ user: owner, loading: false })
    const client = makeClient()
    seedSchedule(client, [{ id: "group-a", name: "Group A" }], { "group-a": [] })

    let zone = "UTC"
    function ZoneWrapper({ children }: PropsWithChildren) {
      return (
        <QueryClientProvider client={client}>
          <CampusTimezoneProvider timeZone={zone}>{children}</CampusTimezoneProvider>
        </QueryClientProvider>
      )
    }

    const { result, rerender } = renderHook(() => useScheduleData(), { wrapper: ZoneWrapper })
    expect(result.current.selectedGroup).toBe("group-a")

    act(() => useScheduleUIStore.getState().setWeekOffset(1))
    expect(result.current.currentParity).toBe("odd")

    zone = "Europe/Moscow"
    rerender()
    expect(result.current.currentParity).toBe("even")
  })

  it("keeps parity unknown and shows all lessons across week offsets when timezone is null", () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.setSystemTime(new Date("2026-10-18T21:30:00.000Z"))
    stubPendingFetch()

    const owner = makeUser({ id: "student-tz-null", role: "student", group_id: "group-a" })
    useAuthStore.setState({ user: owner, loading: false })
    const client = makeClient()
    seedSchedule(client, [{ id: "group-a", name: "Group A" }], {
      "group-a": [
        makeLesson({ id: "odd-mon", weekday: "monday", parity: "odd" }),
        makeLesson({ id: "even-mon", weekday: "monday", parity: "even" }),
        makeLesson({ id: "both-wed", weekday: "wednesday", parity: "both" }),
      ],
    })

    const { result } = renderHook(() => useScheduleData(), {
      wrapper: clientWrapper(client, null),
    })
    expect(result.current.selectedGroup).toBe("group-a")

    for (const offset of [0, 1, -1]) {
      act(() => useScheduleUIStore.getState().setWeekOffset(offset))
      expect(result.current.currentParity).toBeNull()
      expect(lessonIds(result.current.schedule)).toEqual(["odd-mon", "even-mon", "both-wed"])
      expect(result.current.todayIdx).toBe(-1)
      expect(result.current.hasToday).toBe(false)
      expect(result.current.todayLessons).toEqual([])
      expect(result.current.currentLesson).toBeNull()
      expect(result.current.nextLesson).toBeNull()
      expect(result.current.timeLeftText).toBe("")
      expect(result.current.timeLeftShort).toBe("")
      expect(result.current.currentProgress).toBe(0)
    }
  })

  it("keeps today state from the real week while clearing today column marks on other weeks", () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    // Monday 2026-06-15 at 09:30 UTC is ISO week 25 (odd).
    vi.setSystemTime(new Date("2026-06-15T09:30:00.000Z"))

    const owner = makeUser({ id: "student-today-real-week", role: "student", group_id: "group-a" })
    useAuthStore.setState({ user: owner, loading: false })
    const client = makeClient()
    seedSchedule(client, [{ id: "group-a", name: "Group A" }], {
      "group-a": [
        makeLesson({
          id: "odd-now",
          weekday: "monday",
          parity: "odd",
          start_time: "09:00",
          end_time: "10:30",
        }),
        makeLesson({
          id: "odd-next",
          weekday: "monday",
          parity: "odd",
          start_time: "11:00",
          end_time: "12:30",
        }),
        makeLesson({
          id: "even-decoy",
          weekday: "monday",
          parity: "even",
          start_time: "09:00",
          end_time: "10:30",
        }),
        makeLesson({
          id: "both-late",
          weekday: "monday",
          parity: "both",
          start_time: "13:00",
          end_time: "14:30",
        }),
      ],
    })

    const { result } = renderHook(() => useScheduleData(), {
      wrapper: clientWrapper(client, "UTC"),
    })
    expect(result.current.selectedGroup).toBe("group-a")

    const expectRealTodayState = () => {
      expect(lessonIds(result.current.todayLessons)).toEqual(["odd-now", "odd-next", "both-late"])
      expect(result.current.currentLesson?.id).toBe("odd-now")
      expect(result.current.nextLesson?.id).toBe("odd-next")
      expect(result.current.timeLeftText).not.toBe("")
      expect(result.current.timeLeftShort).not.toBe("")
      expect(result.current.currentProgress).toBeGreaterThan(0)
    }

    expect(result.current.todayIdx).toBe(0)
    expect(result.current.hasToday).toBe(true)
    expectRealTodayState()

    for (const offset of [1, -1]) {
      act(() => useScheduleUIStore.getState().setWeekOffset(offset))
      expect(result.current.currentParity).toBe("even")
      expect(lessonIds(result.current.schedule)).toEqual(["even-decoy", "both-late"])
      expect(result.current.todayIdx).toBe(-1)
      expect(result.current.hasToday).toBe(false)
      expectRealTodayState()
    }

    act(() => useScheduleUIStore.getState().setWeekOffset(0))
    expect(result.current.todayIdx).toBe(0)
    expect(result.current.hasToday).toBe(true)
    expectRealTodayState()
  })

  it("applies a manual global parity override to today state across week offsets", () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    // Monday 2026-06-15 at 09:30 UTC is ISO week 25 (odd).
    vi.setSystemTime(new Date("2026-06-15T09:30:00.000Z"))

    const owner = makeUser({ id: "student-manual-today", role: "student", group_id: "group-a" })
    useAuthStore.setState({ user: owner, loading: false })
    const client = makeClient()
    seedSchedule(client, [{ id: "group-a", name: "Group A" }], {
      "group-a": [
        makeLesson({
          id: "odd-now",
          weekday: "monday",
          parity: "odd",
          start_time: "09:00",
          end_time: "10:30",
        }),
        makeLesson({
          id: "odd-next",
          weekday: "monday",
          parity: "odd",
          start_time: "11:00",
          end_time: "12:30",
        }),
        makeLesson({
          id: "even-now",
          weekday: "monday",
          parity: "even",
          start_time: "09:00",
          end_time: "10:30",
        }),
        makeLesson({
          id: "even-next",
          weekday: "monday",
          parity: "even",
          start_time: "11:00",
          end_time: "12:30",
        }),
      ],
    })

    const { result } = renderHook(() => useScheduleData(), {
      wrapper: clientWrapper(client, "UTC"),
    })
    expect(result.current.selectedGroup).toBe("group-a")
    expect(lessonIds(result.current.todayLessons)).toEqual(["odd-now", "odd-next"])
    expect(result.current.currentLesson?.id).toBe("odd-now")
    expect(result.current.nextLesson?.id).toBe("odd-next")

    act(() => result.current.setCurrentParity("even"))

    for (const offset of [0, 1, -1]) {
      act(() => useScheduleUIStore.getState().setWeekOffset(offset))
      expect(result.current.currentParity).toBe("even")
      expect(lessonIds(result.current.todayLessons)).toEqual(["even-now", "even-next"])
      expect(result.current.currentLesson?.id).toBe("even-now")
      expect(result.current.nextLesson?.id).toBe("even-next")
    }
  })

  it("does not let showDateParity for next week override real-week today state", () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    // Monday 2026-06-15 at 09:30 UTC is ISO week 25 (odd); 2026-06-22 is week 26 (even).
    vi.setSystemTime(new Date("2026-06-15T09:30:00.000Z"))

    const owner = makeUser({
      id: "student-date-parity-today",
      role: "student",
      group_id: "group-a",
    })
    useAuthStore.setState({ user: owner, loading: false })
    const client = makeClient()
    seedSchedule(client, [{ id: "group-a", name: "Group A" }], {
      "group-a": [
        makeLesson({
          id: "odd-now",
          weekday: "monday",
          parity: "odd",
          start_time: "09:00",
          end_time: "10:30",
        }),
        makeLesson({
          id: "odd-next",
          weekday: "monday",
          parity: "odd",
          start_time: "11:00",
          end_time: "12:30",
        }),
        makeLesson({
          id: "even-now",
          weekday: "monday",
          parity: "even",
          start_time: "09:00",
          end_time: "10:30",
        }),
        makeLesson({
          id: "even-next",
          weekday: "monday",
          parity: "even",
          start_time: "11:00",
          end_time: "12:30",
        }),
      ],
    })

    const { result } = renderHook(() => useScheduleData(), {
      wrapper: clientWrapper(client, "UTC"),
    })
    expect(result.current.selectedGroup).toBe("group-a")

    act(() => {
      useScheduleUIStore.getState().setWeekOffset(1)
      result.current.showDateParity(new Date(2026, 5, 22))
    })

    expect(result.current.currentParity).toBe("even")
    expect(lessonIds(result.current.schedule)).toEqual(["even-now", "even-next"])
    expect(result.current.hasToday).toBe(false)
    expect(result.current.todayIdx).toBe(-1)
    expect(lessonIds(result.current.todayLessons)).toEqual(["odd-now", "odd-next"])
    expect(result.current.currentLesson?.id).toBe("odd-now")
    expect(result.current.nextLesson?.id).toBe("odd-next")

    act(() => useScheduleUIStore.getState().setWeekOffset(0))
    expect(result.current.currentParity).toBe("odd")
    expect(lessonIds(result.current.todayLessons)).toEqual(["odd-now", "odd-next"])
    expect(result.current.currentLesson?.id).toBe("odd-now")
    expect(result.current.nextLesson?.id).toBe("odd-next")
  })

  it("keeps real-week today state across ISO week 53, week 1, week 2, and week 52 offsets", () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    // Monday 2026-12-28 at 09:30 UTC is ISO week 53 (odd); week 1 is odd, weeks 2 and 52 are even.
    vi.setSystemTime(new Date("2026-12-28T09:30:00.000Z"))

    const owner = makeUser({ id: "student-week53-today", role: "student", group_id: "group-a" })
    useAuthStore.setState({ user: owner, loading: false })
    const client = makeClient()
    seedSchedule(client, [{ id: "group-a", name: "Group A" }], {
      "group-a": [
        makeLesson({
          id: "odd-now",
          weekday: "monday",
          parity: "odd",
          start_time: "09:00",
          end_time: "10:30",
        }),
        makeLesson({
          id: "odd-next",
          weekday: "monday",
          parity: "odd",
          start_time: "11:00",
          end_time: "12:30",
        }),
        makeLesson({
          id: "even-decoy",
          weekday: "monday",
          parity: "even",
          start_time: "09:00",
          end_time: "10:30",
        }),
      ],
    })

    const { result } = renderHook(() => useScheduleData(), {
      wrapper: clientWrapper(client, "UTC"),
    })
    expect(result.current.selectedGroup).toBe("group-a")
    expect(result.current.hasToday).toBe(true)
    expect(result.current.todayIdx).toBe(0)
    expect(lessonIds(result.current.todayLessons)).toEqual(["odd-now", "odd-next"])
    expect(result.current.currentLesson?.id).toBe("odd-now")
    expect(result.current.nextLesson?.id).toBe("odd-next")

    for (const offset of [1, 2, -1]) {
      act(() => useScheduleUIStore.getState().setWeekOffset(offset))
      expect(result.current.hasToday).toBe(false)
      expect(result.current.todayIdx).toBe(-1)
      expect(lessonIds(result.current.todayLessons)).toEqual(["odd-now", "odd-next"])
      expect(result.current.currentLesson?.id).toBe("odd-now")
      expect(result.current.nextLesson?.id).toBe("odd-next")
    }
  })

  it("gates today state and follows shown-week parity for a teacher switching groups", () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    // Monday 2026-06-15 at 09:30 UTC is ISO week 25 (odd); weekOffset 1 is week 26 (even).
    vi.setSystemTime(new Date("2026-06-15T09:30:00.000Z"))

    const teacher = makeUser({ id: "teacher-week-offset", role: "teacher", group_id: null })
    useAuthStore.setState({ user: teacher, loading: false })
    const client = makeClient()
    seedSchedule(
      client,
      [
        { id: "group-a", name: "Group A" },
        { id: "group-b", name: "Group B" },
      ],
      {
        "group-a": [
          makeLesson({
            id: "a-mon-odd",
            group_id: "group-a",
            weekday: "monday",
            parity: "odd",
            start_time: "09:00",
            end_time: "10:30",
          }),
        ],
        "group-b": [
          makeLesson({
            id: "b-mon-even",
            group_id: "group-b",
            weekday: "monday",
            parity: "even",
            start_time: "09:00",
            end_time: "10:30",
          }),
          makeLesson({
            id: "b-mon-odd",
            group_id: "group-b",
            weekday: "monday",
            parity: "odd",
            start_time: "11:00",
            end_time: "12:30",
          }),
        ],
      }
    )

    const { result } = renderHook(() => useScheduleData(), {
      wrapper: clientWrapper(client, "UTC"),
    })
    expect(result.current.selectedGroup).toBe("group-a")

    act(() => result.current.setSelectedGroup("group-b"))
    expect(result.current.selectedGroup).toBe("group-b")

    act(() => useScheduleUIStore.getState().setWeekOffset(1))
    expect(result.current.currentParity).toBe("even")
    expect(lessonIds(result.current.schedule)).toEqual(["b-mon-even"])
    expect(result.current.hasToday).toBe(false)
    expect(result.current.todayIdx).toBe(-1)
    expect(lessonIds(result.current.todayLessons)).toEqual(["b-mon-odd"])
    expect(result.current.currentLesson).toBeNull()
    expect(result.current.nextLesson?.id).toBe("b-mon-odd")
    expect(result.current.timeLeftShort).not.toBe("")
  })

  it("marks lessonDaysForMonth using each date's own ISO parity independent of week offset or manual parity", () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    // Monday 2026-06-15 is ISO week 25 (odd) in UTC.
    vi.setSystemTime(new Date("2026-06-15T12:00:00.000Z"))

    const owner = makeUser({ id: "student-month-parity", role: "student", group_id: "group-a" })
    useAuthStore.setState({ user: owner, loading: false })
    const client = makeClient()
    seedSchedule(client, [{ id: "group-a", name: "Group A" }], {
      "group-a": [
        makeLesson({ id: "mon-odd", weekday: "monday", parity: "odd" }),
        makeLesson({ id: "tue-even", weekday: "tuesday", parity: "even" }),
        makeLesson({ id: "wed-both", weekday: "wednesday", parity: "both" }),
        makeLesson({ id: "bad-day", weekday: "not-a-day", parity: "both" }),
      ],
    })

    const { result } = renderHook(() => useScheduleData(), {
      wrapper: clientWrapper(client, "UTC"),
    })
    expect(result.current.selectedGroup).toBe("group-a")

    const expectedJuneDays = [1, 3, 9, 10, 15, 17, 23, 24, 29]
    const juneMonth = new Date(2026, 5, 1)

    expect(sortedDays(result.current.lessonDaysForMonth(juneMonth))).toEqual(expectedJuneDays)

    act(() => useScheduleUIStore.getState().setWeekOffset(1))
    expect(sortedDays(result.current.lessonDaysForMonth(juneMonth))).toEqual(expectedJuneDays)

    act(() => result.current.setCurrentParity("odd"))
    expect(sortedDays(result.current.lessonDaysForMonth(juneMonth))).toEqual(expectedJuneDays)
  })

  it("marks lessonDaysForMonth accurately across the year boundary from ISO week 53 to week 1", () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.setSystemTime(new Date("2026-12-28T12:00:00.000Z"))

    const owner = makeUser({ id: "student-jan-2027", role: "student", group_id: "group-a" })
    useAuthStore.setState({ user: owner, loading: false })
    const client = makeClient()
    seedSchedule(client, [{ id: "group-a", name: "Group A" }], {
      "group-a": [
        makeLesson({ id: "fri-odd", weekday: "friday", parity: "odd" }),
        makeLesson({ id: "tue-even", weekday: "tuesday", parity: "even" }),
      ],
    })

    const { result } = renderHook(() => useScheduleData(), {
      wrapper: clientWrapper(client, "UTC"),
    })
    expect(result.current.selectedGroup).toBe("group-a")

    // Odd Fridays: 1 (wk 53), 8 (wk 1), 22 (wk 3). Even Tuesdays: 12 (wk 2), 26 (wk 4).
    expect(sortedDays(result.current.lessonDaysForMonth(new Date(2027, 0, 1)))).toEqual([
      1, 8, 12, 22, 26,
    ])
  })

  it("falls back to filteredSchedule in lessonDaysForMonth when campus timezone is unknown", () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.setSystemTime(new Date("2026-06-15T12:00:00.000Z"))
    stubPendingFetch()

    const owner = makeUser({ id: "student-month-tz-null", role: "student", group_id: "group-a" })
    useAuthStore.setState({ user: owner, loading: false })
    const client = makeClient()
    seedSchedule(client, [{ id: "group-a", name: "Group A" }], {
      "group-a": [
        makeLesson({ id: "mon-odd", weekday: "monday", parity: "odd" }),
        makeLesson({ id: "tue-even", weekday: "tuesday", parity: "even" }),
        makeLesson({ id: "wed-both", weekday: "wednesday", parity: "both" }),
        makeLesson({ id: "bad-day", weekday: "not-a-day", parity: "both" }),
      ],
    })

    const { result } = renderHook(() => useScheduleData(), {
      wrapper: clientWrapper(client, null),
    })
    expect(result.current.selectedGroup).toBe("group-a")

    const juneMonth = new Date(2026, 5, 1)
    expect(sortedDays(result.current.lessonDaysForMonth(juneMonth))).toEqual([
      1, 2, 3, 8, 9, 10, 15, 16, 17, 22, 23, 24, 29, 30,
    ])

    act(() => result.current.setCurrentParity("odd"))
    expect(sortedDays(result.current.lessonDaysForMonth(juneMonth))).toEqual([
      1, 3, 8, 10, 15, 17, 22, 24, 29,
    ])
  })
})
