// Integration tests verifying deriveNextLessonInfo stays anchored to the real week across week offsets.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act, cleanup, renderHook } from "@testing-library/react"
import type { PropsWithChildren } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { pageScheduleQueryOptions, scheduleGroupsQueryOptions } from "@/api/hooks/schedule"
import { setQueryCacheIdentity } from "@/app/queryClient"
import type { Lesson, ScheduleGroup } from "@/components/schedule/scheduleUtils"
import { CampusTimezoneProvider } from "@/contexts/CampusTimezoneContext"
import { deriveNextLessonInfo } from "@/hooks/useNextLesson"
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
    end_time: "10:30",
    subject: "Course",
    teacher: "Instructor",
    room: "ГУК-101",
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

function stubPendingFetch() {
  vi.stubGlobal(
    "fetch",
    vi.fn(() => new Promise<Response>(() => undefined))
  )
}

const WEEK_LESSONS: Lesson[] = [
  makeLesson({
    id: "odd-next",
    weekday: "monday",
    parity: "odd",
    start_time: "11:00",
    end_time: "12:30",
    room: "ПА-201",
    subject: "Odd Physics",
  }),
  makeLesson({
    id: "even-decoy",
    weekday: "monday",
    parity: "even",
    start_time: "10:00",
    end_time: "11:00",
    room: "ЛК-301",
    subject: "Even Chemistry",
  }),
]

describe("deriveNextLessonInfo — week offset independence", () => {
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

  it("returns the real-week next lesson for a student's own group at offsets 1 and -1", () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    // Monday 2026-06-15 at 09:30 UTC is ISO week 25 (odd).
    vi.setSystemTime(new Date("2026-06-15T09:30:00.000Z"))

    const owner = makeUser({ id: "student-next-lesson", role: "student", group_id: "group-a" })
    useAuthStore.setState({ user: owner, loading: false })
    setQueryCacheIdentity(owner.id)
    const client = makeClient()
    seedSchedule(client, [{ id: "group-a", name: "Group A" }], { "group-a": WEEK_LESSONS })

    const { result } = renderHook(
      () => {
        const { nextLesson, timeLeftShort, isOwnGroupSelected } = useScheduleData()
        return deriveNextLessonInfo(nextLesson, timeLeftShort, isOwnGroupSelected)
      },
      {
        wrapper: clientWrapper(client, "UTC"),
      }
    )

    for (const offset of [1, -1]) {
      act(() => useScheduleUIStore.getState().setWeekOffset(offset))
      expect(result.current).toEqual({
        building: "ПА",
        floor: 2,
        roomId: "ПА-201",
        subject: "Odd Physics",
        timeLeft: "1h 30min",
      })
    }
  })

  it("returns null for a teacher viewing a non-own group at week offset 1", () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.setSystemTime(new Date("2026-06-15T09:30:00.000Z"))

    const teacher = makeUser({ id: "teacher-next-lesson", role: "teacher", group_id: null })
    useAuthStore.setState({ user: teacher, loading: false })
    setQueryCacheIdentity(teacher.id)
    const client = makeClient()
    seedSchedule(client, [{ id: "group-a", name: "Group A" }], { "group-a": WEEK_LESSONS })

    act(() => useScheduleUIStore.getState().setWeekOffset(1))

    const { result } = renderHook(
      () => {
        const { nextLesson, timeLeftShort, isOwnGroupSelected } = useScheduleData()
        return deriveNextLessonInfo(nextLesson, timeLeftShort, isOwnGroupSelected)
      },
      {
        wrapper: clientWrapper(client, "UTC"),
      }
    )
    expect(result.current).toBeNull()
  })

  it("returns null when campus timezone is unknown at week offset 1", () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.setSystemTime(new Date("2026-06-15T09:30:00.000Z"))
    stubPendingFetch()

    const owner = makeUser({ id: "student-next-null-tz", role: "student", group_id: "group-a" })
    useAuthStore.setState({ user: owner, loading: false })
    setQueryCacheIdentity(owner.id)
    const client = makeClient()
    seedSchedule(client, [{ id: "group-a", name: "Group A" }], { "group-a": WEEK_LESSONS })

    act(() => useScheduleUIStore.getState().setWeekOffset(1))

    const { result } = renderHook(
      () => {
        const { nextLesson, timeLeftShort, isOwnGroupSelected } = useScheduleData()
        return deriveNextLessonInfo(nextLesson, timeLeftShort, isOwnGroupSelected)
      },
      {
        wrapper: clientWrapper(client, null),
      }
    )
    expect(result.current).toBeNull()
  })
})
