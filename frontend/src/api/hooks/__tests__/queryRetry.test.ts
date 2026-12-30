import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { InternalAxiosRequestConfig } from "axios"

const SESSION_GENERATION_KEY = "ecosystem.session.generation.v1"
const START = Date.UTC(2026, 11, 16, 12, 0, 0)

describe("HTTP 429 retry budget with TanStack Query", () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(START)
    vi.resetModules()
    localStorage.removeItem(SESSION_GENERATION_KEY)
    vi.unstubAllEnvs()
    vi.stubEnv("VITE_API_RATE_LIMIT_PER_MINUTE", "100")
    vi.stubEnv("VITE_API_RATE_LIMIT_MAX_CONCURRENT", "10")
  })

  afterEach(() => {
    localStorage.removeItem(SESSION_GENERATION_KEY)
    vi.unstubAllEnvs()
    vi.clearAllTimers()
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it("retries non-429 errors until maxRetries and applies capped exponential backoff", async () => {
    const { AxiosError, AxiosHeaders } = await import("axios")
    const { defaultQueryRetryDelay, shouldRetryQuery } = await import("@/api/hooks/queryRetry")

    const retryPolicy = shouldRetryQuery(2)
    const serverError = new AxiosError("Server Error", "ERR_BAD_RESPONSE", undefined, undefined, {
      status: 500,
      statusText: "Internal Server Error",
      headers: AxiosHeaders.from({}),
      data: {},
      config: { headers: AxiosHeaders.from({}) },
    })
    const tooManyRequests = new AxiosError(
      "Too Many Requests",
      "ERR_BAD_REQUEST",
      undefined,
      undefined,
      {
        status: 429,
        statusText: "Too Many Requests",
        headers: AxiosHeaders.from({}),
        data: {},
        config: { headers: AxiosHeaders.from({}) },
      }
    )

    expect(retryPolicy(0, tooManyRequests)).toBe(false)
    expect(retryPolicy(0, serverError)).toBe(true)
    expect(retryPolicy(1, serverError)).toBe(true)
    expect(retryPolicy(2, serverError)).toBe(false)
    expect(retryPolicy(0, new AxiosError("Network Error", "ERR_NETWORK"))).toBe(true)
    expect(retryPolicy(2, new Error("boom"))).toBe(false)

    expect(defaultQueryRetryDelay(0)).toBe(1_000)
    expect(defaultQueryRetryDelay(1)).toBe(2_000)
    expect(defaultQueryRetryDelay(2)).toBe(4_000)
    expect(defaultQueryRetryDelay(3)).toBe(8_000)
    expect(defaultQueryRetryDelay(4)).toBe(10_000)
    expect(defaultQueryRetryDelay(10)).toBe(10_000)
  })

  it("stops immediately on HTTP 401 and 403 while keeping 5xx responses retryable", async () => {
    const { AxiosError, AxiosHeaders } = await import("axios")
    const { shouldRetryQuery } = await import("@/api/hooks/queryRetry")

    const makeHttpError = (status: number, statusText: string) =>
      new AxiosError(
        statusText,
        status >= 500 ? "ERR_BAD_RESPONSE" : "ERR_BAD_REQUEST",
        undefined,
        undefined,
        {
          status,
          statusText,
          headers: AxiosHeaders.from({}),
          data: {},
          config: { headers: AxiosHeaders.from({}) },
        }
      )

    const retryPolicy = shouldRetryQuery(2)
    const unauthorized = makeHttpError(401, "Unauthorized")
    const forbidden = makeHttpError(403, "Forbidden")
    const serverError = makeHttpError(500, "Internal Server Error")
    const badGateway = makeHttpError(502, "Bad Gateway")

    expect(retryPolicy(0, unauthorized)).toBe(false)
    expect(retryPolicy(1, unauthorized)).toBe(false)
    expect(retryPolicy(0, forbidden)).toBe(false)
    expect(retryPolicy(1, forbidden)).toBe(false)
    expect(retryPolicy(0, serverError)).toBe(true)
    expect(retryPolicy(1, serverError)).toBe(true)
    expect(retryPolicy(0, badGateway)).toBe(true)
    expect(retryPolicy(1, badGateway)).toBe(true)
    expect(retryPolicy(2, serverError)).toBe(false)
  })

  it("limits total HTTP requests to at most 3 for chatsQueryOptions on repeated 429 responses", async () => {
    const { AxiosError, AxiosHeaders, isAxiosError } = await import("axios")
    const { default: api } = await import("@/api/client")
    const { createQueryClient } = await import("@/app/queryClient")
    const { chatsQueryOptions } = await import("@/api/hooks/messenger")

    const client = createQueryClient()
    const originalAdapter = api.defaults.adapter
    let requests = 0
    api.defaults.adapter = async (config: InternalAxiosRequestConfig) => {
      requests += 1
      if (requests > 10) {
        void client.cancelQueries()
        throw new Error("unexpected retry loop")
      }
      throw new AxiosError("Too Many Requests", "ERR_BAD_REQUEST", config, undefined, {
        status: 429,
        statusText: "Too Many Requests",
        headers: AxiosHeaders.from({ "retry-after": "0" }),
        data: { detail: "slow down" },
        config,
      })
    }

    try {
      const pending = client.fetchQuery(chatsQueryOptions()).catch((error: unknown) => error)
      await vi.runAllTimersAsync()
      const outcome = await pending

      expect(isAxiosError(outcome)).toBe(true)
      expect(isAxiosError(outcome) ? outcome.response?.status : undefined).toBe(429)
      expect(requests).toBeLessThanOrEqual(3)
    } finally {
      client.clear()
      api.defaults.adapter = originalAdapter
    }
  })

  it("limits total HTTP requests to at most 3 for sessionsQueryOptions on repeated 429 responses", async () => {
    const { AxiosError, AxiosHeaders, isAxiosError } = await import("axios")
    const { default: api } = await import("@/api/client")
    const { createQueryClient } = await import("@/app/queryClient")
    const { sessionsQueryOptions } = await import("@/api/hooks/sessions")

    const client = createQueryClient()
    const originalAdapter = api.defaults.adapter
    let requests = 0
    api.defaults.adapter = async (config: InternalAxiosRequestConfig) => {
      requests += 1
      if (requests > 10) {
        void client.cancelQueries()
        throw new Error("unexpected retry loop")
      }
      throw new AxiosError("Too Many Requests", "ERR_BAD_REQUEST", config, undefined, {
        status: 429,
        statusText: "Too Many Requests",
        headers: AxiosHeaders.from({ "retry-after": "0" }),
        data: { detail: "slow down" },
        config,
      })
    }

    try {
      const pending = client
        .fetchQuery(sessionsQueryOptions("user-1"))
        .catch((error: unknown) => error)
      await vi.runAllTimersAsync()
      const outcome = await pending

      expect(isAxiosError(outcome)).toBe(true)
      expect(isAxiosError(outcome) ? outcome.response?.status : undefined).toBe(429)
      expect(requests).toBeLessThanOrEqual(3)
    } finally {
      client.clear()
      api.defaults.adapter = originalAdapter
    }
  })

  it("limits total HTTP requests to at most 3 for default QueryClient options on repeated 429 responses", async () => {
    const { AxiosError, AxiosHeaders, isAxiosError } = await import("axios")
    const { default: api } = await import("@/api/client")
    const { createQueryClient } = await import("@/app/queryClient")

    const client = createQueryClient()
    const originalAdapter = api.defaults.adapter
    let requests = 0
    api.defaults.adapter = async (config: InternalAxiosRequestConfig) => {
      requests += 1
      if (requests > 10) {
        void client.cancelQueries()
        throw new Error("unexpected retry loop")
      }
      throw new AxiosError("Too Many Requests", "ERR_BAD_REQUEST", config, undefined, {
        status: 429,
        statusText: "Too Many Requests",
        headers: AxiosHeaders.from({ "retry-after": "0" }),
        data: { detail: "slow down" },
        config,
      })
    }

    try {
      const pending = client
        .fetchQuery({
          queryKey: ["rate-limit-default"],
          queryFn: ({ signal }) => api.get("/events", { signal }),
        })
        .catch((error: unknown) => error)
      await vi.runAllTimersAsync()
      const outcome = await pending

      expect(isAxiosError(outcome)).toBe(true)
      expect(isAxiosError(outcome) ? outcome.response?.status : undefined).toBe(429)
      expect(requests).toBeLessThanOrEqual(3)
    } finally {
      client.clear()
      api.defaults.adapter = originalAdapter
    }
  })
})
