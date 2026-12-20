import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const offline = vi.hoisted(() => ({
  storePendingMutation: vi.fn(),
  discardSessionRecords: vi.fn(),
}))

vi.mock("@/sw/offline", () => offline)

import { SERVICE_WORKER_MESSAGE_TYPES } from "@/constants/serviceWorkerMessages"
import {
  acceptBrowserSessionGeneration,
  getBrowserSessionGeneration,
  rotateBrowserSession,
} from "@/stores/sessionEpoch"
import {
  captureOfflineSession,
  discardOfflineSession,
  enqueueOfflineMutation,
} from "@/api/offlineMutationQueue"

describe("offlineMutationQueue ordering, sync fallbacks, and discard timeout boundaries", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.useRealTimers()
    offline.storePendingMutation.mockResolvedValue(undefined)
    offline.discardSessionRecords.mockResolvedValue(0)
    vi.stubGlobal("navigator", {})
    localStorage.clear()
    acceptBrowserSessionGeneration()
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    localStorage.clear()
    acceptBrowserSessionGeneration()
  })

  it("awaits persistence before touching service worker and propagates persistence failures", async () => {
    let resolveStore!: () => void
    offline.storePendingMutation.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolveStore = resolve
        })
    )

    const register = vi.fn().mockResolvedValue(undefined)
    const postMessage = vi.fn()
    const readyGetter = vi.fn(() => Promise.resolve({ sync: { register } }))
    const serviceWorker = {
      controller: { postMessage },
      get ready() {
        return readyGetter()
      },
    }
    vi.stubGlobal("navigator", { serviceWorker })

    const pending = enqueueOfflineMutation({
      url: "/api/v1/news",
      method: "POST",
      payload: { title: "Announcement" },
      headers: { "X-Custom": "yes" },
      category: "news",
    })

    await Promise.resolve()
    expect(readyGetter).not.toHaveBeenCalled()
    expect(register).not.toHaveBeenCalled()
    expect(postMessage).not.toHaveBeenCalled()

    resolveStore()
    await pending

    expect(offline.storePendingMutation).toHaveBeenCalledWith({
      url: "/api/v1/news",
      method: "POST",
      payload: { title: "Announcement" },
      headers: { "X-Custom": "yes" },
      category: "news",
      sessionNonce: null,
    })
    expect(register).toHaveBeenCalledWith("sync-offline-mutations")
    expect(postMessage).not.toHaveBeenCalled()

    const persistenceError = new Error("indexeddb quota exceeded")
    offline.storePendingMutation.mockRejectedValueOnce(persistenceError)
    register.mockClear()
    await expect(
      enqueueOfflineMutation({
        url: "/api/v1/events/1",
        method: "DELETE",
        payload: null,
      })
    ).rejects.toBe(persistenceError)
    expect(register).not.toHaveBeenCalled()
    expect(postMessage).not.toHaveBeenCalled()
  })

  it("falls back to controller.postMessage when background sync registration rejects or sync is undefined", async () => {
    const postMessage = vi.fn()
    const register = vi.fn().mockRejectedValue(new Error("sync denied"))
    vi.stubGlobal("navigator", {
      serviceWorker: {
        controller: { postMessage },
        ready: Promise.resolve({ sync: { register } }),
      },
    })

    await enqueueOfflineMutation({
      url: "/api/v1/profile",
      method: "PUT",
      payload: { bio: "hi" },
      category: "profile",
    })

    expect(register).toHaveBeenCalledWith("sync-offline-mutations")
    expect(postMessage).toHaveBeenCalledWith({
      type: SERVICE_WORKER_MESSAGE_TYPES.PROCESS_OFFLINE_QUEUES,
    })

    postMessage.mockClear()
    vi.stubGlobal("navigator", {
      serviceWorker: {
        controller: { postMessage },
        ready: Promise.resolve({ sync: undefined }),
      },
    })

    await enqueueOfflineMutation({
      url: "/api/v1/schedule",
      method: "PATCH",
      payload: { note: "room 101" },
      category: "schedule",
    })

    expect(postMessage).toHaveBeenCalledWith({
      type: SERVICE_WORKER_MESSAGE_TYPES.PROCESS_OFFLINE_QUEUES,
    })
  })

  it("captures verified session nonce and returns null for foreign session markers", () => {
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

  it("enforces exact 3000ms timeout boundary and positive count check in discardOfflineSession", async () => {
    offline.discardSessionRecords.mockResolvedValueOnce(1)
    await expect(discardOfflineSession("nonce-1")).resolves.toBe(true)

    offline.discardSessionRecords.mockResolvedValueOnce(0)
    await expect(discardOfflineSession("nonce-0")).resolves.toBe(false)

    offline.discardSessionRecords.mockResolvedValueOnce(-1)
    await expect(discardOfflineSession("nonce-neg")).resolves.toBe(false)

    vi.useFakeTimers()

    // Resolves at 2999ms (before 3000ms timeout) -> true.
    let resolveFast!: (count: number) => void
    offline.discardSessionRecords.mockImplementationOnce(
      () =>
        new Promise<number>((resolve) => {
          resolveFast = resolve
        })
    )
    let fastOutcome: boolean | undefined
    const fastPromise = discardOfflineSession("nonce-fast").then((value) => {
      fastOutcome = value
    })
    await vi.advanceTimersByTimeAsync(2_999)
    expect(fastOutcome).toBeUndefined()
    resolveFast(1)
    await fastPromise
    expect(fastOutcome).toBe(true)

    // Still pending at 2999ms, resolves false at +1ms (3000ms), late rejection absorbed safely.
    let rejectLate!: (error: Error) => void
    offline.discardSessionRecords.mockImplementationOnce(
      () =>
        new Promise<number>((_resolve, reject) => {
          rejectLate = reject
        })
    )
    let timedOutcome: boolean | undefined
    const timedPromise = discardOfflineSession("nonce-slow").then((value) => {
      timedOutcome = value
    })
    await vi.advanceTimersByTimeAsync(2_999)
    expect(timedOutcome).toBeUndefined()
    await vi.advanceTimersByTimeAsync(1)
    await timedPromise
    expect(timedOutcome).toBe(false)

    rejectLate(new Error("late db error"))
    await Promise.resolve()
  })
})
