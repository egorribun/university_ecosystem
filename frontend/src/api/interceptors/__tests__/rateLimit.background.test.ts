import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import {
  isRateLimited,
  scheduleRateLimitWindow,
  waitForRateLimitWindow,
  waitForRetryAfter,
} from "../rateLimit"

describe("waitForRetryAfter — the wait a background request owes its own 429", () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.clearAllTimers()
    vi.useRealTimers()
  })

  it("resolves exactly when the delay has passed, without a signal", async () => {
    const settled = vi.fn()
    void waitForRetryAfter(5_000).then(settled)

    await vi.advanceTimersByTimeAsync(4_999)
    expect(settled).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(1)
    expect(settled).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(0)
  })

  it("never opens the client-wide window other requests wait behind", async () => {
    const waiting = waitForRetryAfter(30_000)

    expect(isRateLimited()).toBe(false)
    // A request that is not the one that got the 429 passes straight through.
    await expect(waitForRateLimitWindow()).resolves.toBeUndefined()

    await vi.advanceTimersByTimeAsync(30_000)
    await expect(waiting).resolves.toBeUndefined()
    expect(isRateLimited()).toBe(false)
  })

  it("is not lengthened or shortened by a window another request opens", async () => {
    const settled = vi.fn()
    void waitForRetryAfter(2_000).then(settled)

    scheduleRateLimitWindow(60_000)
    await vi.advanceTimersByTimeAsync(2_000)

    // Its own Retry-After is over; the shared window is the caller's next wait.
    expect(settled).toHaveBeenCalledOnce()
    expect(isRateLimited()).toBe(true)
    await vi.advanceTimersByTimeAsync(58_000)
    expect(isRateLimited()).toBe(false)
  })

  it("never wraps an enormous delay around to an immediate retry", async () => {
    const settled = vi.fn()
    void waitForRetryAfter(Number.MAX_SAFE_INTEGER).then(settled)

    // A timer given more than 2^31 - 1 ms fires at once; the wait is capped instead.
    await vi.advanceTimersByTimeAsync(1)
    expect(settled).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(2_147_483_645)
    expect(settled).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(settled).toHaveBeenCalledOnce()
  })

  it("resolves at once for a zero delay", async () => {
    const settled = vi.fn()
    void waitForRetryAfter(0).then(settled)

    await vi.advanceTimersByTimeAsync(0)
    expect(settled).toHaveBeenCalledOnce()
  })

  it("rejects with an AbortError, without arming a timer, when the signal is already aborted", async () => {
    const controller = new AbortController()
    controller.abort()
    const addListener = vi.spyOn(controller.signal, "addEventListener")

    const waiting = waitForRetryAfter(5_000, controller.signal)

    await expect(waiting).rejects.toMatchObject({ name: "AbortError", message: "Aborted" })
    await expect(waiting).rejects.toBeInstanceOf(DOMException)
    expect(vi.getTimerCount()).toBe(0)
    expect(addListener).not.toHaveBeenCalled()
  })

  it("rejects with an AbortError mid-wait and releases its timer and listener", async () => {
    const controller = new AbortController()
    const removeListener = vi.spyOn(controller.signal, "removeEventListener")
    const waiting = waitForRetryAfter(5_000, controller.signal)
    const settled = waiting.catch((error: unknown) => error)

    await vi.advanceTimersByTimeAsync(1_000)
    controller.abort()

    const reason = await settled
    expect(reason).toBeInstanceOf(DOMException)
    expect(reason).toMatchObject({ name: "AbortError", message: "Aborted" })
    expect(removeListener).toHaveBeenCalledWith("abort", expect.any(Function))
    expect(vi.getTimerCount()).toBe(0)
  })

  it("removes its abort listener when the delay passes first", async () => {
    const controller = new AbortController()
    const removeListener = vi.spyOn(controller.signal, "removeEventListener")
    const waiting = waitForRetryAfter(1_000, controller.signal)

    await vi.advanceTimersByTimeAsync(1_000)

    await expect(waiting).resolves.toBeUndefined()
    expect(removeListener).toHaveBeenCalledWith("abort", expect.any(Function))
    // Aborting afterwards has nothing left to reject.
    controller.abort()
    expect(vi.getTimerCount()).toBe(0)
  })
})
