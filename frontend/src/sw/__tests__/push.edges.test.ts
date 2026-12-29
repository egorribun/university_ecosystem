// Behavioral edge tests for sw/push.ts refresh lifecycle.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { initPushHandlers } from "../push"

const VALID_USER_ID = "00000000-0000-4000-8000-000000000001"
const NOTIFICATION_ID = "018f10c0-0000-7000-8000-000000000201"

interface MockWindowClient {
  visibilityState: DocumentVisibilityState
  postMessage: ReturnType<typeof vi.fn>
}

function createDeferred<T>() {
  let resolve: (value: T) => void = () => {}
  const promise = new Promise<T>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

describe("Service Worker push handler refresh lifecycle", () => {
  let listeners: Record<string, (event: Event) => void>
  let mockClients: {
    matchAll: ReturnType<typeof vi.fn>
    openWindow: ReturnType<typeof vi.fn>
  }
  let mockRegistration: {
    showNotification: ReturnType<typeof vi.fn>
  }
  let onlineSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    listeners = {}
    vi.spyOn(globalThis, "addEventListener").mockImplementation((type, listener) => {
      if (typeof listener === "function") {
        listeners[type] = listener
      }
    })

    mockClients = {
      matchAll: vi.fn().mockResolvedValue([]),
      openWindow: vi.fn().mockResolvedValue({ url: `${window.location.origin}/` }),
    }
    mockRegistration = {
      showNotification: vi.fn().mockResolvedValue(undefined),
    }

    vi.stubGlobal("clients", mockClients)
    vi.stubGlobal("registration", mockRegistration)
    onlineSpy = vi.spyOn(navigator, "onLine", "get").mockReturnValue(true)

    initPushHandlers()
  })

  afterEach(() => {
    onlineSpy.mockRestore()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it("keeps waitUntil pending until open windows receive the refresh hint", async () => {
    const matchAllStarted = createDeferred<void>()
    const matchAllResult = createDeferred<MockWindowClient[]>()
    const client: MockWindowClient = {
      visibilityState: "visible",
      postMessage: vi.fn(),
    }

    mockClients.matchAll.mockImplementation(() => {
      matchAllStarted.resolve()
      return matchAllResult.promise
    })
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ id: VALID_USER_ID }),
      })
    )

    const tasks: Array<Promise<unknown>> = []
    const event = Object.assign(new Event("push"), {
      data: {
        json: () => ({
          title: "Private alert",
          body: "Confirmed preview",
          data: {
            type: "news.published",
            recipientUserId: VALID_USER_ID,
            notificationId: NOTIFICATION_ID,
            url: "/news/42",
          },
        }),
        text: () => "",
      },
      waitUntil: (promise: Promise<unknown>) => {
        tasks.push(promise)
      },
    })

    listeners.push?.(event)
    expect(tasks).toHaveLength(1)
    const [handling] = tasks
    if (!handling) {
      throw new Error("Expected waitUntil to receive a promise")
    }

    let settled = false
    const completion = handling.then(() => {
      settled = true
    })

    await matchAllStarted.promise
    await Promise.resolve()
    await Promise.resolve()

    expect(mockRegistration.showNotification).toHaveBeenCalledOnce()
    expect(settled).toBe(false)
    expect(client.postMessage).not.toHaveBeenCalled()

    matchAllResult.resolve([client])
    await completion

    expect(settled).toBe(true)
    expect(client.postMessage).toHaveBeenCalledExactlyOnceWith({
      type: "PUSH_NOTIFICATION",
      notificationId: NOTIFICATION_ID,
      recipientUserId: VALID_USER_ID,
    })
  })
})
