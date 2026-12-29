import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const offline = vi.hoisted(() => ({ discardSessionRecords: vi.fn() }))

vi.mock("@/sw/offline", () => offline)

import { captureOfflineSession, discardOfflineSession } from "@/api/offlineSession"
import {
  acceptBrowserSessionGeneration,
  getBrowserSessionGeneration,
  rotateBrowserSession,
} from "@/stores/sessionEpoch"
import { deferred } from "@/tests/helpers/testHarness"

beforeEach(() => {
  vi.clearAllMocks()
  offline.discardSessionRecords.mockResolvedValue(undefined)
  localStorage.clear()
  acceptBrowserSessionGeneration()
})

afterEach(() => {
  vi.useRealTimers()
  localStorage.clear()
  acceptBrowserSessionGeneration()
})

describe("captureOfflineSession", () => {
  it("captures the verified session nonce and returns null for a foreign session marker", () => {
    rotateBrowserSession()
    const liveNonce = getBrowserSessionGeneration()
    expect(liveNonce).not.toBeNull()
    expect(captureOfflineSession()).toBe(liveNonce)

    localStorage.setItem(
      "ecosystem.session.generation.v1",
      JSON.stringify({ nonce: "foreign-session", hash: null })
    )
    expect(captureOfflineSession()).toBeNull()
  })
})

describe("discardOfflineSession", () => {
  it("discards the records of the ending session and waits for it", async () => {
    const discard = deferred<void>()
    offline.discardSessionRecords.mockImplementationOnce(() => discard.promise)
    let done = false

    const pending = discardOfflineSession("session-A").then(() => {
      done = true
    })
    await Promise.resolve()
    expect(offline.discardSessionRecords).toHaveBeenCalledExactlyOnceWith("session-A")
    expect(done).toBe(false)

    discard.resolve()
    await pending
    expect(done).toBe(true)
  })

  it("leaves no timeout pending once the queue has answered", async () => {
    vi.useFakeTimers()
    offline.discardSessionRecords.mockResolvedValueOnce(undefined)

    await expect(discardOfflineSession("session-A")).resolves.toBeUndefined()
    expect(vi.getTimerCount()).toBe(0)
  })

  it("never blocks sign-out on an unavailable queue, and leaves no timer behind", async () => {
    vi.useFakeTimers()
    offline.discardSessionRecords.mockRejectedValueOnce(new Error("IndexedDB unavailable"))

    await expect(discardOfflineSession("session-A")).resolves.toBeUndefined()
    expect(vi.getTimerCount()).toBe(0)
  })

  it("gives up on a busy queue after exactly three seconds and absorbs a late failure", async () => {
    vi.useFakeTimers()
    const discard = deferred<void>()
    offline.discardSessionRecords.mockImplementationOnce(() => discard.promise)
    let done = false

    const pending = discardOfflineSession("session-A").then(() => {
      done = true
    })
    await vi.advanceTimersByTimeAsync(2_999)
    expect(done).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    await pending
    expect(done).toBe(true)
    expect(vi.getTimerCount()).toBe(0)

    discard.reject(new Error("late db error"))
    await Promise.resolve()
  })
})
