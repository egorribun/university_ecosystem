/**
 * @fileoverview Tests for activity.ts API hook exports.
 *
 * Coverage:
 *   - activityQueryKey(): cache key factory shape
 *   - activitySummaryOptions(): staleTime, gcTime, queryFn shape
 *   - useActivitySummaryQuery(): successful fetch, fallback path,
 *     partial-failure fallback, error propagation, enabled option
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { renderHook, waitFor } from "@testing-library/react"
import type { PropsWithChildren } from "react"
import { AxiosError, AxiosHeaders, CanceledError } from "axios"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

// ── Mock the axios-based API client ─────────────────────────────────────────
const apiMock = vi.hoisted(() => ({
  get: vi.fn(),
}))
vi.mock("@/api/client", () => ({ default: apiMock }))

import {
  ActivitySummaryUnavailableError,
  activityQueryKey,
  activitySummaryOptions,
  useActivitySummaryQuery,
  type ActivitySummaryEnvelope,
} from "@/api/hooks/activity"

// ── Helpers ─────────────────────────────────────────────────────────────────
const makeWrapper = (queryClient: QueryClient) => {
  const Wrapper = ({ children }: PropsWithChildren) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  )
  return Wrapper
}

const createQueryClient = () =>
  new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  })

const ATTENDANCE_STUB = { rate: 0.95, recentClasses: [] }
const GRADES_STUB = { average: 4.5, subjects: [] }
const PARTICIPATION_STUB = { score: 82, details: [] }

const FULL_ENVELOPE: ActivitySummaryEnvelope = {
  attendance: ATTENDANCE_STUB as never,
  grades: GRADES_STUB as never,
  participation: PARTICIPATION_STUB as never,
}

afterEach(() => {
  vi.restoreAllMocks()
})

// ── activityQueryKey ────────────────────────────────────────────────────────
describe("activityQueryKey", () => {
  it("returns ['activity', 'summary', period, language] tuple", () => {
    expect(activityQueryKey({ period: "30d", language: "ru" })).toEqual([
      "activity",
      "summary",
      "30d",
      "ru",
    ])
  })

  it("produces distinct keys for different periods", () => {
    const weekKey = activityQueryKey({ period: "30d", language: "ru" })
    const monthKey = activityQueryKey({ period: "90d", language: "ru" })
    expect(weekKey).not.toEqual(monthKey)
  })

  it("produces distinct keys for different languages", () => {
    const ruKey = activityQueryKey({ period: "30d", language: "ru" })
    const enKey = activityQueryKey({ period: "30d", language: "en" })
    expect(ruKey).not.toEqual(enKey)
  })
})

// ── activitySummaryOptions ──────────────────────────────────────────────────
describe("activitySummaryOptions", () => {
  it("queryKey matches activityQueryKey output for the same params", () => {
    const params = { period: "90d" as const, language: "en" }
    const opts = activitySummaryOptions(params)
    expect(opts.queryKey).toEqual(activityQueryKey(params))
  })

  it("staleTime is 60_000 (1 minute)", () => {
    const opts = activitySummaryOptions({ period: "30d", language: "ru" })
    expect(opts.staleTime).toBe(60_000)
  })

  it("gcTime is 5 * 60_000 (5 minutes)", () => {
    const opts = activitySummaryOptions({ period: "30d", language: "ru" })
    expect(opts.gcTime).toBe(5 * 60_000)
  })

  it("queryFn is callable", () => {
    const opts = activitySummaryOptions({ period: "30d", language: "ru" })
    expect(typeof opts.queryFn).toBe("function")
  })
})

// ── useActivitySummaryQuery: successful fetch ───────────────────────────────
describe("useActivitySummaryQuery", () => {
  let queryClient: QueryClient

  beforeEach(() => {
    queryClient = createQueryClient()
  })

  it("returns envelope data from /stats/summary on success", async () => {
    apiMock.get.mockResolvedValueOnce({ data: FULL_ENVELOPE })

    const { result } = renderHook(
      () => useActivitySummaryQuery({ period: "30d", language: "ru" }),
      { wrapper: makeWrapper(queryClient) }
    )

    expect(result.current.isLoading).toBe(true)

    await waitFor(() => expect(result.current.isSuccess).toBe(true))

    expect(result.current.data).toEqual(FULL_ENVELOPE)
    expect(apiMock.get).toHaveBeenCalledWith(
      "/stats/summary",
      expect.objectContaining({ params: { period: "30d" } })
    )
  })

  it("falls back to three individual endpoints when /stats/summary fails", async () => {
    apiMock.get
      .mockRejectedValueOnce(new Error("500 Internal Server Error"))
      .mockResolvedValueOnce({ data: ATTENDANCE_STUB })
      .mockResolvedValueOnce({ data: GRADES_STUB })
      .mockResolvedValueOnce({ data: PARTICIPATION_STUB })

    const { result } = renderHook(
      () => useActivitySummaryQuery({ period: "90d", language: "en" }),
      { wrapper: makeWrapper(queryClient) }
    )

    await waitFor(() => expect(result.current.isSuccess).toBe(true))

    expect(result.current.data).toEqual({
      attendance: ATTENDANCE_STUB,
      grades: GRADES_STUB,
      participation: PARTICIPATION_STUB,
    })

    // Primary + 3 fallback calls = 4 total
    expect(apiMock.get).toHaveBeenCalledTimes(4)
    expect(apiMock.get).toHaveBeenCalledWith(
      "/stats/attendance",
      expect.objectContaining({ params: { period: "90d" } })
    )
    expect(apiMock.get).toHaveBeenCalledWith(
      "/stats/grades",
      expect.objectContaining({ params: { period: "90d" } })
    )
    expect(apiMock.get).toHaveBeenCalledWith(
      "/stats/participation",
      expect.objectContaining({ params: { period: "90d" } })
    )
  })

  it("returns null for failed individual feeds in fallback path", async () => {
    apiMock.get
      .mockRejectedValueOnce(new Error("summary endpoint down"))
      .mockResolvedValueOnce({ data: ATTENDANCE_STUB })
      .mockRejectedValueOnce(new Error("grades service down"))
      .mockResolvedValueOnce({ data: PARTICIPATION_STUB })

    const { result } = renderHook(
      () => useActivitySummaryQuery({ period: "30d", language: "ru" }),
      { wrapper: makeWrapper(queryClient) }
    )

    await waitFor(() => expect(result.current.isSuccess).toBe(true))

    expect(result.current.data?.attendance).toEqual(ATTENDANCE_STUB)
    expect(result.current.data?.grades).toBeNull()
    expect(result.current.data?.participation).toEqual(PARTICIPATION_STUB)
  })

  it("returns null when attendance and participation fallback feeds fail", async () => {
    apiMock.get
      .mockRejectedValueOnce(new Error("summary endpoint down"))
      .mockRejectedValueOnce(new Error("attendance service down"))
      .mockResolvedValueOnce({ data: GRADES_STUB })
      .mockRejectedValueOnce(new Error("participation service down"))

    const { result } = renderHook(
      () => useActivitySummaryQuery({ period: "30d", language: "en" }),
      { wrapper: makeWrapper(queryClient) }
    )

    await waitFor(() => expect(result.current.isSuccess).toBe(true))

    expect(result.current.data).toEqual({
      attendance: null,
      grades: GRADES_STUB,
      participation: null,
    })
  })

  it("fails the query when every activity source is unavailable", async () => {
    apiMock.get.mockRejectedValue(new Error("service unavailable"))

    const { result } = renderHook(
      () => useActivitySummaryQuery({ period: "30d", language: "en" }),
      { wrapper: makeWrapper(queryClient) }
    )

    await waitFor(() => expect(result.current.isError).toBe(true))
    expect(result.current.error).toMatchObject({ name: "ActivitySummaryUnavailableError" })
  })

  it("does not fan out fallback requests after the active request is aborted", async () => {
    const controller = new AbortController()
    const canceled = Object.assign(new Error("canceled"), { name: "CanceledError" })
    apiMock.get.mockImplementationOnce(async () => {
      controller.abort()
      throw canceled
    })
    const options = activitySummaryOptions({ period: "30d", language: "en" })

    await expect(
      options.queryFn?.({
        queryKey: options.queryKey,
        signal: controller.signal,
        meta: undefined,
        client: queryClient,
      })
    ).rejects.toBe(canceled)
    expect(apiMock.get).toHaveBeenCalledTimes(1)
  })

  it("recognizes an Axios cancellation even before its AbortSignal flips", async () => {
    const canceled = new CanceledError("route changed")
    apiMock.get.mockRejectedValueOnce(canceled)
    const options = activitySummaryOptions({ period: "30d", language: "en" })

    await expect(
      options.queryFn?.({
        queryKey: options.queryKey,
        signal: new AbortController().signal,
        meta: undefined,
        client: queryClient,
      })
    ).rejects.toBe(canceled)

    expect(apiMock.get).toHaveBeenCalledTimes(1)
  })

  it("distinguishes an Axios cancellation marker from name-based fallbacks", async () => {
    const canceled = Object.assign(new Error("transport cancelled"), {
      __CANCEL__: true,
      name: "TransportCancelled",
    })
    apiMock.get.mockRejectedValueOnce(canceled)
    const options = activitySummaryOptions({ period: "30d", language: "en" })

    await expect(
      options.queryFn?.({
        queryKey: options.queryKey,
        signal: new AbortController().signal,
        meta: undefined,
        client: queryClient,
      })
    ).rejects.toBe(canceled)
    expect(apiMock.get).toHaveBeenCalledTimes(1)
  })

  it.each([
    Object.assign(new Error("aborted"), { name: "AbortError" }),
    Object.assign(new Error("cancelled"), { name: "CanceledError" }),
    Object.assign(new Error("cancelled"), { code: "ERR_CANCELED" }),
  ])("rethrows every cancellation marker without fallback fan-out [case %#]", async (canceled) => {
    apiMock.get.mockRejectedValueOnce(canceled)
    const options = activitySummaryOptions({ period: "30d", language: "en" })

    await expect(
      options.queryFn?.({
        queryKey: options.queryKey,
        signal: new AbortController().signal,
        meta: undefined,
        client: queryClient,
      })
    ).rejects.toBe(canceled)
    expect(apiMock.get).toHaveBeenCalledTimes(1)
  })

  it("treats a primitive primary rejection as an outage and uses healthy fallback feeds", async () => {
    apiMock.get
      .mockRejectedValueOnce("summary unavailable")
      .mockResolvedValueOnce({ data: ATTENDANCE_STUB })
      .mockRejectedValueOnce(new Error("grades unavailable"))
      .mockRejectedValueOnce(new Error("participation unavailable"))
    const options = activitySummaryOptions({ period: "30d", language: "en" })

    await expect(
      options.queryFn?.({
        queryKey: options.queryKey,
        signal: new AbortController().signal,
        meta: undefined,
        client: queryClient,
      })
    ).resolves.toEqual({ attendance: ATTENDANCE_STUB, grades: null, participation: null })
    expect(apiMock.get).toHaveBeenCalledTimes(4)
  })

  it("treats a null primary rejection as an outage and uses healthy fallback feeds", async () => {
    apiMock.get
      .mockRejectedValueOnce(null)
      .mockResolvedValueOnce({ data: ATTENDANCE_STUB })
      .mockResolvedValueOnce({ data: GRADES_STUB })
      .mockResolvedValueOnce({ data: PARTICIPATION_STUB })
    const options = activitySummaryOptions({ period: "30d", language: "en" })

    await expect(
      options.queryFn?.({
        queryKey: options.queryKey,
        signal: new AbortController().signal,
        meta: undefined,
        client: queryClient,
      })
    ).resolves.toEqual({
      attendance: ATTENDANCE_STUB,
      grades: GRADES_STUB,
      participation: PARTICIPATION_STUB,
    })
    expect(apiMock.get).toHaveBeenCalledTimes(4)
  })

  it("treats an undefined primary rejection as an outage and uses healthy fallback feeds", async () => {
    apiMock.get
      .mockRejectedValueOnce(undefined)
      .mockResolvedValueOnce({ data: ATTENDANCE_STUB })
      .mockResolvedValueOnce({ data: GRADES_STUB })
      .mockResolvedValueOnce({ data: PARTICIPATION_STUB })
    const options = activitySummaryOptions({ period: "30d", language: "en" })

    await expect(
      options.queryFn?.({
        queryKey: options.queryKey,
        signal: new AbortController().signal,
        meta: undefined,
        client: queryClient,
      })
    ).resolves.toEqual({
      attendance: ATTENDANCE_STUB,
      grades: GRADES_STUB,
      participation: PARTICIPATION_STUB,
    })
    expect(apiMock.get).toHaveBeenCalledTimes(4)
  })

  it("does not fail the whole summary when only attendance and grades fail", async () => {
    apiMock.get
      .mockRejectedValueOnce(new Error("summary endpoint down"))
      .mockRejectedValueOnce(new Error("attendance service down"))
      .mockRejectedValueOnce(new Error("grades service down"))
      .mockResolvedValueOnce({ data: PARTICIPATION_STUB })
    const options = activitySummaryOptions({ period: "30d", language: "en" })

    await expect(
      options.queryFn?.({
        queryKey: options.queryKey,
        signal: new AbortController().signal,
        meta: undefined,
        client: queryClient,
      })
    ).resolves.toEqual({
      attendance: null,
      grades: null,
      participation: PARTICIPATION_STUB,
    })
  })

  it("cancels an obsolete period request without starting fallback feeds", async () => {
    const canceled = Object.assign(new Error("period changed"), { name: "CanceledError" })
    apiMock.get.mockImplementation(
      (url: string, config: { params: { period: string }; signal?: AbortSignal }) => {
        if (url === "/stats/summary" && config.params.period === "30d") {
          return new Promise((_, reject) => {
            config.signal?.addEventListener("abort", () => reject(canceled), { once: true })
          })
        }
        return Promise.resolve({ data: FULL_ENVELOPE })
      }
    )

    const { result, rerender } = renderHook(
      ({ period }) => useActivitySummaryQuery({ period, language: "en" }),
      { initialProps: { period: "30d" as "30d" | "90d" }, wrapper: makeWrapper(queryClient) }
    )
    await waitFor(() => expect(apiMock.get).toHaveBeenCalledTimes(1))
    rerender({ period: "90d" })
    await waitFor(() => expect(result.current.isSuccess).toBe(true))

    expect(apiMock.get.mock.calls.map(([url]) => url)).toEqual(["/stats/summary", "/stats/summary"])
  })

  it("normalises missing envelope fields to null", async () => {
    apiMock.get.mockResolvedValueOnce({
      data: { attendance: ATTENDANCE_STUB },
    })

    const { result } = renderHook(
      () => useActivitySummaryQuery({ period: "30d", language: "ru" }),
      { wrapper: makeWrapper(queryClient) }
    )

    await waitFor(() => expect(result.current.isSuccess).toBe(true))

    expect(result.current.data?.grades).toBeNull()
    expect(result.current.data?.participation).toBeNull()
  })

  it("normalises an empty successful response body to a null envelope", async () => {
    apiMock.get.mockResolvedValueOnce({ data: undefined })
    const options = activitySummaryOptions({ period: "30d", language: "en" })

    await expect(
      options.queryFn?.({
        queryKey: options.queryKey,
        signal: new AbortController().signal,
        meta: undefined,
        client: queryClient,
      })
    ).resolves.toEqual({ attendance: null, grades: null, participation: null })
  })

  it("respects the enabled option (disabled does not fire fetch)", async () => {
    const { result } = renderHook(
      () => useActivitySummaryQuery({ period: "30d", language: "ru" }, { enabled: false }),
      { wrapper: makeWrapper(queryClient) }
    )

    // Should stay in idle state
    expect(result.current.fetchStatus).toBe("idle")
    expect(apiMock.get).not.toHaveBeenCalled()
  })

  const createHttpError = (status: number) => {
    const config = { headers: new AxiosHeaders() }
    return new AxiosError(
      `Request failed with status code ${status}`,
      undefined,
      config,
      undefined,
      {
        data: null,
        status,
        statusText: String(status),
        headers: {},
        config,
      }
    )
  }

  it.each([401, 403, 429])(
    "rethrows HTTP %i from /stats/summary without calling fallback endpoints",
    async (status) => {
      apiMock.get.mockReset()
      const error = createHttpError(status)
      apiMock.get.mockRejectedValueOnce(error)
      const options = activitySummaryOptions({ period: "30d", language: "en" })

      await expect(
        options.queryFn?.({
          queryKey: options.queryKey,
          signal: new AbortController().signal,
          meta: undefined,
          client: queryClient,
        })
      ).rejects.toBe(error)
      expect(apiMock.get).toHaveBeenCalledTimes(1)
      expect(apiMock.get).toHaveBeenCalledWith(
        "/stats/summary",
        expect.objectContaining({ params: { period: "30d" } })
      )
    }
  )

  it.each<{ label: string; error: AxiosError }>([
    { label: "HTTP 404", error: createHttpError(404) },
    { label: "HTTP 500", error: createHttpError(500) },
    { label: "missing response", error: new AxiosError("Network Error", AxiosError.ERR_NETWORK) },
  ])(
    "falls back to per-endpoint requests when /stats/summary fails with $label",
    async ({ error }) => {
      apiMock.get.mockReset()
      apiMock.get
        .mockRejectedValueOnce(error)
        .mockResolvedValueOnce({ data: ATTENDANCE_STUB })
        .mockResolvedValueOnce({ data: GRADES_STUB })
        .mockResolvedValueOnce({ data: PARTICIPATION_STUB })
      const options = activitySummaryOptions({ period: "30d", language: "en" })

      await expect(
        options.queryFn?.({
          queryKey: options.queryKey,
          signal: new AbortController().signal,
          meta: undefined,
          client: queryClient,
        })
      ).resolves.toEqual({
        attendance: ATTENDANCE_STUB,
        grades: GRADES_STUB,
        participation: PARTICIPATION_STUB,
      })
      expect(apiMock.get).toHaveBeenCalledTimes(4)
      expect(apiMock.get.mock.calls.map(([url]) => url)).toEqual([
        "/stats/summary",
        "/stats/attendance",
        "/stats/grades",
        "/stats/participation",
      ])
    }
  )

  it.each([
    { status: 401, endpoint: "/stats/attendance" },
    { status: 403, endpoint: "/stats/grades" },
    { status: 429, endpoint: "/stats/participation" },
  ])(
    "rethrows HTTP $status from fallback feed $endpoint instead of returning null",
    async ({ status, endpoint }) => {
      apiMock.get.mockReset()
      const error = createHttpError(status)
      apiMock.get.mockImplementation((url: string) => {
        if (url === "/stats/summary") return Promise.reject(createHttpError(500))
        if (url === endpoint) return Promise.reject(error)
        if (url === "/stats/attendance") return Promise.resolve({ data: ATTENDANCE_STUB })
        if (url === "/stats/grades") return Promise.resolve({ data: GRADES_STUB })
        return Promise.resolve({ data: PARTICIPATION_STUB })
      })
      const options = activitySummaryOptions({ period: "30d", language: "en" })

      await expect(
        options.queryFn?.({
          queryKey: options.queryKey,
          signal: new AbortController().signal,
          meta: undefined,
          client: queryClient,
        })
      ).rejects.toBe(error)
      expect(apiMock.get).toHaveBeenCalledTimes(4)
    }
  )

  it("rethrows HTTP 429 from a fallback feed when the other fallback feeds fail with HTTP 500", async () => {
    apiMock.get.mockReset()
    const rateLimitError = createHttpError(429)
    apiMock.get.mockImplementation((url: string) => {
      if (url === "/stats/grades") return Promise.reject(rateLimitError)
      return Promise.reject(createHttpError(500))
    })
    const options = activitySummaryOptions({ period: "30d", language: "en" })

    await expect(
      options.queryFn?.({
        queryKey: options.queryKey,
        signal: new AbortController().signal,
        meta: undefined,
        client: queryClient,
      })
    ).rejects.toBe(rateLimitError)
    expect(apiMock.get).toHaveBeenCalledTimes(4)
  })

  it.each([
    {
      label: "CanceledError",
      endpoint: "/stats/grades",
      error: new CanceledError("fallback canceled"),
    },
    {
      label: "ERR_CANCELED",
      endpoint: "/stats/participation",
      error: Object.assign(new Error("cancelled"), { code: "ERR_CANCELED" }),
    },
  ])(
    "rethrows $label from fallback feed $endpoint instead of returning null",
    async ({ endpoint, error }) => {
      apiMock.get.mockReset()
      apiMock.get.mockImplementation((url: string) => {
        if (url === "/stats/summary") return Promise.reject(createHttpError(500))
        if (url === endpoint) return Promise.reject(error)
        if (url === "/stats/attendance") return Promise.resolve({ data: ATTENDANCE_STUB })
        if (url === "/stats/grades") return Promise.resolve({ data: GRADES_STUB })
        return Promise.resolve({ data: PARTICIPATION_STUB })
      })
      const options = activitySummaryOptions({ period: "30d", language: "en" })

      await expect(
        options.queryFn?.({
          queryKey: options.queryKey,
          signal: new AbortController().signal,
          meta: undefined,
          client: queryClient,
        })
      ).rejects.toBe(error)
      expect(apiMock.get).toHaveBeenCalledTimes(4)
    }
  )

  it("rejects instead of returning partial data when aborted while fallback requests are pending", async () => {
    apiMock.get.mockReset()
    const controller = new AbortController()
    const createDeferred = <T,>() => {
      let resolve!: (value: T) => void
      let reject!: (reason: unknown) => void
      const promise = new Promise<T>((res, rej) => {
        resolve = res
        reject = rej
      })
      return { promise, resolve, reject }
    }
    const attendance = createDeferred<{ data: typeof ATTENDANCE_STUB }>()
    const grades = createDeferred<{ data: typeof GRADES_STUB }>()
    const participation = createDeferred<{ data: typeof PARTICIPATION_STUB }>()

    apiMock.get.mockImplementation((url: string) => {
      if (url === "/stats/summary") return Promise.reject(createHttpError(500))
      if (url === "/stats/attendance") return attendance.promise
      if (url === "/stats/grades") return grades.promise
      return participation.promise
    })

    const options = activitySummaryOptions({ period: "30d", language: "en" })
    const { queryFn } = options
    if (typeof queryFn !== "function") {
      throw new Error("Expected activitySummaryOptions.queryFn to be a function")
    }

    let resolved = false
    let caughtError: unknown
    const queryPromise = Promise.resolve(
      queryFn({
        queryKey: options.queryKey,
        signal: controller.signal,
        meta: undefined,
        client: queryClient,
      })
    ).then(
      () => {
        resolved = true
      },
      (error: unknown) => {
        caughtError = error
      }
    )

    await waitFor(() => expect(apiMock.get).toHaveBeenCalledTimes(4))
    controller.abort()
    attendance.resolve({ data: ATTENDANCE_STUB })
    grades.resolve({ data: GRADES_STUB })
    participation.reject(createHttpError(500))
    await queryPromise

    expect(resolved).toBe(false)
    expect(caughtError).toBeDefined()
    expect(caughtError).not.toBeInstanceOf(ActivitySummaryUnavailableError)
  })
})
