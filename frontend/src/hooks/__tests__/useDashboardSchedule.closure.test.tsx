import { createElement, type PropsWithChildren } from "react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act, renderHook, waitFor } from "@testing-library/react"
import { I18nextProvider } from "react-i18next"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const { mockGet } = vi.hoisted(() => ({
  mockGet: vi.fn(),
}))

vi.mock("@/api/client", () => ({
  default: { get: mockGet },
}))

import {
  createScheduleQueryOptions,
  useDashboardSchedule,
  type DashboardLesson,
} from "@/hooks/useDashboardSchedule"
import type { User } from "@/types/User"
import type { UserState } from "@/types/Auth"
import { useAuthStore } from "@/stores/useAuthStore"
import { etagCache } from "@/api/interceptors/etagCache"
import globalI18n, { createI18nInstance } from "@/i18n/config"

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
        etagCacheKey: "schedule:group:group-1:ru",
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

    expect(options.placeholderData([lesson])).toEqual([])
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

  it("supports the React hook", async () => {
    mockGet.mockResolvedValue({ status: 200, data: [lesson] })
    const client = createClient()
    const { result } = renderHook(() => useDashboardSchedule(studentRole, "group-3"), {
      wrapper: ({ children }) => createElement(Wrapper, { client }, children),
    })
    await waitFor(() => expect(result.current.data).toEqual([lesson]))
    expect(result.current.isSuccess).toBe(true)
    expect(mockGet).toHaveBeenCalledWith("/schedule/group-3", expect.any(Object))
  })

  it("clears previous group lessons while the next group schedule request is pending", async () => {
    const groupBLesson: DashboardLesson = { ...lesson, id: "lesson-2", subject: "Networks" }
    let resolveGroupB: ((value: { status: number; data: DashboardLesson[] }) => void) | undefined
    const pendingGroupB = new Promise<{ status: number; data: DashboardLesson[] }>((resolve) => {
      resolveGroupB = resolve
    })
    let groupBRequested = false

    mockGet.mockImplementation((url: string) => {
      if (url === "/schedule/group-A") {
        return Promise.resolve({ status: 200, data: [lesson] })
      }
      if (url === "/schedule/group-B") {
        groupBRequested = true
        return pendingGroupB
      }
      return Promise.resolve({ status: 200, data: [] })
    })

    const client = createClient()
    try {
      const { result, rerender } = renderHook(
        ({ groupId }: { groupId: string }) => useDashboardSchedule(studentRole, groupId),
        {
          initialProps: { groupId: "group-A" },
          wrapper: ({ children }) => createElement(Wrapper, { client }, children),
        }
      )

      await waitFor(() => expect(result.current.data).toEqual([lesson]))

      rerender({ groupId: "group-B" })
      await waitFor(() => expect(groupBRequested).toBe(true))
      expect(result.current.data).toEqual([])

      resolveGroupB?.({ status: 200, data: [groupBLesson] })
      await waitFor(() => expect(result.current.data).toEqual([groupBLesson]))
    } finally {
      resolveGroupB?.({ status: 200, data: [groupBLesson] })
    }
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
    etagCache.set("schedule:group:42:ru", '"schedule-etag-v1"')

    mockGet.mockResolvedValueOnce({ status: 304, data: [] })
    await expect(options.queryFn(queryContext())).resolves.toEqual([lesson])
    expect(etagCache.get("schedule:group:42:ru")).toBe('"schedule-etag-v1"')

    client.removeQueries({ queryKey: options.queryKey })
    mockGet.mockResolvedValueOnce({ status: 304, data: [] })
    await expect(options.queryFn(queryContext())).rejects.toThrow("304 Not Modified")
    expect(etagCache.get("schedule:group:42:ru")).toBeUndefined()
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

  it("uses distinct query and etag cache keys per language and refetches on language change", async () => {
    const client = createClient()
    const ruOptions = createScheduleQueryOptions(client, studentRole, "group-1", false, "ru")
    const enOptions = createScheduleQueryOptions(client, studentRole, "group-1", false, "en")

    expect(ruOptions.queryKey).not.toEqual(enOptions.queryKey)

    mockGet.mockResolvedValueOnce({ status: 200, data: [lesson] })
    mockGet.mockResolvedValueOnce({
      status: 200,
      data: [{ ...lesson, lesson_type_display: "Lecture" }],
    })

    await ruOptions.queryFn(queryContext())
    await enOptions.queryFn(queryContext())

    expect(mockGet).toHaveBeenNthCalledWith(
      1,
      "/schedule/group-1",
      expect.objectContaining({
        etagCacheKey: expect.stringContaining(":ru"),
      })
    )
    expect(mockGet).toHaveBeenNthCalledWith(
      2,
      "/schedule/group-1",
      expect.objectContaining({
        etagCacheKey: expect.stringContaining(":en"),
      })
    )

    mockGet.mockReset()
    const hookClient = createClient()
    const i18n = createI18nInstance("ru")
    const ruLessons: DashboardLesson[] = [{ ...lesson, lesson_type_display: "Лекция" }]
    const enLessons: DashboardLesson[] = [{ ...lesson, lesson_type_display: "Lecture" }]
    mockGet.mockResolvedValueOnce({ status: 200, data: ruLessons })
    mockGet.mockResolvedValueOnce({ status: 200, data: enLessons })

    useAuthStore.setState({ user: { id: "dashboard-test-user" } as UserState, loading: false })
    try {
      const { result } = renderHook(() => useDashboardSchedule(studentRole, "group-lang"), {
        wrapper: ({ children }) =>
          createElement(
            I18nextProvider,
            { i18n },
            createElement(Wrapper, { client: hookClient }, children)
          ),
      })

      await waitFor(() => expect(result.current.data).toEqual(ruLessons))

      await act(async () => {
        await i18n.changeLanguage("en")
      })

      await waitFor(() => expect(result.current.data).toEqual(enLessons))
      expect(mockGet).toHaveBeenCalledTimes(2)
      expect(mockGet).toHaveBeenNthCalledWith(
        1,
        "/schedule/group-lang",
        expect.objectContaining({
          etagCacheKey: expect.stringContaining(":ru"),
        })
      )
      expect(mockGet).toHaveBeenNthCalledWith(
        2,
        "/schedule/group-lang",
        expect.objectContaining({
          etagCacheKey: expect.stringContaining(":en"),
        })
      )
    } finally {
      act(() => useAuthStore.setState({ user: null, loading: true }))
    }
  })

  it("normalizes an unsupported i18n language to Russian for request and cache keys", async () => {
    const hookClient = createClient()
    const i18n = createI18nInstance("ru")
    Object.defineProperty(i18n, "language", {
      configurable: true,
      writable: true,
      value: "fr",
    })
    expect(i18n.language).toBe("fr")
    mockGet.mockResolvedValueOnce({ status: 200, data: [lesson] })
    useAuthStore.setState({ user: { id: "dashboard-test-user" } as UserState, loading: false })
    try {
      const { result } = renderHook(() => useDashboardSchedule(studentRole, "group-raw"), {
        wrapper: ({ children }) =>
          createElement(
            I18nextProvider,
            { i18n },
            createElement(Wrapper, { client: hookClient }, children)
          ),
      })

      await waitFor(() => expect(result.current.data).toEqual([lesson]))
      expect(mockGet).toHaveBeenCalledWith(
        "/schedule/group-raw",
        expect.objectContaining({
          etagCacheKey: "schedule:group:group-raw:ru",
        })
      )
      const cache = hookClient.getQueryCache()
      expect(cache.getAll().map((query) => query.queryKey)).toEqual([
        ["dashboard", "schedule", studentRole, "group-raw", "ru"],
      ])
    } finally {
      act(() => useAuthStore.setState({ user: null, loading: true }))
    }
  })

  it("uses the SSR language getter over the i18n language", async () => {
    const hookClient = createClient()
    const i18n = createI18nInstance("ru")
    const ssrGlobal = globalThis as { __ssrLangGetter__?: () => string | undefined }
    const hadGetter = Object.prototype.hasOwnProperty.call(ssrGlobal, "__ssrLangGetter__")
    const previousGetter = ssrGlobal.__ssrLangGetter__
    mockGet.mockResolvedValueOnce({ status: 200, data: [lesson] })
    useAuthStore.setState({ user: { id: "dashboard-test-user" } as UserState, loading: false })
    try {
      ssrGlobal.__ssrLangGetter__ = () => "en"
      const { result } = renderHook(() => useDashboardSchedule(studentRole, "group-ssr"), {
        wrapper: ({ children }) =>
          createElement(
            I18nextProvider,
            { i18n },
            createElement(Wrapper, { client: hookClient }, children)
          ),
      })

      await waitFor(() => expect(result.current.data).toEqual([lesson]))
      expect(mockGet).toHaveBeenCalledWith(
        "/schedule/group-ssr",
        expect.objectContaining({
          etagCacheKey: "schedule:group:group-ssr:en",
        })
      )
      const cache = hookClient.getQueryCache()
      expect(cache.getAll().map((query) => query.queryKey)).toEqual([
        ["dashboard", "schedule", studentRole, "group-ssr", "en"],
      ])
    } finally {
      if (hadGetter) {
        ssrGlobal.__ssrLangGetter__ = previousGetter
      } else {
        Reflect.deleteProperty(ssrGlobal, "__ssrLangGetter__")
      }
      act(() => useAuthStore.setState({ user: null, loading: true }))
    }
  })

  it("falls back to the stored loader language when the i18n language is empty", async () => {
    const hookClient = createClient()
    const i18n = createI18nInstance("ru")
    Object.defineProperty(i18n, "language", {
      configurable: true,
      writable: true,
      value: "",
    })
    expect(i18n.language).toBe("")
    const previousStored = localStorage.getItem("ue:language")
    mockGet.mockResolvedValueOnce({ status: 200, data: [lesson] })
    useAuthStore.setState({ user: { id: "dashboard-test-user" } as UserState, loading: false })
    try {
      localStorage.setItem("ue:language", "en")
      const { result } = renderHook(() => useDashboardSchedule(studentRole, "group-empty-lang"), {
        wrapper: ({ children }) =>
          createElement(
            I18nextProvider,
            { i18n },
            createElement(Wrapper, { client: hookClient }, children)
          ),
      })

      await waitFor(() => expect(result.current.data).toEqual([lesson]))
      expect(mockGet).toHaveBeenCalledWith(
        "/schedule/group-empty-lang",
        expect.objectContaining({
          etagCacheKey: "schedule:group:group-empty-lang:en",
        })
      )
      const cache = hookClient.getQueryCache()
      expect(cache.getAll().map((query) => query.queryKey)).toEqual([
        ["dashboard", "schedule", studentRole, "group-empty-lang", "en"],
      ])
    } finally {
      if (previousStored === null) {
        localStorage.removeItem("ue:language")
      } else {
        localStorage.setItem("ue:language", previousStored)
      }
      act(() => useAuthStore.setState({ user: null, loading: true }))
    }
  })

  it("sends Accept-Language matching the query language when global i18n differs", async () => {
    const previousLanguage = globalI18n.language
    try {
      await globalI18n.changeLanguage("ru")
      expect(globalI18n.language).toBe("ru")
      const client = createClient()
      const enOptions = createScheduleQueryOptions(client, studentRole, "group-1", false, "en")
      mockGet.mockResolvedValueOnce({ status: 200, data: [lesson] })

      await expect(enOptions.queryFn(queryContext())).resolves.toEqual([lesson])
      expect(mockGet).toHaveBeenCalledWith(
        "/schedule/group-1",
        expect.objectContaining({
          etagCacheKey: "schedule:group:group-1:en",
          headers: { "Accept-Language": "en" },
        })
      )
    } finally {
      await globalI18n.changeLanguage(previousLanguage)
    }
  })
})
