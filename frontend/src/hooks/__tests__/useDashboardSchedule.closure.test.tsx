import { createElement, type PropsWithChildren } from "react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act, renderHook, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const { mockGet } = vi.hoisted(() => ({
  mockGet: vi.fn(),
}))

vi.mock("@/api/client", () => ({
  default: { get: mockGet },
}))

import {
  createScheduleQueryOptions,
  prefetchDashboardSchedule,
  useDashboardSchedule,
  type DashboardLesson,
} from "@/hooks/useDashboardSchedule"
import type { User } from "@/types/User"
import type { UserState } from "@/types/Auth"
import { useAuthStore } from "@/stores/useAuthStore"
import { etagCache } from "@/api/interceptors/etagCache"

const studentRole = "student" as User["role"]
const adminRole = "admin" as User["role"]
const lesson: DashboardLesson = {
  id: "lesson-1",
  subject: "Algorithms",
  teacher: "Ada Lovelace",
  room: "A-101",
  lesson_type: "lecture",
  weekday: "monday",
  start_time: "09:00",
  end_time: "10:30",
  parity: "both",
}

const queryContext = (signal?: AbortSignal) => ({ signal })

function createClient() {
  return new QueryClient({ defaultOptions: { queries: { retry: false } } })
}

function Wrapper({ children, client }: PropsWithChildren<{ client: QueryClient }>) {
  return createElement(QueryClientProvider, { client }, children)
}

describe("useDashboardSchedule closure", () => {
  beforeEach(() => {
    mockGet.mockReset()
    useAuthStore.setState({ user: { id: "dashboard-test-user" } as UserState, loading: false })
  })

  afterEach(() => {
    act(() => useAuthStore.setState({ user: null, loading: true }))
  })

  it("short-circuits non-student and missing-group requests", async () => {
    const client = createClient()
    const nonStudent = createScheduleQueryOptions(client, adminRole, "group-1")
    const missingGroup = createScheduleQueryOptions(client, studentRole, null)

    expect(nonStudent.enabled).toBe(false)
    expect(await nonStudent.queryFn?.(queryContext())).toEqual([])
    expect(await missingGroup.queryFn?.(queryContext())).toEqual([])
    expect(mockGet).not.toHaveBeenCalled()
  })

  it("loads and sanitizes a successful schedule response", async () => {
    mockGet.mockResolvedValueOnce({ status: 200, data: [lesson, null, false] })
    const client = createClient()
    const options = createScheduleQueryOptions(client, studentRole, "group-1")
    const controller = new AbortController()

    expect(options.enabled).toBe(true)
    expect(await options.queryFn?.(queryContext(controller.signal))).toEqual([lesson])
    expect(mockGet).toHaveBeenCalledWith(
      "/schedule/group-1",
      expect.objectContaining({
        signal: controller.signal,
        etagCacheKey: "schedule:group:group-1",
      })
    )
    const requestConfig = mockGet.mock.calls[0]?.[1] as {
      validateStatus: (status: number) => boolean
    }
    expect(requestConfig.validateStatus(200)).toBe(true)
    expect(requestConfig.validateStatus(304)).toBe(true)
    expect(requestConfig.validateStatus(399)).toBe(false)
    expect(requestConfig.validateStatus(199)).toBe(false)
    expect(requestConfig.validateStatus(400)).toBe(false)

    mockGet.mockResolvedValueOnce({ status: 200, data: { unexpected: true } })
    expect(await options.queryFn?.(queryContext())).toEqual([])
  })

  it("uses cached data for a not-modified or recoverable failure", async () => {
    const client = createClient()
    const options = createScheduleQueryOptions(client, studentRole, 42)
    client.setQueryData(options.queryKey, [lesson])

    mockGet.mockResolvedValueOnce({ status: 304, data: [] })
    expect(await options.queryFn?.(queryContext())).toEqual([lesson])

    mockGet.mockRejectedValueOnce(new Error("temporary outage"))
    expect(await options.queryFn?.(queryContext())).toEqual([lesson])

    client.removeQueries({ queryKey: options.queryKey })
    mockGet.mockResolvedValueOnce({ status: 304, data: [] })
    await expect(options.queryFn?.(queryContext())).rejects.toThrow("304 Not Modified")

    expect(options.placeholderData([lesson])).toEqual([lesson])
    expect(options.placeholderData(undefined)).toEqual([])
  })

  it("rethrows aborted and uncached failures", async () => {
    const client = createClient()
    const options = createScheduleQueryOptions(client, studentRole, "group-2")
    const aborted = new Error("aborted")
    const controller = new AbortController()
    controller.abort()
    mockGet.mockRejectedValueOnce(aborted)
    await expect(options.queryFn?.(queryContext(controller.signal))).rejects.toBe(aborted)

    const uncached = new Error("uncached outage")
    mockGet.mockRejectedValueOnce(uncached)
    await expect(options.queryFn?.(queryContext())).rejects.toBe(uncached)
  })

  it("serves a fetched schedule from the cache for about a minute before asking again", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] })
    try {
      mockGet.mockResolvedValue({ status: 200, data: [lesson] })
      const client = createClient()
      const options = createScheduleQueryOptions(client, studentRole, "group-1")

      await client.fetchQuery(options)
      expect(mockGet).toHaveBeenCalledTimes(1)

      await vi.advanceTimersByTimeAsync(55_000)
      await client.fetchQuery(options)
      expect(mockGet).toHaveBeenCalledTimes(1)

      await vi.advanceTimersByTimeAsync(10_000)
      await client.fetchQuery(options)
      expect(mockGet).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it("keeps an unused schedule in the cache for several minutes and then forgets it", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] })
    try {
      mockGet.mockResolvedValue({ status: 200, data: [lesson] })
      const client = createClient()
      const options = createScheduleQueryOptions(client, studentRole, "group-1")

      await client.fetchQuery(options)

      await vi.advanceTimersByTimeAsync(9 * 60_000)
      expect(client.getQueryData(options.queryKey)).toEqual([lesson])

      await vi.advanceTimersByTimeAsync(2 * 60_000)
      expect(client.getQueryData(options.queryKey)).toBeUndefined()
    } finally {
      vi.useRealTimers()
    }
  })

  it("prefetches through the same query options and supports the React hook", async () => {
    mockGet.mockResolvedValue({ status: 200, data: [lesson] })
    const client = createClient()
    await expect(prefetchDashboardSchedule(client, studentRole, "group-3")).resolves.toBeUndefined()
    expect(mockGet).toHaveBeenCalledWith("/schedule/group-3", expect.any(Object))

    const { result } = renderHook(() => useDashboardSchedule(studentRole, "group-3"), {
      wrapper: ({ children }) => createElement(Wrapper, { client }, children),
    })
    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    expect(result.current.data).toEqual([lesson])
  })
})

describe("useDashboardSchedule edge contracts", () => {
  // Verify 304 ETag retention/eviction, abort priority, and default anonymous language.
  beforeEach(() => {
    mockGet.mockReset()
  })

  it("keeps the etag when 304 reuses cached schedule data and deletes it when uncached", async () => {
    const client = createClient()
    const options = createScheduleQueryOptions(client, studentRole, 42)
    client.setQueryData(options.queryKey, [lesson])
    etagCache.set("schedule:group:42", '"schedule-etag-v1"')

    mockGet.mockResolvedValueOnce({ status: 304, data: [] })
    await expect(options.queryFn(queryContext())).resolves.toEqual([lesson])
    expect(etagCache.get("schedule:group:42")).toBe('"schedule-etag-v1"')

    client.removeQueries({ queryKey: options.queryKey })
    mockGet.mockResolvedValueOnce({ status: 304, data: [] })
    await expect(options.queryFn(queryContext())).rejects.toThrow("304 Not Modified")
    expect(etagCache.get("schedule:group:42")).toBeUndefined()
  })

  it("rethrows aborted requests even when cached schedule data is present", async () => {
    const client = createClient()
    const options = createScheduleQueryOptions(client, studentRole, "group-aborted")
    client.setQueryData(options.queryKey, [lesson])

    const aborted = new Error("aborted with cache")
    const controller = new AbortController()
    controller.abort()
    mockGet.mockRejectedValueOnce(aborted)

    await expect(options.queryFn(queryContext(controller.signal))).rejects.toBe(aborted)
  })

  it("defaults anonymous schedule requests to Russian Accept-Language when language is omitted", async () => {
    const groupUuid = "00000000-0000-0000-0000-000000000001"
    const fetchMock = vi.fn<typeof fetch>(
      async () => new Response(JSON.stringify([lesson]), { status: 200 })
    )
    vi.stubGlobal("fetch", fetchMock)
    vi.resetModules()
    vi.doMock("@/api/client", async () => {
      const actual = await vi.importActual<typeof import("@/api/client")>("@/api/client")
      return {
        default: { get: mockGet },
        fetchAnonymousGroupSchedule: actual.fetchAnonymousGroupSchedule,
      }
    })

    try {
      const { createScheduleQueryOptions: createFreshOptions } =
        await import("@/hooks/useDashboardSchedule")
      const options = createFreshOptions(createClient(), studentRole, groupUuid, true)

      await expect(options.queryFn(queryContext())).resolves.toEqual([lesson])
      expect(fetchMock).toHaveBeenCalledOnce()
      const headers = new Headers(fetchMock.mock.calls[0]?.[1]?.headers)
      expect(headers.get("Accept-Language")).toBe("ru")
    } finally {
      vi.unstubAllGlobals()
      vi.doMock("@/api/client", () => ({
        default: { get: mockGet },
      }))
      vi.resetModules()
    }
  })
})
