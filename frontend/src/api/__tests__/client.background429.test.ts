import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { AxiosHeaders, isCancel } from "axios"
import type { AxiosResponse, InternalAxiosRequestConfig } from "axios"

import type { ApiRequestConfig } from "@/api/client"

/**
 * A 429 on a background request (`backgroundRequest: true`) holds back only that
 * request; a 429 on anything else still pauses the whole client. Every test
 * drives the real axios instance with a fake adapter and fake timers.
 */

const SESSION_GENERATION_KEY = "ecosystem.session.generation.v1"
const START = Date.UTC(2026, 11, 16, 12, 0, 0)

const background: ApiRequestConfig = { backgroundRequest: true }

const make429 = (config: InternalAxiosRequestConfig, headers: Record<string, string> = {}) =>
  Object.assign(new Error("Too Many Requests"), {
    config,
    response: {
      status: 429,
      statusText: "Too Many Requests",
      headers: AxiosHeaders.from(headers),
      data: { detail: "slow down" },
      config,
    },
  })

const ok = (config: InternalAxiosRequestConfig): AxiosResponse =>
  ({
    config,
    data: { ok: true },
    status: 200,
    statusText: "OK",
    headers: new AxiosHeaders(),
    request: {},
  }) as AxiosResponse

type Handler = (attempt: number, config: InternalAxiosRequestConfig) => AxiosResponse

/** Answers 429 with the given Retry-After on the first attempt, then 200. */
const limitedOnce =
  (headers: Record<string, string>): Handler =>
  (attempt, config) => {
    if (attempt === 1) throw make429(config, headers)
    return ok(config)
  }

/** Answers 429 with the given Retry-After on every attempt. */
const alwaysLimited =
  (headers: Record<string, string>): Handler =>
  (_attempt, config) => {
    throw make429(config, headers)
  }

const answerOk: Handler = (_attempt, config) => ok(config)

type Api = (typeof import("@/api/client"))["default"]

/** Routes each request to the handler registered for its URL and logs when it was sent. */
const installAdapter = (api: Api, handlers: Record<string, Handler>) => {
  const attempts = new Map<string, number>()
  const sentAt = new Map<string, number[]>()
  api.defaults.adapter = vi.fn(async (config: InternalAxiosRequestConfig) => {
    const url = String(config.url)
    const attempt = (attempts.get(url) ?? 0) + 1
    attempts.set(url, attempt)
    sentAt.set(url, [...(sentAt.get(url) ?? []), Date.now() - START])
    return handlers[url]!(attempt, config)
  })
  return {
    sent: (url: string) => sentAt.get(url)?.length ?? 0,
    times: (url: string) => sentAt.get(url) ?? [],
  }
}

describe("API client — a 429 on a background request", () => {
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
    vi.unstubAllGlobals()
    vi.clearAllTimers()
    vi.useRealTimers()
  })

  it.each(["get", "post"] as const)(
    "leaves every other request running while a background %s waits for its Retry-After",
    async (method) => {
      const { default: api } = await import("@/api/client")
      const { isRateLimited } = await import("@/api/interceptors/rateLimit")
      const adapter = installAdapter(api, {
        "/background": limitedOnce({ "retry-after": "30" }),
        "/news": answerOk,
        "/users/me": answerOk,
        "/auth/session/signing-key": answerOk,
      })

      const pending =
        method === "get"
          ? api.get("/background", background)
          : api.post("/background", undefined, background)
      await vi.advanceTimersByTimeAsync(0)

      // The 429 started no client-wide pause.
      expect(isRateLimited()).toBe(false)
      // Session bootstrap, the signing key and ordinary data all go out at once.
      await expect(
        api.get("/users/me", { skipRateLimitQueue: true } as never)
      ).resolves.toMatchObject({ status: 200 })
      await expect(
        api.get("/auth/session/signing-key", { skipRateLimitQueue: true } as never)
      ).resolves.toMatchObject({ status: 200 })
      await expect(api.get("/news")).resolves.toMatchObject({ status: 200 })
      expect(adapter.sent("/background")).toBe(1)

      // The background request itself does not retry before its own Retry-After.
      await vi.advanceTimersByTimeAsync(29_999)
      expect(adapter.sent("/background")).toBe(1)
      await vi.advanceTimersByTimeAsync(1)
      await expect(pending).resolves.toMatchObject({ status: 200 })
      expect(adapter.times("/background")).toEqual([0, 30_000])
    }
  )

  it("does not hold a client queue slot while it waits for its Retry-After", async () => {
    vi.stubEnv("VITE_API_RATE_LIMIT_MAX_CONCURRENT", "1")
    vi.resetModules()
    const { default: api } = await import("@/api/client")
    const adapter = installAdapter(api, {
      "/background": limitedOnce({ "retry-after": "30" }),
      "/news": answerOk,
    })

    const pending = api.get("/background", background)
    await vi.advanceTimersByTimeAsync(0)

    // The only slot is free again, so another GET is not queued behind the wait.
    const other = api.get("/news")
    await vi.advanceTimersByTimeAsync(0)
    expect(adapter.sent("/news")).toBe(1)
    await expect(other).resolves.toMatchObject({ status: 200 })

    await vi.advanceTimersByTimeAsync(30_000)
    await expect(pending).resolves.toMatchObject({ status: 200 })
    expect(adapter.sent("/background")).toBe(2)
  })

  it("keeps the client-wide pause for a 429 on something the user does, background requests included", async () => {
    const { default: api } = await import("@/api/client")
    const { isRateLimited } = await import("@/api/interceptors/rateLimit")
    const adapter = installAdapter(api, {
      "/events": limitedOnce({ "retry-after": "10" }),
      "/background": answerOk,
      "/news": answerOk,
    })

    const user = api.get("/events")
    await vi.advanceTimersByTimeAsync(0)
    expect(isRateLimited()).toBe(true)

    const backgroundDuringPause = api.get("/background", background)
    const otherUser = api.get("/news")
    await vi.advanceTimersByTimeAsync(9_999)
    expect(adapter.sent("/background")).toBe(0)
    expect(adapter.sent("/news")).toBe(0)

    await vi.advanceTimersByTimeAsync(1)
    await expect(Promise.all([user, backgroundDuringPause, otherUser])).resolves.toHaveLength(3)
    expect(adapter.times("/events")).toEqual([0, 10_000])
    expect(adapter.times("/background")).toEqual([10_000])
    expect(adapter.times("/news")).toEqual([10_000])
  })

  it("waits for a longer client-wide pause that a user's 429 opens at the same time", async () => {
    const { default: api } = await import("@/api/client")
    const adapter = installAdapter(api, {
      "/background": limitedOnce({ "retry-after": "5" }),
      "/events": limitedOnce({ "retry-after": "20" }),
    })

    const backgroundRequest = api.get("/background", background)
    const user = api.get("/events")
    await vi.advanceTimersByTimeAsync(0)

    // Its own 5 s are over, but the user's 20 s pause still holds it back.
    await vi.advanceTimersByTimeAsync(5_000)
    await vi.advanceTimersByTimeAsync(14_999)
    expect(adapter.sent("/background")).toBe(1)
    expect(adapter.sent("/events")).toBe(1)

    await vi.advanceTimersByTimeAsync(1)
    await expect(Promise.all([backgroundRequest, user])).resolves.toHaveLength(2)
    expect(adapter.times("/background")).toEqual([0, 20_000])
    expect(adapter.times("/events")).toEqual([0, 20_000])
  })

  it("keeps its own longer Retry-After when the user's pause ends first", async () => {
    const { default: api } = await import("@/api/client")
    const { isRateLimited } = await import("@/api/interceptors/rateLimit")
    const adapter = installAdapter(api, {
      "/background": limitedOnce({ "retry-after": "30" }),
      "/events": limitedOnce({ "retry-after": "10" }),
    })

    const backgroundRequest = api.get("/background", background)
    const user = api.get("/events")
    await vi.advanceTimersByTimeAsync(10_000)

    // The user's request is back after the shared 10 s; the background one is not.
    await expect(user).resolves.toMatchObject({ status: 200 })
    expect(isRateLimited()).toBe(false)
    expect(adapter.times("/events")).toEqual([0, 10_000])
    await vi.advanceTimersByTimeAsync(19_999)
    expect(adapter.sent("/background")).toBe(1)

    await vi.advanceTimersByTimeAsync(1)
    await expect(backgroundRequest).resolves.toMatchObject({ status: 200 })
    expect(adapter.times("/background")).toEqual([0, 30_000])
  })

  it("waits for a pause that a user's 429 opens while it is already waiting", async () => {
    const { default: api } = await import("@/api/client")
    const adapter = installAdapter(api, {
      "/background": limitedOnce({ "retry-after": "5" }),
      "/events": limitedOnce({ "retry-after": "20" }),
    })

    const backgroundRequest = api.get("/background", background)
    await vi.advanceTimersByTimeAsync(3_000)
    const user = api.get("/events")
    await vi.advanceTimersByTimeAsync(0)

    // Its 5 s end at t=5 s; the pause opened at t=3 s runs to t=23 s.
    await vi.advanceTimersByTimeAsync(19_999)
    expect(adapter.sent("/background")).toBe(1)
    await vi.advanceTimersByTimeAsync(1)
    await expect(Promise.all([backgroundRequest, user])).resolves.toHaveLength(2)
    expect(adapter.times("/background")).toEqual([0, 23_000])
  })

  describe("reads its own Retry-After", () => {
    const at = (offsetMs: number) => new Date(START + offsetMs).toUTCString()

    it.each([
      ["is missing", {}, 2_000],
      ["is seconds", { "retry-after": "3" }, 3_000],
      ["is spelled Retry-After", { "Retry-After": "7" }, 7_000],
      ["is zero seconds", { "retry-after": "0" }, 0],
      ["is an HTTP date", { "retry-after": at(4_000) }, 4_000],
      [
        "is an HTTP date and the client clock is five minutes fast",
        {
          "retry-after": "Wed, 16 Dec 2026 11:55:30 GMT",
          date: "Wed, 16 Dec 2026 11:55:00 GMT",
        },
        30_000,
      ],
      ["is an HTTP date already past", { "retry-after": at(-60_000) }, 0],
      [
        "is an HTTP date that cannot be a real date",
        { "retry-after": "Wed, 16 Dec 2026 99:99:99 GMT" },
        2_000,
      ],
      ["is neither seconds nor a date", { "retry-after": "soon" }, 2_000],
    ] as const)("when Retry-After %s", async (_name, headers, expectedMs) => {
      const { default: api } = await import("@/api/client")
      const adapter = installAdapter(api, { "/background": limitedOnce({ ...headers }) })

      const pending = api.get("/background", background)
      await vi.advanceTimersByTimeAsync(Math.max(0, expectedMs - 1))
      // Never earlier than the delay it was given.
      expect(adapter.sent("/background")).toBe(expectedMs === 0 ? 2 : 1)

      await vi.advanceTimersByTimeAsync(1)
      // Asserted before awaiting: a longer delay never lets the request settle.
      expect(adapter.times("/background")).toEqual([0, expectedMs])
      await expect(pending).resolves.toMatchObject({ status: 200 })
    })

    it("ignores an HTTP date wrapped in an array", async () => {
      const { getBackgroundRetryDelay } = await import("@/api/client")
      expect(getBackgroundRetryDelay({ "retry-after": ["Wed, 16 Dec 2026 11:55:30 GMT"] })).toBe(
        2_000
      )
    })

    it("uses the default delay when the 429 carries no headers at all", async () => {
      const { default: api } = await import("@/api/client")
      const adapter = installAdapter(api, {
        "/background": (attempt, config) => {
          if (attempt === 1) {
            throw Object.assign(new Error("Too Many Requests"), {
              config,
              response: { status: 429, headers: undefined, data: {}, config },
            })
          }
          return ok(config)
        },
      })

      const pending = api.get("/background", background)
      await vi.advanceTimersByTimeAsync(1_999)
      expect(adapter.sent("/background")).toBe(1)
      await vi.advanceTimersByTimeAsync(1)

      await expect(pending).resolves.toMatchObject({ status: 200 })
      expect(adapter.times("/background")).toEqual([0, 2_000])
    })
  })

  it("stops retrying after RATE_LIMIT_MAX_RETRY, spaced by Retry-After, and never pauses the client", async () => {
    const { default: api } = await import("@/api/client")
    const { isRateLimited, RATE_LIMIT_MAX_RETRY } = await import("@/api/interceptors/rateLimit")
    const adapter = installAdapter(api, {
      "/background": alwaysLimited({ "retry-after": "4" }),
      "/news": answerOk,
    })

    const settled = api.get("/background", background).catch((error: unknown) => error)
    for (let elapsed = 0; elapsed <= 4_000 * (RATE_LIMIT_MAX_RETRY + 1); elapsed += 1_000) {
      await vi.advanceTimersByTimeAsync(elapsed === 0 ? 0 : 1_000)
      expect(isRateLimited()).toBe(false)
    }

    // Asserted before awaiting: a client that keeps retrying never settles.
    expect(adapter.times("/background")).toEqual([0, 4_000, 8_000])
    expect(adapter.sent("/background")).toBe(RATE_LIMIT_MAX_RETRY + 1)
    await expect(settled).resolves.toMatchObject({ response: { status: 429 } })
    // After the last 429 nothing is left behind for later requests to wait on.
    await expect(api.get("/news")).resolves.toMatchObject({ status: 200 })
    expect(adapter.times("/news")).toEqual([12_000])
  })

  it('hands the 429 and its Retry-After to the caller at once when backgroundRetry is "never"', async () => {
    const { default: api } = await import("@/api/client")
    const { isRateLimited } = await import("@/api/interceptors/rateLimit")
    const adapter = installAdapter(api, {
      "/typing": alwaysLimited({ "retry-after": "30" }),
      "/news": answerOk,
    })
    const options: ApiRequestConfig = { ...background, backgroundRetry: "never" }

    let outcome: unknown = "pending"
    const settled = api
      .post("/typing", undefined, options)
      .catch((error: unknown) => (outcome = error))
    await vi.advanceTimersByTimeAsync(0)

    // Settled without advancing time: nothing waits and nothing is scheduled.
    expect(outcome).not.toBe("pending")
    await expect(settled).resolves.toMatchObject({
      response: { status: 429, headers: expect.any(AxiosHeaders) },
    })
    expect(
      ((await settled) as { response: { headers: AxiosHeaders } }).response.headers.get(
        "retry-after"
      )
    ).toBe("30")
    expect(adapter.sent("/typing")).toBe(1)
    expect(isRateLimited()).toBe(false)
    await expect(api.get("/news")).resolves.toMatchObject({ status: 200 })
    expect(adapter.times("/news")).toEqual([0])

    // It is never asked again, not even once its Retry-After is over.
    await vi.advanceTimersByTimeAsync(120_000)
    expect(adapter.sent("/typing")).toBe(1)
  })

  it.each([["retry-after"], ["NEVER"], [true], [undefined]])(
    "retries as usual when backgroundRetry is %j: only the exact value never opts out",
    async (value) => {
      const { default: api } = await import("@/api/client")
      const adapter = installAdapter(api, { "/background": limitedOnce({ "retry-after": "5" }) })

      const pending = api.get("/background", { ...background, backgroundRetry: value } as never)
      await vi.advanceTimersByTimeAsync(5_000)

      await expect(pending).resolves.toMatchObject({ status: 200 })
      expect(adapter.times("/background")).toEqual([0, 5_000])
    }
  )

  it('ignores backgroundRetry "never" on a request that is not background: it pauses and retries as before', async () => {
    const { default: api } = await import("@/api/client")
    const { isRateLimited } = await import("@/api/interceptors/rateLimit")
    const adapter = installAdapter(api, { "/events": limitedOnce({ "retry-after": "10" }) })

    const pending = api.get("/events", { backgroundRetry: "never" } as never)
    await vi.advanceTimersByTimeAsync(0)
    expect(isRateLimited()).toBe(true)

    await vi.advanceTimersByTimeAsync(10_000)
    await expect(pending).resolves.toMatchObject({ status: 200 })
    expect(adapter.times("/events")).toEqual([0, 10_000])
  })

  it("rejects with an AbortError, without a second dispatch, when it is aborted during its own wait", async () => {
    const { default: api } = await import("@/api/client")
    const adapter = installAdapter(api, { "/background": alwaysLimited({ "retry-after": "30" }) })
    const controller = new AbortController()

    const settled = api
      .get("/background", { ...background, signal: controller.signal })
      .catch((error: unknown) => error)
    await vi.advanceTimersByTimeAsync(1_000)
    controller.abort()
    await vi.advanceTimersByTimeAsync(0)

    const result = await settled
    expect(result).toBeInstanceOf(DOMException)
    expect(result).toMatchObject({ name: "AbortError" })
    await vi.advanceTimersByTimeAsync(60_000)
    expect(adapter.sent("/background")).toBe(1)
  })

  it("is cancelled, not dispatched, when another tab rotates the browser session during its wait", async () => {
    localStorage.setItem(
      SESSION_GENERATION_KEY,
      JSON.stringify({ nonce: "tab-a-generation", hash: "profile-a" })
    )
    const { default: api } = await import("@/api/client")
    const adapter = installAdapter(api, { "/background": limitedOnce({ "retry-after": "5" }) })

    const settled = api.get("/background", background).catch((error: unknown) => error)
    await vi.advanceTimersByTimeAsync(0)
    // A storage write models the origin-wide generation update from another tab.
    localStorage.setItem(
      SESSION_GENERATION_KEY,
      JSON.stringify({ nonce: "tab-b-generation", hash: "profile-b" })
    )
    await vi.advanceTimersByTimeAsync(5_000)

    expect(isCancel(await settled)).toBe(true)
    expect(adapter.sent("/background")).toBe(1)
  })

  it("is cancelled, not dispatched, when its account ends during the wait", async () => {
    const { default: api } = await import("@/api/client")
    const { invalidateSessionEpoch } = await import("@/stores/sessionEpoch")
    const adapter = installAdapter(api, { "/background": limitedOnce({ "retry-after": "5" }) })

    const settled = api.get("/background", background).catch((error: unknown) => error)
    await vi.advanceTimersByTimeAsync(0)
    // Sign-out and an account switch both end the epoch the request was bound to.
    invalidateSessionEpoch()
    await vi.advanceTimersByTimeAsync(5_000)

    expect(isCancel(await settled)).toBe(true)
    expect(adapter.sent("/background")).toBe(1)
  })

  it("keeps the Idempotency-Key through its retry and releases it once the 429s are exhausted", async () => {
    const { default: api } = await import("@/api/client")
    const keys: Array<string | undefined> = []
    const recordKey =
      (handler: Handler): Handler =>
      (attempt, config) => {
        keys.push(AxiosHeaders.from(config.headers).get("Idempotency-Key") as string | undefined)
        return handler(attempt, config)
      }
    const adapter = installAdapter(api, {
      "/retried": recordKey(limitedOnce({ "retry-after": "1" })),
      "/exhausted": recordKey(alwaysLimited({ "retry-after": "1" })),
    })
    const options: ApiRequestConfig = {
      ...background,
      headers: { "Idempotency-Key": "background-operation" },
    }

    const retried = api.post("/retried", {}, options)
    await vi.advanceTimersByTimeAsync(1_000)
    await expect(retried).resolves.toMatchObject({ status: 200 })
    expect(keys).toEqual(["background-operation", "background-operation"])

    let refusal: unknown = "pending"
    const exhausted = api
      .post("/exhausted", {}, options)
      .catch((error: unknown) => (refusal = error))
    await vi.advanceTimersByTimeAsync(2_000)
    // Asserted before awaiting: a client that keeps retrying never settles.
    expect(refusal).not.toBe("pending")
    await expect(exhausted).resolves.toMatchObject({ response: { status: 429 } })
    expect(adapter.sent("/exhausted")).toBe(3)

    // The key is not left reserved: the next operation under it is not suppressed.
    const next = api
      .post("/exhausted", {}, { headers: { "Idempotency-Key": "background-operation" } })
      .catch((error: unknown) => error)
    await vi.advanceTimersByTimeAsync(0)
    expect(adapter.sent("/exhausted")).toBe(4)
    await vi.advanceTimersByTimeAsync(10_000)
    await expect(next).resolves.toMatchObject({ response: { status: 429 } })
  })

  it("still hands an allow-listed skipRateLimitQueue request its 429 at once, background or not", async () => {
    const { default: api } = await import("@/api/client")
    const { isRateLimited } = await import("@/api/interceptors/rateLimit")
    const adapter = installAdapter(api, { "/users/me": alwaysLimited({ "retry-after": "60" }) })

    const settled = api
      .get("/users/me", { skipRateLimitQueue: true, backgroundRequest: true } as never)
      .catch((error: unknown) => error)
    await vi.advanceTimersByTimeAsync(0)

    await expect(settled).resolves.toMatchObject({ response: { status: 429 } })
    expect(adapter.sent("/users/me")).toBe(1)
    expect(isRateLimited()).toBe(false)
  })

  it("keeps demoting skipRateLimitQueue on a URL outside the allow-list", async () => {
    const { default: api } = await import("@/api/client")
    const { isRateLimited } = await import("@/api/interceptors/rateLimit")
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined)
    const adapter = installAdapter(api, { "/background": limitedOnce({ "retry-after": "5" }) })

    const pending = api.get("/background", {
      skipRateLimitQueue: true,
      backgroundRequest: true,
    } as never)
    await vi.advanceTimersByTimeAsync(0)

    // The bypass was refused, so the request is queued and retried like any other
    // background request.
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("skipRateLimitQueue=true for non-allowlisted URL: /background")
    )
    expect(isRateLimited()).toBe(false)
    await vi.advanceTimersByTimeAsync(5_000)
    await expect(pending).resolves.toMatchObject({ status: 200 })
    expect(adapter.times("/background")).toEqual([0, 5_000])
    warn.mockRestore()
  })

  it.each([["true"], [1], [{}], [false], [undefined]])(
    "treats backgroundRequest=%j as a user request: only an explicit true opts out of the pause",
    async (value) => {
      const { default: api } = await import("@/api/client")
      const { isRateLimited } = await import("@/api/interceptors/rateLimit")
      const adapter = installAdapter(api, {
        "/events": limitedOnce({ "retry-after": "10" }),
        "/news": answerOk,
      })

      const pending = api.get("/events", { backgroundRequest: value } as never)
      await vi.advanceTimersByTimeAsync(0)
      expect(isRateLimited()).toBe(true)

      const other = api.get("/news")
      await vi.advanceTimersByTimeAsync(9_999)
      expect(adapter.sent("/news")).toBe(0)
      await vi.advanceTimersByTimeAsync(1)
      await expect(Promise.all([pending, other])).resolves.toHaveLength(2)
    }
  )

  it("opens no process-wide window during server rendering either", async () => {
    vi.stubGlobal("window", undefined)
    const { default: api } = await import("@/api/client")
    const { isRateLimited } = await import("@/api/interceptors/rateLimit")
    const adapter = installAdapter(api, {
      "/background": limitedOnce({ "retry-after": "5" }),
      "/news": answerOk,
    })

    const pending = api.get("/background", background)
    await vi.advanceTimersByTimeAsync(0)

    // Visitors share the server process: a window here would hold back strangers.
    expect(isRateLimited()).toBe(false)
    await expect(api.get("/news")).resolves.toMatchObject({ status: 200 })
    await vi.advanceTimersByTimeAsync(5_000)
    await expect(pending).resolves.toMatchObject({ status: 200 })
    expect(adapter.times("/background")).toEqual([0, 5_000])
  })
})

describe("getBackgroundRetryDelay", () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(START)
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it.each([
    ["no headers", undefined, 2_000],
    ["no Retry-After", {}, 2_000],
    ["seconds", { "retry-after": "3" }, 3_000],
    ["fractional seconds", { "retry-after": "1.5" }, 1_500],
    ["a capitalized name", { "Retry-After": "9" }, 9_000],
    [
      "the lowercase name before the capitalized one",
      { "retry-after": "1", "Retry-After": "9" },
      1_000,
    ],
    ["negative seconds", { "retry-after": "-4" }, 0],
    ["a header that is not a string", { "retry-after": 3 }, 2_000],
    ["text", { "retry-after": "later" }, 2_000],
    ["an HTTP date in the future", { "retry-after": "Wed, 16 Dec 2026 12:01:00 GMT" }, 60_000],
    ["an HTTP date now", { "retry-after": "Wed, 16 Dec 2026 12:00:00 GMT" }, 0],
    [
      "an HTTP date against the server's Date when the client clock is fast",
      { "retry-after": "Wed, 16 Dec 2026 11:55:30 GMT", date: "Wed, 16 Dec 2026 11:55:00 GMT" },
      30_000,
    ],
    [
      "an HTTP date against the server's Date when the client clock is slow",
      { "Retry-After": "Wed, 16 Dec 2026 12:05:45 GMT", Date: "Wed, 16 Dec 2026 12:05:00 GMT" },
      45_000,
    ],
    [
      "an HTTP date that is not after the server's Date",
      { "retry-after": "Wed, 16 Dec 2026 11:55:00 GMT", date: "Wed, 16 Dec 2026 11:55:30 GMT" },
      0,
    ],
    [
      "an HTTP date with a Date header that is not a date",
      { "retry-after": "Wed, 16 Dec 2026 12:01:00 GMT", date: "yesterday" },
      60_000,
    ],
    [
      "an HTTP date with a Date header that is not a string",
      { "retry-after": "Wed, 16 Dec 2026 12:01:00 GMT", date: 1_765_886_400 },
      60_000,
    ],
    ["an HTTP date in the past", { "retry-after": "Tue, 15 Dec 2026 12:00:00 GMT" }, 0],
    [
      "an HTTP date with an impossible time",
      { "retry-after": "Wed, 16 Dec 2026 25:61:61 GMT" },
      2_000,
    ],
    ["an HTTP date missing its zone", { "retry-after": "Wed, 16 Dec 2026 12:01:00" }, 2_000],
    [
      "an HTTP date preceded by words V8 would skip",
      { "retry-after": "later: Wed, 16 Dec 2026 12:01:00 GMT" },
      2_000,
    ],
    [
      "an HTTP date followed by a time zone offset",
      { "retry-after": "Wed, 16 Dec 2026 12:01:00 GMT+0200" },
      2_000,
    ],
    [
      "an HTTP date with words V8 would skip",
      { "retry-after": "soon, 16 Dec 2026 12:01:00 GMT" },
      2_000,
    ],
  ] as const)("returns the delay for %s", async (_name, headers, expectedMs) => {
    const { getBackgroundRetryDelay } = await import("@/api/client")

    expect(getBackgroundRetryDelay(headers)).toBe(expectedMs)
  })
})
