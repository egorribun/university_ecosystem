import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { AxiosHeaders } from "axios"
import type { AxiosResponse, InternalAxiosRequestConfig } from "axios"

/**
 * How a client-wide 429 pause ends for the requests it holds. Every test drives
 * the real axios instance with a fake adapter and fake timers, so a request that
 * stays held fails on its dispatch count instead of running into a test timeout.
 */

const START = Date.UTC(2026, 11, 16, 12, 0, 0)

const ok = (config: InternalAxiosRequestConfig): AxiosResponse =>
  ({
    config,
    data: { ok: true },
    status: 200,
    statusText: "OK",
    headers: new AxiosHeaders(),
    request: {},
  }) as AxiosResponse

const tooMany = (config: InternalAxiosRequestConfig, retryAfter: string) =>
  Object.assign(new Error("Too Many Requests"), {
    config,
    response: {
      status: 429,
      statusText: "Too Many Requests",
      headers: AxiosHeaders.from({ "retry-after": retryAfter }),
      data: { detail: "slow down" },
      config,
    },
  })

/** A client whose first dispatch of `/limited` is refused for `retryAfter` seconds. */
const loadClient = async (retryAfter: string) => {
  const { default: api } = await import("@/api/client")
  const sent: string[] = []
  api.defaults.adapter = vi.fn(async (config: InternalAxiosRequestConfig) => {
    const url = String(config.url)
    sent.push(url)
    if (url === "/limited" && sent.filter((entry) => entry === url).length === 1) {
      throw tooMany(config, retryAfter)
    }
    return ok(config)
  })
  return { api, dispatches: (url: string) => sent.filter((entry) => entry === url).length }
}

describe("API client — leaving a client-wide pause", () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(START)
    vi.resetModules()
    vi.stubEnv("VITE_API_RATE_LIMIT_PER_MINUTE", "100")
    vi.stubEnv("VITE_API_RATE_LIMIT_MAX_CONCURRENT", "1")
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    vi.clearAllTimers()
    vi.useRealTimers()
  })

  it("retries as soon as the browser is back online after the pause has run out", async () => {
    const { api, dispatches } = await loadClient("30")

    const pending = api.get("/limited")
    await vi.advanceTimersByTimeAsync(0)
    expect(dispatches("/limited")).toBe(1)

    // The device slept past the pause: the clock moved on, no timer has fired.
    vi.setSystemTime(START + 60_000)
    window.dispatchEvent(new Event("online"))
    await vi.advanceTimersByTimeAsync(0)

    expect(dispatches("/limited")).toBe(2)
    await expect(pending).resolves.toMatchObject({ status: 200 })
  })

  it("frees the queue slot once a request has been answered", async () => {
    const { api, dispatches } = await loadClient("10")

    await expect(api.get("/first")).resolves.toMatchObject({ status: 200 })
    const next = api.get("/next")
    await vi.advanceTimersByTimeAsync(0)

    expect(dispatches("/next")).toBe(1)
    await expect(next).resolves.toMatchObject({ status: 200 })
  })

  it("frees the queue slot of a request cancelled while it waits out the pause", async () => {
    const { api, dispatches } = await loadClient("10")

    const limited = api.get("/limited")
    await vi.advanceTimersByTimeAsync(0)
    const abort = new AbortController()
    const cancelled = expect(api.get("/cancelled", { signal: abort.signal })).rejects.toThrow()
    await vi.advanceTimersByTimeAsync(0)
    abort.abort()
    await cancelled

    const next = api.get("/next")
    await vi.advanceTimersByTimeAsync(10_000)

    expect(dispatches("/cancelled")).toBe(0)
    expect(dispatches("/next")).toBe(1)
    expect(dispatches("/limited")).toBe(2)
    await expect(Promise.all([limited, next])).resolves.toHaveLength(2)
  })

  it.each([
    "/auth/login",
    "/auth/mfa/step-up",
    "/auth/mfa/verify",
    "/auth/session/signing-key",
    "/users/me",
    "/auth/refresh",
    "/auth/token",
    "/auth/register",
    "/password/forgot",
    "/password/reset",
  ])("lets %s skip the queue while another request holds the only slot", async (url) => {
    const { default: api } = await import("@/api/client")
    const sent: Array<[string, boolean | undefined]> = []
    api.defaults.adapter = vi.fn(async (config: InternalAxiosRequestConfig) => {
      const request = config as InternalAxiosRequestConfig & { skipRateLimitQueue?: boolean }
      sent.push([String(config.url), request.skipRateLimitQueue])
      // The first request never answers, so it keeps the queue's only slot.
      if (config.url === "/slow") return new Promise<AxiosResponse>(() => {})
      return ok(config)
    })

    void api.get("/slow")
    await vi.advanceTimersByTimeAsync(0)
    void api.get(url, { skipRateLimitQueue: true } as never).catch(() => undefined)
    await vi.advanceTimersByTimeAsync(0)

    expect(sent).toContainEqual([url, true])
  })
})
