// Behavioral tests for useScheduleData refresh recovery and identity checks on error paths.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act, cleanup, renderHook } from "@testing-library/react"
import type { PropsWithChildren } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { pageScheduleQueryOptions, scheduleGroupsQueryOptions } from "@/api/hooks/schedule"
import { setQueryCacheIdentity } from "@/app/queryClient"
import type { Lesson, ScheduleGroup } from "@/components/schedule/scheduleUtils"
import type { ScheduleDoc } from "@/db/lazy"
import { useScheduleData } from "@/hooks/useScheduleData"
import { acceptBrowserSessionGeneration } from "@/stores/sessionEpoch"
import { useAuthStore } from "@/stores/useAuthStore"
import type { User } from "@/types/User"

type ApiClientModule = typeof import("@/api/client")

type FakeDatabase = {
  schedule: {
    bulkUpsert: (docs: ScheduleDoc[]) => Promise<void>
  }
}

const hoisted = vi.hoisted(() => ({
  apiGet: vi.fn<(url: string, config?: unknown) => Promise<{ data: unknown; status?: number }>>(),
  getDatabaseLazily: vi.fn<() => Promise<FakeDatabase>>(),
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

vi.mock("@/db/lazy", () => ({
  getDatabaseLazily: hoisted.getDatabaseLazily,
}))

const GENERATION_KEY = "ecosystem.session.generation.v1"

const sampleGroup: ScheduleGroup = { id: "group-a", name: "Group A" }

const sampleLesson: Lesson = {
  id: "lesson-1",
  weekday: "monday",
  parity: "both",
  start_time: "09:00",
  end_time: "10:00",
  subject: "Linear Algebra",
  teacher: "Instructor",
  room: "101",
  lesson_type: "lecture",
  group_id: "group-a",
}

function makeUser(overrides: Partial<User> & { id: string }): User {
  return {
    email: `${overrides.id}@example.invalid`,
    is_active: true,
    role: "student",
    group_id: null,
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

function clientWrapper(client: QueryClient) {
  return function Wrapper({ children }: PropsWithChildren) {
    return <QueryClientProvider client={client}>{children}</QueryClientProvider>
  }
}

function setSessionGeneration(nonce: string, hash: string | null = null) {
  window.localStorage.setItem(GENERATION_KEY, JSON.stringify({ nonce, hash }))
}

function serverError(): Error {
  return Object.assign(new Error("Request failed with status code 500"), {
    response: { status: 500 },
  })
}

function countGets(url: string): number {
  return hoisted.apiGet.mock.calls.filter(([requestedUrl]) => requestedUrl === url).length
}

describe("useScheduleData — groups retry and refresh recovery", () => {
  beforeEach(() => {
    vi.useFakeTimers()
    hoisted.apiGet.mockReset()
    hoisted.getDatabaseLazily.mockReset()
    hoisted.getDatabaseLazily.mockResolvedValue({
      schedule: { bulkUpsert: vi.fn().mockResolvedValue(undefined) },
    })
    window.localStorage.clear()
    acceptBrowserSessionGeneration()
    setQueryCacheIdentity(null)
    useAuthStore.setState({ user: null, loading: false })
  })

  afterEach(() => {
    vi.useRealTimers()
    cleanup()
    useAuthStore.setState({ user: null, loading: true })
    setQueryCacheIdentity(null)
    window.localStorage.clear()
    acceptBrowserSessionGeneration()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it("recovers from initial groups failure and loads the schedule on refresh", async () => {
    const student = makeUser({ id: "student-1", role: "student", group_id: "group-a" })
    useAuthStore.setState({ user: student, loading: false })
    setQueryCacheIdentity(student.id)

    let groupsAttempt = 0
    hoisted.apiGet.mockImplementation((url: string) => {
      if (url === "/groups") {
        groupsAttempt += 1
        if (groupsAttempt <= 3) return Promise.reject(serverError())
        return Promise.resolve({ data: [sampleGroup], status: 200 })
      }
      if (url === "/schedule/group-a") {
        return Promise.resolve({ data: [sampleLesson], status: 200 })
      }
      return Promise.reject(new Error(`Unexpected GET ${url}`))
    })

    const client = makeClient()
    const { result } = renderHook(() => useScheduleData(), { wrapper: clientWrapper(client) })

    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_100)
    })

    expect(countGets("/groups")).toBe(3)
    expect(result.current.error).not.toBeNull()
    expect(result.current.groups).toEqual([])
    expect(result.current.selectedGroup).toBeNull()
    expect(result.current.schedule).toEqual([])

    act(() => {
      result.current.refresh()
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_100)
    })

    expect(countGets("/groups")).toBe(4)
    expect(result.current.error).toBeNull()
    expect(result.current.groups).toEqual([sampleGroup])
    expect(result.current.selectedGroup).toBe("group-a")
    expect(countGets("/schedule/group-a")).toBe(1)
    expect(result.current.schedule).toEqual([
      expect.objectContaining({ id: sampleLesson.id, subject: sampleLesson.subject }),
    ])
  })

  it("refetches groups and schedule and invalidates own lessons after a groups refetch error", async () => {
    const teacher = makeUser({ id: "teacher-1", role: "teacher", group_id: null })
    useAuthStore.setState({ user: teacher, loading: false })
    setQueryCacheIdentity(teacher.id)

    const groupsKey = scheduleGroupsQueryOptions().queryKey
    const scheduleKey = pageScheduleQueryOptions("group-a").queryKey
    const ownLessonsKey = ["schedule", "own-lessons", "teacher-1", "en"] as const

    const client = makeClient()
    client.setQueryData(groupsKey, [sampleGroup])
    client.setQueryData(scheduleKey, [sampleLesson])

    hoisted.apiGet.mockImplementation((url: string) => {
      if (url === "/groups") return Promise.reject(serverError())
      return Promise.reject(new Error(`Unexpected GET ${url}`))
    })

    const { result } = renderHook(() => useScheduleData(), { wrapper: clientWrapper(client) })
    expect(result.current.selectedGroup).toBe("group-a")
    expect(result.current.error).toBeNull()

    await act(async () => {
      const pendingRefetch = client.refetchQueries({ queryKey: groupsKey, exact: true })
      await vi.advanceTimersByTimeAsync(3_100)
      await pendingRefetch
    })

    expect(countGets("/groups")).toBe(3)
    expect(result.current.error).not.toBeNull()
    expect(result.current.selectedGroup).toBe("group-a")

    hoisted.apiGet.mockReset()
    hoisted.apiGet.mockImplementation((url: string) => {
      if (url === "/groups") return Promise.resolve({ data: [sampleGroup], status: 200 })
      if (url === "/schedule/group-a") return Promise.resolve({ data: [sampleLesson], status: 200 })
      return Promise.reject(new Error(`Unexpected GET ${url}`))
    })
    client.setQueryData(ownLessonsKey, [sampleLesson])
    expect(client.getQueryState(ownLessonsKey)?.isInvalidated).toBe(false)

    act(() => {
      result.current.refresh()
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_100)
    })

    expect(countGets("/groups")).toBe(1)
    expect(countGets("/schedule/group-a")).toBe(1)
    expect(client.getQueryState(ownLessonsKey)?.isInvalidated).toBe(true)
    expect(result.current.error).toBeNull()
  })

  it("does not invalidate queries from a stale refresh callback when no group is selected", async () => {
    setSessionGeneration("gen-a")
    acceptBrowserSessionGeneration()
    const student = makeUser({ id: "student-1", role: "student", group_id: "group-a" })
    useAuthStore.setState({ user: student, loading: false })
    setQueryCacheIdentity(student.id)

    hoisted.apiGet.mockRejectedValue(serverError())

    const client = makeClient()
    const { result } = renderHook(() => useScheduleData(), { wrapper: clientWrapper(client) })

    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_100)
    })

    expect(countGets("/groups")).toBe(3)
    expect(result.current.error).not.toBeNull()
    expect(result.current.selectedGroup).toBeNull()

    const staleRefresh = result.current.refresh
    const invalidateSpy = vi.spyOn(client, "invalidateQueries")

    setSessionGeneration("gen-b")

    act(() => {
      staleRefresh()
    })

    expect(invalidateSpy).not.toHaveBeenCalled()
  })
})
