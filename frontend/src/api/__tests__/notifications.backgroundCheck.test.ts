import { AxiosHeaders } from "axios"
import type { AxiosResponse, InternalAxiosRequestConfig } from "axios"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

/**
 * The bell's schedule check, end to end through the generated SDK and the real
 * axios client: a 429 on it must hold back only the check itself. Only the
 * adapter at the bottom of the stack is replaced.
 */

const START = Date.UTC(2026, 11, 16, 12, 0, 0)
const CHECK_URL = "/notifications/check-schedule"

const reply = (config: InternalAxiosRequestConfig, data: unknown): AxiosResponse =>
  ({
    config,
    data,
    status: 200,
    statusText: "OK",
    headers: new AxiosHeaders(),
    request: {},
  }) as AxiosResponse

const limited = (config: InternalAxiosRequestConfig, retryAfter: string) =>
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

describe("the bell's schedule check on a 429", () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(START)
    vi.resetModules()
    vi.unstubAllEnvs()
    vi.stubEnv("VITE_API_RATE_LIMIT_PER_MINUTE", "100")
    vi.stubEnv("VITE_API_RATE_LIMIT_MAX_CONCURRENT", "10")
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    vi.clearAllTimers()
    vi.useRealTimers()
  })

  const setup = async (retryAfter: string) => {
    const { default: api } = await import("@/api/client")
    const { isRateLimited } = await import("@/api/interceptors/rateLimit")
    const { checkSchedule } = await import("@/api/notifications")
    const checkSentAt: number[] = []
    const checkBackgroundFlags: unknown[] = []
    const otherSentAt: number[] = []
    api.defaults.adapter = vi.fn(async (config: InternalAxiosRequestConfig) => {
      if (String(config.url).includes(CHECK_URL)) {
        checkSentAt.push(Date.now() - START)
        checkBackgroundFlags.push((config as { backgroundRequest?: unknown }).backgroundRequest)
        if (checkSentAt.length === 1) throw limited(config, retryAfter)
        return reply(config, { items: [] })
      }
      otherSentAt.push(Date.now() - START)
      return reply(config, { ok: true })
    })
    return { api, isRateLimited, checkSchedule, checkSentAt, checkBackgroundFlags, otherSentAt }
  }

  it("carries the background mark through the SDK into the request", async () => {
    const { checkSchedule, checkSentAt, checkBackgroundFlags } = await setup("1")

    const pending = checkSchedule()
    await vi.advanceTimersByTimeAsync(1_000)
    await pending

    expect(checkSentAt).toEqual([0, 1_000])
    expect(checkBackgroundFlags).toEqual([true, true])
  })

  it("leaves the news page, the session key and the profile running", async () => {
    const { api, isRateLimited, checkSchedule, checkSentAt, otherSentAt } = await setup("30")

    const check = checkSchedule()
    await vi.advanceTimersByTimeAsync(0)
    expect(isRateLimited()).toBe(false)

    await expect(api.get("/news")).resolves.toMatchObject({ status: 200 })
    await expect(
      api.get("/auth/session/signing-key", { skipRateLimitQueue: true } as never)
    ).resolves.toMatchObject({ status: 200 })
    await expect(
      api.get("/users/me", { skipRateLimitQueue: true } as never)
    ).resolves.toMatchObject({ status: 200 })
    expect(otherSentAt).toEqual([0, 0, 0])
    expect(checkSentAt).toEqual([0])

    // The check itself is asked again only once its own 30 s are over.
    await vi.advanceTimersByTimeAsync(29_999)
    expect(checkSentAt).toEqual([0])
    await vi.advanceTimersByTimeAsync(1)
    await expect(check).resolves.toMatchObject({ status: 200 })
    expect(checkSentAt).toEqual([0, 30_000])
  })

  it("still waits for a pause that a user's 429 opened", async () => {
    const { api, checkSchedule, checkSentAt } = await setup("5")
    const { scheduleRateLimitWindow } = await import("@/api/interceptors/rateLimit")

    const check = checkSchedule()
    await vi.advanceTimersByTimeAsync(0)
    // Someone's own action is rate limited for 20 s, longer than the check's 5 s.
    scheduleRateLimitWindow(20_000)

    await vi.advanceTimersByTimeAsync(19_999)
    expect(checkSentAt).toEqual([0])
    await vi.advanceTimersByTimeAsync(1)
    await expect(check).resolves.toMatchObject({ status: 200 })
    expect(checkSentAt).toEqual([0, 20_000])
    await expect(api.get("/news")).resolves.toMatchObject({ status: 200 })
  })
})
