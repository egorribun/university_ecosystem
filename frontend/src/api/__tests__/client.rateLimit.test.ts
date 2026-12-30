import { describe, it, expect, beforeEach, afterEach, vi } from "vitest"
import type { AxiosResponse } from "axios"

describe("API client rate limit queue", () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.resetModules()
    vi.unstubAllEnvs()
    vi.stubEnv("VITE_API_RATE_LIMIT_PER_MINUTE", "3")
    vi.stubEnv("VITE_API_RATE_LIMIT_MAX_CONCURRENT", "2")
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
    vi.useRealTimers()
  })

  it("queues rapid navigation bursts to avoid 429 responses", async () => {
    const { default: api } = await import("@/api/client")

    const startTimes: number[] = []
    let inFlight = 0
    let peakInFlight = 0

    const adapter = vi.fn(async (config): Promise<AxiosResponse<{ ok: boolean }>> => {
      inFlight += 1
      peakInFlight = Math.max(peakInFlight, inFlight)
      startTimes.push(Date.now())

      await new Promise((resolve) => setTimeout(resolve, 100))

      inFlight -= 1
      return {
        config,
        data: { ok: true },
        status: 200,
        statusText: "OK",
        headers: {},
        request: {},
      }
    })

    api.defaults.adapter = adapter

    const pending = Array.from({ length: 5 }, () => api.get("/news"))

    await vi.advanceTimersByTimeAsync(100)
    await Promise.resolve()
    await vi.advanceTimersByTimeAsync(100)
    await Promise.resolve()
    await vi.advanceTimersByTimeAsync(60_000)
    await Promise.resolve()
    await vi.advanceTimersByTimeAsync(200)
    await Promise.resolve()

    await Promise.all(pending)

    expect(adapter).toHaveBeenCalledTimes(5)
    expect(peakInFlight).toBeLessThanOrEqual(2)
    expect(peakInFlight).toBe(2)
    expect(startTimes.length).toBe(5)
    const baseline = startTimes[0] ?? 0
    const relativeTimes = startTimes.map((time) => time - baseline)

    expect(Math.max(...relativeTimes.slice(0, 3))).toBeLessThan(60_000)
    expect(relativeTimes[3]!).toBeGreaterThanOrEqual(60_000)
    expect(relativeTimes[4]!).toBeGreaterThanOrEqual(60_000)
    expect(relativeTimes[3]! - relativeTimes[2]!).toBeGreaterThanOrEqual(59_500)
  })

  it("does not queue SSR requests in the browser-only rate limiter", async () => {
    vi.stubGlobal("window", undefined)

    const { default: api } = await import("@/api/client")
    const adapter = vi.fn(async (config): Promise<AxiosResponse<{ ok: boolean }>> => ({
      config,
      data: { ok: true },
      status: 200,
      statusText: "OK",
      headers: {},
      request: {},
    }))
    api.defaults.adapter = adapter

    const requests = Array.from({ length: 5 }, () => api.get("/news"))

    await vi.advanceTimersByTimeAsync(0)

    expect(adapter).toHaveBeenCalledTimes(5)
    await Promise.all(requests)
  })

  it("releases its GET slot and abort listener when a 429 preflight wait is canceled", async () => {
    vi.stubEnv("VITE_API_RATE_LIMIT_MAX_CONCURRENT", "1")
    vi.resetModules()

    const { default: api } = await import("@/api/client")
    const { scheduleRateLimitWindow } = await import("@/api/interceptors/rateLimit")
    const adapter = vi.fn(async (config): Promise<AxiosResponse<{ ok: boolean }>> => ({
      config,
      data: { ok: true },
      status: 200,
      statusText: "OK",
      headers: {},
      request: {},
    }))
    api.defaults.adapter = adapter
    scheduleRateLimitWindow(1_000)

    const controller = new AbortController()
    const removeAbortListener = vi.spyOn(controller.signal, "removeEventListener")
    try {
      const abortedRequest = api
        .get("/events", { signal: controller.signal })
        .catch((error) => error)
      await vi.advanceTimersByTimeAsync(0)
      controller.abort()
      await vi.advanceTimersByTimeAsync(0)
      await expect(abortedRequest).resolves.toMatchObject({ name: "AbortError" })
      expect(removeAbortListener).toHaveBeenCalledWith("abort", expect.any(Function))

      const nextRequest = api.get("/events")
      await vi.advanceTimersByTimeAsync(0)
      expect(adapter).not.toHaveBeenCalled()

      await vi.advanceTimersByTimeAsync(1_000)
      // Asserted before awaiting: with the slot still taken it is never sent.
      expect(adapter).toHaveBeenCalledOnce()
      await expect(nextRequest).resolves.toMatchObject({ status: 200, data: { ok: true } })
    } finally {
      removeAbortListener.mockRestore()
    }
  })

  it("does not share a 429 rate-limit window across concurrent SSR requests", async () => {
    vi.stubGlobal("window", undefined)

    const { default: api } = await import("@/api/client")
    const { isRateLimited } = await import("@/api/interceptors/rateLimit")

    const attempts = new Map<string, number>()
    const adapter = vi.fn(async (config): Promise<AxiosResponse<{ ok: string }>> => {
      const url = config.url ?? ""
      const attempt = (attempts.get(url) ?? 0) + 1
      attempts.set(url, attempt)
      if (attempt === 1) {
        const retryAfter = url === "/news" ? "30" : "0"
        throw Object.assign(new Error("Too Many Requests"), {
          config,
          response: {
            status: 429,
            statusText: "Too Many Requests",
            headers: { "retry-after": retryAfter },
            data: {},
            config,
          },
        })
      }
      return {
        config,
        data: { ok: url === "/news" ? "a" : "b" },
        status: 200,
        statusText: "OK",
        headers: {},
        request: {},
      }
    })
    api.defaults.adapter = adapter

    let aSettled = false
    let bSettled = false
    const reqA = api.get("/news").then((res) => {
      aSettled = true
      return res
    })
    const reqB = api.get("/events").then((res) => {
      bSettled = true
      return res
    })

    await vi.advanceTimersByTimeAsync(50)

    expect(isRateLimited()).toBe(false)
    expect(bSettled).toBe(true)
    expect(aSettled).toBe(false)
    await expect(reqB).resolves.toMatchObject({ status: 200, data: { ok: "b" } })

    await vi.advanceTimersByTimeAsync(30_000)

    expect(aSettled).toBe(true)
    await expect(reqA).resolves.toMatchObject({ status: 200, data: { ok: "a" } })
    expect(isRateLimited()).toBe(false)
  })
})
