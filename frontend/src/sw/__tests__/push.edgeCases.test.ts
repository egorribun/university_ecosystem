// Behavioral edge-case tests for sw/push.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import {
  DEFAULT_ICON,
  getDefaultNotificationBody,
  getDefaultNotificationTitle,
} from "@/push/notification-helpers"
import { storePendingNavigation, storePendingReport } from "../offline"
import { initPushHandlers } from "../push"

type OfflineModule = typeof import("../offline")

vi.mock("../offline", async (importOriginal) => {
  const actual = await importOriginal<OfflineModule>()
  return {
    ...actual,
    storePendingNavigation: vi.fn(),
    storePendingReport: vi.fn(),
  }
})

const VALID_USER_ID = "00000000-0000-4000-8000-000000000001"
const OTHER_VALID_USER_ID = "00000000-0000-4000-8000-000000000002"
const WINDOW_CSRF = "csrf-edge"
const WINDOW_SESSION = "session-edge"

interface MockWindowClient {
  visibilityState?: DocumentVisibilityState
  url?: string
  postMessage: ReturnType<typeof vi.fn>
  focus?: ReturnType<typeof vi.fn>
}

function createAnsweringWindow(): MockWindowClient {
  return {
    visibilityState: "visible",
    url: `${window.location.origin}/current`,
    postMessage: vi.fn((_message: unknown, transfer?: MessagePort[]) => {
      transfer?.[0]?.postMessage({ csrfToken: WINDOW_CSRF, sessionNonce: WINDOW_SESSION })
    }),
  }
}

describe("Service Worker push handler edge cases", () => {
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

    vi.mocked(storePendingNavigation).mockReset()
    vi.mocked(storePendingReport).mockReset()

    initPushHandlers()
  })

  afterEach(() => {
    vi.useRealTimers()
    onlineSpy.mockRestore()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  async function dispatchPush(payload: Record<string, unknown>) {
    const tasks: Array<Promise<unknown>> = []
    const event = Object.assign(new Event("push"), {
      data: {
        json: () => payload,
        text: () => "",
      },
      waitUntil: (promise: Promise<unknown>) => {
        tasks.push(promise)
      },
    })
    listeners.push?.(event)
    expect(tasks).toHaveLength(1)
    await Promise.all(tasks)
  }

  async function dispatchNotificationClick(options: {
    action?: unknown
    data: Record<string, unknown> | null
  }) {
    const tasks: Array<Promise<unknown>> = []
    const close = vi.fn()
    const event = Object.assign(new Event("notificationclick"), {
      action: options.action,
      notification: {
        close,
        data: options.data,
      },
      waitUntil: (promise: Promise<unknown>) => {
        tasks.push(promise)
      },
    })
    listeners.notificationclick?.(event)
    expect(tasks).toHaveLength(1)
    await Promise.all(tasks)
    return { close }
  }

  describe("recipient validation and native fallback", () => {
    it.each([
      { label: "leading prefix", recipientUserId: `prefix-${VALID_USER_ID}` },
      { label: "trailing suffix", recipientUserId: `${VALID_USER_ID}-suffix` },
    ])(
      "suppresses targeted native notifications when recipientUserId has a $label",
      async ({ recipientUserId }) => {
        const fetchMock = vi.fn().mockResolvedValue({
          ok: true,
          status: 200,
          json: async () => ({ id: recipientUserId }),
        })
        vi.stubGlobal("fetch", fetchMock)

        await dispatchPush({
          title: "Private alert",
          body: "Sensitive preview",
          data: {
            type: "news.published",
            recipientUserId,
          },
        })

        expect(fetchMock).not.toHaveBeenCalled()
        expect(mockRegistration.showNotification).not.toHaveBeenCalled()
      }
    )

    it("falls back to a generic notification when /api/v1/users/me returns a non-OK status with valid JSON", async () => {
      const fetchMock = vi.fn().mockResolvedValue({
        ok: false,
        status: 500,
        json: async () => ({ id: VALID_USER_ID }),
      })
      vi.stubGlobal("fetch", fetchMock)

      await dispatchPush({
        title: "Private alert",
        body: "Sensitive preview",
        data: {
          type: "schedule.changed",
          recipientUserId: VALID_USER_ID,
        },
      })

      expect(mockRegistration.showNotification).toHaveBeenCalledExactlyOnceWith(
        getDefaultNotificationTitle(),
        {
          body: getDefaultNotificationBody(),
          icon: DEFAULT_ICON,
          badge: DEFAULT_ICON,
          tag: "ue-neutral-notice",
          renotify: false,
          data: { url: "/" },
        }
      )
    })

    it("clears the recipient probe abort timer after /api/v1/users/me settles", async () => {
      vi.useFakeTimers()
      let capturedSignal: AbortSignal | null | undefined
      const fetchMock = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
        capturedSignal = init?.signal
        return Promise.resolve({
          ok: true,
          status: 200,
          json: async () => ({ id: VALID_USER_ID }),
        })
      })
      vi.stubGlobal("fetch", fetchMock)

      await dispatchPush({
        title: "Private alert",
        body: "Confirmed preview",
        data: {
          type: "schedule.changed",
          recipientUserId: VALID_USER_ID,
        },
      })

      expect(mockRegistration.showNotification).toHaveBeenCalledOnce()
      vi.advanceTimersByTime(2_500)
      expect(capturedSignal?.aborted).toBe(false)
    })

    it("probes /api/v1/users/me when recipientUserId is the only recipient-bound metadata", async () => {
      const fetchMock = vi.fn().mockResolvedValue({
        ok: false,
        status: 401,
        json: async () => ({}),
      })
      vi.stubGlobal("fetch", fetchMock)

      await dispatchPush({
        title: "Direct notice",
        body: "Account-scoped body",
        data: {
          recipientUserId: VALID_USER_ID,
        },
      })

      expect(fetchMock).toHaveBeenCalledExactlyOnceWith(
        new URL("/api/v1/users/me", self.location.origin),
        expect.objectContaining({ method: "GET" })
      )
      expect(mockRegistration.showNotification).toHaveBeenCalledExactlyOnceWith(
        expect.not.stringContaining("Direct notice"),
        expect.objectContaining({
          body: expect.not.stringContaining("Account-scoped body"),
          data: { url: "/dashboard" },
        })
      )
    })

    it("suppresses targeted native notifications when recipientUserId is a single-element UUID array", async () => {
      const fetchMock = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ id: VALID_USER_ID }),
      })
      vi.stubGlobal("fetch", fetchMock)

      await dispatchPush({
        title: "Private alert",
        body: "Sensitive preview",
        data: {
          type: "news.published",
          recipientUserId: [VALID_USER_ID],
        },
      })

      expect(fetchMock).not.toHaveBeenCalled()
      expect(mockRegistration.showNotification).not.toHaveBeenCalled()
    })

    it("falls back to a generic notification when the session profile id is a single-element UUID array", async () => {
      const fetchMock = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ id: [VALID_USER_ID] }),
      })
      vi.stubGlobal("fetch", fetchMock)

      await dispatchPush({
        title: "Private alert",
        body: "Sensitive preview",
        data: {
          type: "schedule.changed",
          recipientUserId: VALID_USER_ID,
        },
      })

      expect(mockRegistration.showNotification).toHaveBeenCalledExactlyOnceWith(
        getDefaultNotificationTitle(),
        {
          body: getDefaultNotificationBody(),
          icon: DEFAULT_ICON,
          badge: DEFAULT_ICON,
          data: { url: "/" },
        }
      )
    })

    it("suppresses targeted native notifications when the session profile belongs to another user", async () => {
      const fetchMock = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ id: OTHER_VALID_USER_ID }),
      })
      vi.stubGlobal("fetch", fetchMock)

      await dispatchPush({
        title: "Private alert",
        body: "Sensitive preview",
        data: {
          type: "schedule.changed",
          recipientUserId: VALID_USER_ID,
        },
      })

      expect(mockRegistration.showNotification).not.toHaveBeenCalled()
    })
  })

  describe("in-app toast metadata filtering", () => {
    it("omits non-string severity from toast.data", async () => {
      const client: MockWindowClient = { visibilityState: "visible", postMessage: vi.fn() }
      mockClients.matchAll.mockResolvedValue([client])

      await dispatchPush({
        title: "Heads up",
        body: "Body copy",
        url: "/news",
        data: {
          type: "in-app",
          notificationId: "notif-1",
          severity: 42,
        },
      })

      expect(client.postMessage).toHaveBeenCalledOnce()
      const posted = client.postMessage.mock.calls[0]?.[0] as {
        toast: { data: Record<string, unknown> }
      }
      expect(Object.hasOwn(posted.toast.data, "severity")).toBe(false)
      expect(posted.toast.data).toStrictEqual({
        url: "/news",
        type: "in-app",
        notificationId: "notif-1",
      })
    })

    it("omits type from toast.data when notificationData does not carry a string type", async () => {
      const client: MockWindowClient = { visibilityState: "visible", postMessage: vi.fn() }
      mockClients.matchAll.mockResolvedValue([client])
      const nonEnumerableTypeData = Object.defineProperty({ notificationId: "notif-2" }, "type", {
        value: "in-app",
        enumerable: false,
      })

      await dispatchPush({
        title: "Heads up",
        body: "Body copy",
        url: "/events",
        data: nonEnumerableTypeData,
      })

      expect(client.postMessage).toHaveBeenCalledOnce()
      const posted = client.postMessage.mock.calls[0]?.[0] as {
        toast: { data: Record<string, unknown> }
      }
      expect(Object.hasOwn(posted.toast.data, "type")).toBe(false)
      expect(posted.toast.data).toStrictEqual({
        url: "/events",
        notificationId: "notif-2",
      })
    })

    it("preserves query parameters and hash fragments in in-app toast URLs", async () => {
      const client: MockWindowClient = { visibilityState: "visible", postMessage: vi.fn() }
      mockClients.matchAll.mockResolvedValue([client])

      await dispatchPush({
        title: "New reply",
        body: "Someone mentioned you",
        url: "/messenger?chat=42#rsvp",
        data: {
          type: "in-app",
          notificationId: "notif-3",
        },
      })

      expect(client.postMessage).toHaveBeenCalledOnce()
      const posted = client.postMessage.mock.calls[0]?.[0] as {
        toast: { url: string; data: Record<string, unknown> }
      }
      expect(posted.toast.url).toBe("/messenger?chat=42#rsvp")
      expect(posted.toast.data.url).toBe("/messenger?chat=42#rsvp")
    })
  })

  describe("notification click action resolution and offline reporting", () => {
    it("trims surrounding whitespace on event.action before matching actionUrls", async () => {
      await dispatchNotificationClick({
        action: "  open  ",
        data: {
          url: "/default",
          actionUrls: { open: "/events/42" },
        },
      })

      expect(mockClients.openWindow).toHaveBeenCalledExactlyOnceWith(
        `${window.location.origin}/events/42`
      )
    })

    it("does not consult actionUrls when event.action is not a string", async () => {
      const guardedActionUrls = new Proxy<Record<string, string>>(
        {},
        {
          getOwnPropertyDescriptor() {
            return { value: "/unexpected", enumerable: true, configurable: true }
          },
          get() {
            return "/unexpected"
          },
        }
      )

      await dispatchNotificationClick({
        action: undefined,
        data: {
          url: "/default",
          actionUrls: guardedActionUrls,
        },
      })

      expect(mockClients.openWindow).toHaveBeenCalledExactlyOnceWith(
        `${window.location.origin}/default`
      )
    })

    it.each(["", "   "])(
      "ignores an empty-string actionUrls entry when event.action is %j",
      async (action) => {
        await dispatchNotificationClick({
          action,
          data: {
            url: "/default",
            actionUrls: { "": "/empty-action" },
          },
        })

        expect(mockClients.openWindow).toHaveBeenCalledExactlyOnceWith(
          `${window.location.origin}/default`
        )
      }
    )

    it("ignores an own prototype actionUrls entry when event.action is prototype", async () => {
      await dispatchNotificationClick({
        action: "prototype",
        data: {
          url: "/default",
          actionUrls: { prototype: "/proto-action" },
        },
      })

      expect(mockClients.openWindow).toHaveBeenCalledExactlyOnceWith(
        `${window.location.origin}/default`
      )
    })

    it("ignores an own __proto__ actionUrls entry when event.action is __proto__", async () => {
      // JSON.parse creates a real own `__proto__` property, as a hostile payload would.
      const actionUrls: unknown = JSON.parse('{"__proto__": "/proto-action"}')
      expect(Object.hasOwn(actionUrls as object, "__proto__")).toBe(true)

      await dispatchNotificationClick({
        action: "__proto__",
        data: { url: "/default", actionUrls },
      })

      expect(mockClients.openWindow).toHaveBeenCalledExactlyOnceWith(
        `${window.location.origin}/default`
      )
    })

    it("ignores non-object actionUrls values such as strings or callable objects", async () => {
      await dispatchNotificationClick({
        action: "0",
        data: {
          url: "/default",
          actionUrls: "x",
        },
      })

      expect(mockClients.openWindow).toHaveBeenCalledExactlyOnceWith(
        `${window.location.origin}/default`
      )

      mockClients.openWindow.mockClear()
      const callableActionUrls = Object.assign(() => undefined, { open: "/fn-action" })
      await dispatchNotificationClick({
        action: "open",
        data: {
          url: "/default",
          actionUrls: callableActionUrls,
        },
      })

      expect(mockClients.openWindow).toHaveBeenCalledExactlyOnceWith(
        `${window.location.origin}/default`
      )
    })

    it("queues navigation and report without posting when navigator.onLine is false", async () => {
      onlineSpy.mockReturnValue(false)
      mockClients.matchAll.mockResolvedValue([createAnsweringWindow()])
      mockClients.openWindow.mockResolvedValue({ url: `${window.location.origin}/target` })
      const fetchMock = vi.fn().mockResolvedValue({ ok: true, redirected: false, status: 204 })
      vi.stubGlobal("fetch", fetchMock)

      await dispatchNotificationClick({
        data: {
          url: "/target",
          reportUrl: "/api/v1/report-click",
          notificationId: "offline-notif",
          reportPayload: { ref: "push" },
        },
      })

      expect(fetchMock).not.toHaveBeenCalled()
      expect(storePendingNavigation).toHaveBeenCalledExactlyOnceWith({
        url: `${window.location.origin}/target`,
        timestamp: expect.any(Number),
        sessionNonce: WINDOW_SESSION,
      })
      expect(storePendingReport).toHaveBeenCalledExactlyOnceWith({
        url: `${window.location.origin}/target`,
        reportUrl: `${window.location.origin}/api/v1/report-click`,
        timestamp: expect.any(Number),
        payload: { ref: "push", notificationId: "offline-notif" },
        sessionNonce: WINDOW_SESSION,
      })
    })
  })
})
