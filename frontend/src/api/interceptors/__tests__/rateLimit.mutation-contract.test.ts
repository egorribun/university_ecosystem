import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { InternalAxiosRequestConfig } from "axios"

type QueueConfig = InternalAxiosRequestConfig & {
  __clientRateLimitAcquired?: boolean
  signal?: AbortSignal
}

const makeConfig = (method = "get", signal?: AbortSignal): QueueConfig =>
  ({ method, headers: {}, signal }) as QueueConfig

const flushMicrotasks = async () => {
  await Promise.resolve()
  await Promise.resolve()
}

/**
 * Await a queue promise that must already be settled once fake time has been
 * advanced.  A bounded check fails immediately instead of hanging until the
 * Vitest timeout when a timer-arithmetic regression never fires the timer.
 */
const expectSettledNow = async (wait: Promise<void>) => {
  let settled = false
  void wait.then(
    () => {
      settled = true
    },
    () => {
      settled = true
    }
  )
  await vi.advanceTimersByTimeAsync(0)
  expect(settled).toBe(true)
  await wait
}

/**
 * The interceptor keeps its counters at module scope and reads its limits at
 * import time.  Loading a fresh module per test makes each contract describe a
 * single, deterministic limiter instance instead of relying on private reset
 * hooks or leaking queue state between tests.
 */
describe("rateLimit mutation contracts", () => {
  beforeEach(() => {
    vi.resetModules()
    vi.useFakeTimers()
    vi.stubEnv("VITE_API_RATE_LIMIT_PER_MINUTE", "90")
    vi.stubEnv("VITE_API_RATE_LIMIT_MAX_CONCURRENT", "20")
  })

  afterEach(() => {
    vi.clearAllTimers()
    vi.unstubAllEnvs()
    vi.useRealTimers()
  })

  it.each([
    ["zero", "0"],
    ["non-numeric", "not-a-number"],
  ])("falls back to a positive request limit for %s configuration", async (_label, value) => {
    vi.stubEnv("VITE_API_RATE_LIMIT_PER_MINUTE", value)
    const { waitForClientQueueSlot, releaseClientQueueSlot } = await import("../rateLimit")
    const request = makeConfig()

    // A zero/NaN limit would queue the very first request forever.  Inspect
    // the marker after a bounded microtask flush so a broken configuration
    // fails fast instead of turning into a mutation-test timeout.
    void waitForClientQueueSlot(request)
    await flushMicrotasks()

    expect(request.__clientRateLimitAcquired).toBe(true)
    releaseClientQueueSlot(request)
  })

  it("keeps an explicit decimal parser radix for prefixed values", async () => {
    // Number.parseInt("0x10", 10) is zero and therefore uses the documented
    // fallback.  Omitting the radix would parse it as hexadecimal (16), which
    // would unexpectedly throttle the seventeenth request.
    vi.stubEnv("VITE_API_RATE_LIMIT_PER_MINUTE", "0x10")
    const { waitForClientQueueSlot, releaseClientQueueSlot } = await import("../rateLimit")
    const requests = Array.from({ length: 17 }, () => makeConfig())

    for (const request of requests.slice(0, 16)) {
      await waitForClientQueueSlot(request)
    }

    void waitForClientQueueSlot(requests[16]!)
    await flushMicrotasks()

    expect(requests[16]!.__clientRateLimitAcquired).toBe(true)
    for (const request of requests) {
      releaseClientQueueSlot(request)
    }
  })

  it("preserves the default abort message for primitive reasons", async () => {
    const { waitForClientQueueSlot } = await import("../rateLimit")
    const controller = new AbortController()
    controller.abort("navigation cancelled")

    await expect(
      waitForClientQueueSlot(makeConfig("get", controller.signal))
    ).rejects.toMatchObject({
      name: "AbortError",
      message: "Aborted",
    })
  })

  it("keeps an active window waiter pending when no signal is provided", async () => {
    const { scheduleRateLimitWindow, waitForRateLimitWindow } = await import("../rateLimit")

    scheduleRateLimitWindow(10_000)
    let settled = false
    const waiter = waitForRateLimitWindow().then(() => {
      settled = true
    })
    await flushMicrotasks()

    expect(settled).toBe(false)
    await vi.advanceTimersByTimeAsync(10_000)
    await waiter
    expect(settled).toBe(true)
  })

  it("fails fast if a queued client waiter is never resolved", async () => {
    vi.stubEnv("VITE_API_RATE_LIMIT_MAX_CONCURRENT", "1")
    const { releaseClientQueueSlot, waitForClientQueueSlot } = await import("../rateLimit")
    const active = makeConfig()
    const queued = makeConfig()

    await waitForClientQueueSlot(active)
    const pending = waitForClientQueueSlot(queued)
    await flushMicrotasks()

    const settled = Promise.race([
      pending.then(() => true),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 25)),
    ])
    releaseClientQueueSlot(active)
    await vi.advanceTimersByTimeAsync(25)
    await expect(settled).resolves.toBe(true)
    await pending
    releaseClientQueueSlot(queued)
  })

  it("registers the abort listener with the canonical event and once option", async () => {
    const { scheduleRateLimitWindow, waitForRateLimitWindow } = await import("../rateLimit")
    const controller = new AbortController()
    const addEventListenerSpy = vi.spyOn(controller.signal, "addEventListener")

    scheduleRateLimitWindow(10_000)
    const waiter = waitForRateLimitWindow(controller.signal)

    expect(addEventListenerSpy).toHaveBeenCalledWith(
      "abort",
      expect.any(Function),
      expect.objectContaining({ once: true })
    )

    controller.abort()
    await expect(waiter).rejects.toMatchObject({ name: "AbortError", message: "Aborted" })
  })

  it("does not replace an equal server-window target", async () => {
    const { isRateLimited, scheduleRateLimitWindow } = await import("../rateLimit")
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout")

    scheduleRateLimitWindow(10_000)
    scheduleRateLimitWindow(10_000)

    expect(isRateLimited()).toBe(true)
    expect(setTimeoutSpy).toHaveBeenCalledTimes(1)
  })

  it("returns immediately at the exact server-window expiry boundary", async () => {
    const { scheduleRateLimitWindow, waitForRateLimitWindow } = await import("../rateLimit")

    scheduleRateLimitWindow(10_000)
    vi.setSystemTime(Date.now() + 10_000)

    let settledAtBoundary = false
    void waitForRateLimitWindow().then(() => {
      settledAtBoundary = true
    })
    await flushMicrotasks()

    expect(settledAtBoundary).toBe(true)
  })

  it("does not decrement a queue counter for a phantom acquired marker", async () => {
    vi.stubEnv("VITE_API_RATE_LIMIT_MAX_CONCURRENT", "2")
    const { releaseClientQueueSlot, waitForClientQueueSlot } = await import("../rateLimit")
    const phantom = makeConfig()
    phantom.__clientRateLimitAcquired = true
    releaseClientQueueSlot(phantom)

    const first = makeConfig()
    const second = makeConfig()
    const third = makeConfig()
    await waitForClientQueueSlot(first)
    await waitForClientQueueSlot(second)
    const thirdWait = waitForClientQueueSlot(third)
    const acquiredImmediately = await Promise.race([
      thirdWait.then(() => true),
      Promise.resolve(false),
    ])

    expect(acquiredImmediately).toBe(false)
    releaseClientQueueSlot(first)
    await thirdWait
    expect(third.__clientRateLimitAcquired).toBe(true)
    releaseClientQueueSlot(second)
    releaseClientQueueSlot(third)
  })

  it("does not release a GET queue slot for an acquired non-GET request", async () => {
    vi.stubEnv("VITE_API_RATE_LIMIT_MAX_CONCURRENT", "1")
    const { releaseClientQueueSlot, waitForClientQueueSlot } = await import("../rateLimit")
    const first = makeConfig("get")
    const queued = makeConfig("get")
    const post = makeConfig("post")

    await waitForClientQueueSlot(first)
    const queuedWait = waitForClientQueueSlot(queued)
    await flushMicrotasks()
    expect(queued.__clientRateLimitAcquired).toBeUndefined()

    post.__clientRateLimitAcquired = true
    releaseClientQueueSlot(post)
    await flushMicrotasks()
    expect(queued.__clientRateLimitAcquired).toBeUndefined()

    releaseClientQueueSlot(first)
    await queuedWait
    expect(queued.__clientRateLimitAcquired).toBe(true)
    releaseClientQueueSlot(queued)
  })

  it("drains an expired online window safely when no waiters are queued", async () => {
    const { isRateLimited, scheduleRateLimitWindow } = await import("../rateLimit")

    scheduleRateLimitWindow(10_000)
    vi.setSystemTime(Date.now() + 10_001)

    expect(() => window.dispatchEvent(new Event("online"))).not.toThrow()
    expect(isRateLimited()).toBe(false)
    expect(vi.getTimerCount()).toBe(0)
  })

  it("keeps parser and timer arithmetic explicit at their boundaries", async () => {
    const { getClientQueueResetDelay, getClientQueueWindowTarget, parsePositiveInteger } =
      await import("../rateLimit")

    expect(parsePositiveInteger(undefined, 90)).toBe(90)
    expect(parsePositiveInteger(null, 90)).toBe(90)
    expect(parsePositiveInteger("12", 90)).toBe(12)
    expect(parsePositiveInteger("0", 90)).toBe(90)
    expect(getClientQueueWindowTarget(1_000_000)).toBe(1_060_000)
    expect(getClientQueueResetDelay(10_000, 9_000)).toBe(1_000)
    expect(getClientQueueResetDelay(9_000, 10_000)).toBe(0)
  })

  it("does not over-admit at the exact concurrency boundary", async () => {
    vi.stubEnv("VITE_API_RATE_LIMIT_MAX_CONCURRENT", "2")
    const { releaseClientQueueSlot, waitForClientQueueSlot } = await import("../rateLimit")
    const first = makeConfig()
    const second = makeConfig()
    const third = makeConfig()

    await waitForClientQueueSlot(first)
    await waitForClientQueueSlot(second)
    let settled = false
    const thirdWait = waitForClientQueueSlot(third).then(() => {
      settled = true
    })
    await flushMicrotasks()
    expect(settled).toBe(false)
    expect(third.__clientRateLimitAcquired).toBeUndefined()

    releaseClientQueueSlot(first)
    await thirdWait
    expect(third.__clientRateLimitAcquired).toBe(true)
    releaseClientQueueSlot(second)
    releaseClientQueueSlot(third)
  })

  it("removes an aborted queued waiter and wakes the next request", async () => {
    vi.stubEnv("VITE_API_RATE_LIMIT_MAX_CONCURRENT", "1")
    const { releaseClientQueueSlot, waitForClientQueueSlot } = await import("../rateLimit")
    const active = makeConfig()
    const firstController = new AbortController()
    const first = makeConfig("get", firstController.signal)
    const second = makeConfig()

    await waitForClientQueueSlot(active)
    const firstWait = waitForClientQueueSlot(first)
    const secondWait = waitForClientQueueSlot(second)
    await flushMicrotasks()

    firstController.abort()
    await expect(firstWait).rejects.toMatchObject({ name: "AbortError" })
    expect(second.__clientRateLimitAcquired).toBeUndefined()

    releaseClientQueueSlot(active)
    await secondWait
    expect(second.__clientRateLimitAcquired).toBe(true)
    releaseClientQueueSlot(second)
  })

  it("releases a slot when a granted waiter aborts before recursive reacquire", async () => {
    vi.stubEnv("VITE_API_RATE_LIMIT_MAX_CONCURRENT", "1")
    const { releaseClientQueueSlot, waitForClientQueueSlot } = await import("../rateLimit")
    const active = makeConfig()
    const controller = new AbortController()
    const queued = makeConfig("get", controller.signal)

    await waitForClientQueueSlot(active)
    const queuedWait = waitForClientQueueSlot(queued)
    await flushMicrotasks()

    // Releasing the active request synchronously grants the queued waiter,
    // but its recursive reacquire only runs in a later microtask. Aborting in
    // this gap exercises the race cleanup and prevents a stranded slot.
    releaseClientQueueSlot(active)
    controller.abort()

    await expect(queuedWait).rejects.toMatchObject({ name: "AbortError" })
    expect(queued.__clientRateLimitAcquired).toBeUndefined()
  })

  it("is safe when releasing the final slot without queued waiters", async () => {
    const { releaseClientQueueSlot, waitForClientQueueSlot } = await import("../rateLimit")
    const request = makeConfig()
    await waitForClientQueueSlot(request)
    expect(() => releaseClientQueueSlot(request)).not.toThrow()
    expect(request.__clientRateLimitAcquired).toBe(false)
  })

  it("does not drop a fresh timestamp at index zero while pruning", async () => {
    vi.stubEnv("VITE_API_RATE_LIMIT_PER_MINUTE", "1")
    vi.stubEnv("VITE_API_RATE_LIMIT_MAX_CONCURRENT", "2")
    vi.setSystemTime(1_000_000)
    const { releaseClientQueueSlot, waitForClientQueueSlot } = await import("../rateLimit")
    const first = makeConfig()
    const second = makeConfig()

    await waitForClientQueueSlot(first)
    releaseClientQueueSlot(first)

    vi.setSystemTime(1_000_001)
    const secondWait = waitForClientQueueSlot(second)
    await flushMicrotasks()
    expect(second.__clientRateLimitAcquired).toBeUndefined()

    // The oldest timestamp is exactly at the expiry boundary.  The strict
    // `>` check keeps it blocked until the rolling window actually expires.
    await vi.advanceTimersByTimeAsync(59_999)
    await expectSettledNow(secondWait)
    expect(second.__clientRateLimitAcquired).toBe(true)
    releaseClientQueueSlot(second)
  })

  it("schedules the rolling-window reset from the oldest timestamp", async () => {
    vi.stubEnv("VITE_API_RATE_LIMIT_PER_MINUTE", "1")
    vi.stubEnv("VITE_API_RATE_LIMIT_MAX_CONCURRENT", "2")
    vi.setSystemTime(1_000_000)
    const { releaseClientQueueSlot, waitForClientQueueSlot } = await import("../rateLimit")
    const first = makeConfig()
    const second = makeConfig()
    const timeoutSpy = vi.spyOn(globalThis, "setTimeout")

    await waitForClientQueueSlot(first)
    releaseClientQueueSlot(first)
    vi.setSystemTime(1_000_001)
    void waitForClientQueueSlot(second)
    await flushMicrotasks()

    const delay = timeoutSpy.mock.calls.at(-1)?.[1]
    expect(delay).toBe(59_999)
  })

  it("removes only the expired prefix when a fresh timestamp follows it", async () => {
    vi.stubEnv("VITE_API_RATE_LIMIT_PER_MINUTE", "2")
    vi.stubEnv("VITE_API_RATE_LIMIT_MAX_CONCURRENT", "2")
    vi.setSystemTime(1_000_000)
    const { releaseClientQueueSlot, waitForClientQueueSlot } = await import("../rateLimit")
    const first = makeConfig()
    const second = makeConfig()
    const third = makeConfig()

    await waitForClientQueueSlot(first)
    releaseClientQueueSlot(first)
    vi.setSystemTime(1_030_000)
    await waitForClientQueueSlot(second)
    releaseClientQueueSlot(second)

    vi.setSystemTime(1_060_001)
    await waitForClientQueueSlot(third)
    expect(third.__clientRateLimitAcquired).toBe(true)
    releaseClientQueueSlot(third)
  })

  it("does not schedule a rolling timer when notify has no waiters", async () => {
    vi.stubEnv("VITE_API_RATE_LIMIT_PER_MINUTE", "1")
    const { releaseClientQueueSlot, waitForClientQueueSlot } = await import("../rateLimit")
    const request = makeConfig()

    await waitForClientQueueSlot(request)
    releaseClientQueueSlot(request)

    expect(vi.getTimerCount()).toBe(0)
  })

  it("keeps a waiter blocked at the concurrency boundary without opening a window timer", async () => {
    vi.stubEnv("VITE_API_RATE_LIMIT_PER_MINUTE", "1")
    vi.stubEnv("VITE_API_RATE_LIMIT_MAX_CONCURRENT", "1")
    const { releaseClientQueueSlot, waitForClientQueueSlot } = await import("../rateLimit")
    const active = makeConfig()
    const firstController = new AbortController()
    const first = makeConfig("get", firstController.signal)
    const second = makeConfig()

    await waitForClientQueueSlot(active)
    const firstWait = waitForClientQueueSlot(first)
    const secondWait = waitForClientQueueSlot(second)
    await flushMicrotasks()

    firstController.abort()
    await expect(firstWait).rejects.toMatchObject({ name: "AbortError" })
    expect(vi.getTimerCount()).toBe(0)

    releaseClientQueueSlot(active)
    await vi.advanceTimersByTimeAsync(60_000)
    await secondWait
    expect(second.__clientRateLimitAcquired).toBe(true)
    releaseClientQueueSlot(second)
  })

  it("grants only the available capacity and keeps later waiters queued", async () => {
    vi.stubEnv("VITE_API_RATE_LIMIT_PER_MINUTE", "90")
    vi.stubEnv("VITE_API_RATE_LIMIT_MAX_CONCURRENT", "2")
    const { releaseClientQueueSlot, waitForClientQueueSlot } = await import("../rateLimit")
    const active = makeConfig()
    const activePeer = makeConfig()
    const first = makeConfig()
    const second = makeConfig()

    await waitForClientQueueSlot(active)
    await waitForClientQueueSlot(activePeer)
    const firstWait = waitForClientQueueSlot(first)
    const secondWait = waitForClientQueueSlot(second)
    await flushMicrotasks()

    releaseClientQueueSlot(active)
    await firstWait
    expect(first.__clientRateLimitAcquired).toBe(true)
    expect(second.__clientRateLimitAcquired).toBeUndefined()

    let secondSettled = false
    void secondWait.then(() => {
      secondSettled = true
    })
    releaseClientQueueSlot(first)
    for (let index = 0; index < 10 && !secondSettled; index += 1) {
      await Promise.resolve()
    }
    expect(secondSettled).toBe(true)
    expect(second.__clientRateLimitAcquired).toBe(true)
    releaseClientQueueSlot(activePeer)
    releaseClientQueueSlot(second)
  })

  it("uses the smallest available concurrency and window capacity exactly once", async () => {
    vi.stubEnv("VITE_API_RATE_LIMIT_PER_MINUTE", "90")
    vi.stubEnv("VITE_API_RATE_LIMIT_MAX_CONCURRENT", "3")
    const { releaseClientQueueSlot, waitForClientQueueSlot } = await import("../rateLimit")
    const active = makeConfig()
    const activePeer = makeConfig()
    const activeThird = makeConfig()
    const first = makeConfig()
    const second = makeConfig()

    await waitForClientQueueSlot(active)
    await waitForClientQueueSlot(activePeer)
    await waitForClientQueueSlot(activeThird)
    let secondSettled = false
    const firstWait = waitForClientQueueSlot(first)
    const secondWait = waitForClientQueueSlot(second).then(() => {
      secondSettled = true
    })
    await flushMicrotasks()

    // One concurrency slot is available while the rolling-window budget is
    // much larger.  Only the first waiter may be granted; max/add mutations
    // would over-admit the second waiter as well.
    releaseClientQueueSlot(active)
    await firstWait
    await flushMicrotasks()
    expect(first.__clientRateLimitAcquired).toBe(true)
    expect(secondSettled).toBe(false)
    expect(second.__clientRateLimitAcquired).toBeUndefined()

    releaseClientQueueSlot(first)
    await secondWait
    expect(second.__clientRateLimitAcquired).toBe(true)
    releaseClientQueueSlot(activePeer)
    releaseClientQueueSlot(activeThird)
    releaseClientQueueSlot(second)
  })

  it("does not grant more queued requests than the remaining rolling-window capacity", async () => {
    vi.stubEnv("VITE_API_RATE_LIMIT_PER_MINUTE", "2")
    vi.stubEnv("VITE_API_RATE_LIMIT_MAX_CONCURRENT", "4")
    vi.setSystemTime(1_000_000)
    const { releaseClientQueueSlot, waitForClientQueueSlot } = await import("../rateLimit")
    const firstActive = makeConfig()
    const secondActive = makeConfig()
    const firstQueued = makeConfig()
    const secondQueued = makeConfig()

    await waitForClientQueueSlot(firstActive)
    vi.setSystemTime(1_030_000)
    await waitForClientQueueSlot(secondActive)

    const firstWait = waitForClientQueueSlot(firstQueued)
    const secondWait = waitForClientQueueSlot(secondQueued)
    await flushMicrotasks()

    // At this point the first timestamp has expired, while the second one is
    // still fresh. Releasing one concurrent slot leaves exactly one rolling-
    // window slot, so only the first queued request may be granted.
    vi.setSystemTime(1_060_001)
    releaseClientQueueSlot(firstActive)
    await firstWait
    await flushMicrotasks()
    expect(firstQueued.__clientRateLimitAcquired).toBe(true)
    expect(secondQueued.__clientRateLimitAcquired).toBeUndefined()

    releaseClientQueueSlot(firstQueued)
    releaseClientQueueSlot(secondActive)
    await vi.advanceTimersByTimeAsync(60_000)
    await expectSettledNow(secondWait)
    expect(secondQueued.__clientRateLimitAcquired).toBe(true)
    releaseClientQueueSlot(secondQueued)
  })

  it("rejects an aborted queued waiter and removes its listener after grant cleanup", async () => {
    vi.stubEnv("VITE_API_RATE_LIMIT_MAX_CONCURRENT", "1")
    const { releaseClientQueueSlot, waitForClientQueueSlot } = await import("../rateLimit")
    const active = makeConfig()
    const controller = new AbortController()
    const addSpy = vi.spyOn(controller.signal, "addEventListener")
    const removeSpy = vi.spyOn(controller.signal, "removeEventListener")
    const queued = makeConfig("get", controller.signal)

    await waitForClientQueueSlot(active)
    const queuedWait = waitForClientQueueSlot(queued)
    await flushMicrotasks()
    expect(addSpy).toHaveBeenCalledWith(
      "abort",
      expect.any(Function),
      expect.objectContaining({ once: true })
    )

    controller.abort()
    await expect(queuedWait).rejects.toMatchObject({ name: "AbortError" })
    expect(removeSpy).toHaveBeenCalledWith("abort", expect.any(Function))

    releaseClientQueueSlot(active)
    await flushMicrotasks()
    expect(removeSpy).toHaveBeenCalledWith("abort", expect.any(Function))
  })

  it("preserves the exact abort event and message for a server-window waiter", async () => {
    const { scheduleRateLimitWindow, waitForRateLimitWindow } = await import("../rateLimit")
    const controller = new AbortController()
    const addSpy = vi.spyOn(controller.signal, "addEventListener")
    const removeSpy = vi.spyOn(controller.signal, "removeEventListener")

    scheduleRateLimitWindow(10_000)
    const waiter = waitForRateLimitWindow(controller.signal)
    expect(addSpy).toHaveBeenCalledWith(
      "abort",
      expect.any(Function),
      expect.objectContaining({ once: true })
    )

    controller.abort()
    await expect(waiter).rejects.toMatchObject({ name: "AbortError", message: "Aborted" })
    await vi.advanceTimersByTimeAsync(10_000)
    expect(removeSpy).toHaveBeenCalledWith("abort", expect.any(Function))
  })

  it("releases its abort listener when the server window passes before any abort", async () => {
    const { scheduleRateLimitWindow, waitForRateLimitWindow } = await import("../rateLimit")
    const controller = new AbortController()
    const addSpy = vi.spyOn(controller.signal, "addEventListener")
    const removeSpy = vi.spyOn(controller.signal, "removeEventListener")

    scheduleRateLimitWindow(10_000)
    const waiter = waitForRateLimitWindow(controller.signal)
    await vi.advanceTimersByTimeAsync(10_000)
    await expect(waiter).resolves.toBeUndefined()

    const registered = addSpy.mock.calls[0]?.[1]
    expect(registered).toBeInstanceOf(Function)
    expect(removeSpy).toHaveBeenCalledWith("abort", registered)
  })

  it("does not wake an aborted window waiter again when the window opens", async () => {
    const { scheduleRateLimitWindow, waitForRateLimitWindow } = await import("../rateLimit")
    const controller = new AbortController()
    const removeSpy = vi.spyOn(controller.signal, "removeEventListener")

    scheduleRateLimitWindow(10_000)
    const unsignalled = waitForRateLimitWindow()
    const aborted = waitForRateLimitWindow(controller.signal)
    const rejection = expect(aborted).rejects.toMatchObject({ name: "AbortError" })

    controller.abort()
    await rejection
    expect(removeSpy).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(10_000)
    await expect(unsignalled).resolves.toBeUndefined()
    // The aborted waiter left the queue on abort: the opening window does not reach it again.
    expect(removeSpy).toHaveBeenCalledTimes(1)
  })

  it("uses a non-negative delay for the server-window timer", async () => {
    const { scheduleRateLimitWindow } = await import("../rateLimit")
    const timeoutSpy = vi.spyOn(globalThis, "setTimeout")

    scheduleRateLimitWindow(10_000)

    expect(timeoutSpy.mock.calls.at(-1)?.[1]).toBe(10_000)
  })

  it("keeps an active server window after an online event", async () => {
    const { isRateLimited, scheduleRateLimitWindow } = await import("../rateLimit")

    scheduleRateLimitWindow(10_000)
    window.dispatchEvent(new Event("online"))

    expect(isRateLimited()).toBe(true)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(isRateLimited()).toBe(false)
  })

  it("resolves every queued waiter during online window cleanup", async () => {
    const { scheduleRateLimitWindow, waitForRateLimitWindow } = await import("../rateLimit")

    scheduleRateLimitWindow(1_000)
    const firstWaiter = waitForRateLimitWindow()
    const secondWaiter = waitForRateLimitWindow()
    vi.setSystemTime(Date.now() + 1_001)

    window.dispatchEvent(new Event("online"))

    await expect(Promise.all([firstWaiter, secondWaiter])).resolves.toEqual([undefined, undefined])
  })

  it("does not release a queued GET when a manually marked POST is released", async () => {
    vi.stubEnv("VITE_API_RATE_LIMIT_MAX_CONCURRENT", "1")
    const { releaseClientQueueSlot, waitForClientQueueSlot } = await import("../rateLimit")
    const active = makeConfig()
    const queued = makeConfig()
    const post = makeConfig("post")

    await waitForClientQueueSlot(active)
    const queuedWait = waitForClientQueueSlot(queued)
    await flushMicrotasks()
    post.__clientRateLimitAcquired = true
    releaseClientQueueSlot(post)
    expect(queued.__clientRateLimitAcquired).toBeUndefined()

    releaseClientQueueSlot(active)
    const granted = await Promise.race([
      queuedWait.then(() => true),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 25)),
    ])
    expect(granted).toBe(true)
    expect(queued.__clientRateLimitAcquired).toBe(true)
    releaseClientQueueSlot(queued)
  })

  it("resolves exactly one waiter per released concurrency slot", async () => {
    vi.stubEnv("VITE_API_RATE_LIMIT_PER_MINUTE", "90")
    vi.stubEnv("VITE_API_RATE_LIMIT_MAX_CONCURRENT", "2")
    const { releaseClientQueueSlot, waitForClientQueueSlot } = await import("../rateLimit")
    const active = makeConfig()
    const activePeer = makeConfig()
    const queued = Array.from({ length: 3 }, () => makeConfig())

    await waitForClientQueueSlot(active)
    await waitForClientQueueSlot(activePeer)
    const waits = queued.map((request) => waitForClientQueueSlot(request))
    await flushMicrotasks()

    releaseClientQueueSlot(active)
    await waits[0]
    await flushMicrotasks()
    expect(queued[0]!.__clientRateLimitAcquired).toBe(true)
    expect(queued[1]!.__clientRateLimitAcquired).toBeUndefined()
    expect(queued[2]!.__clientRateLimitAcquired).toBeUndefined()

    releaseClientQueueSlot(queued[0])
    await waits[1]
    await flushMicrotasks()
    expect(queued[1]!.__clientRateLimitAcquired).toBe(true)
    expect(queued[2]!.__clientRateLimitAcquired).toBeUndefined()

    releaseClientQueueSlot(activePeer)
    releaseClientQueueSlot(queued[1])
    await waits[2]
    expect(queued[2]!.__clientRateLimitAcquired).toBe(true)
    releaseClientQueueSlot(queued[2])
  })

  it("drains an empty server-window waiter list without invoking a non-function", async () => {
    const { isRateLimited, scheduleRateLimitWindow } = await import("../rateLimit")

    scheduleRateLimitWindow(10)
    await vi.advanceTimersByTimeAsync(10)

    expect(isRateLimited()).toBe(false)
  })
})
