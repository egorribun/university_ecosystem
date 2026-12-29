type _MockedModuleType1 = typeof import("@/push/notification-helpers")
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest"
import { initPushHandlers } from "../push"
import { sanitizeReportPayload, storePendingNavigation, storePendingReport } from "../offline"
import {
  buildNotificationDetails,
  parsePushEventData,
  type NotificationData,
} from "@/push/notification-helpers"

// Mock notification helpers while keeping the localized generic defaults available.
vi.mock("@/push/notification-helpers", async (importOriginal) => {
  const actual = await importOriginal<_MockedModuleType1>()
  return {
    ...actual,
    parsePushEventData: vi.fn((data: any) => ({
      body: "Mock Body",
      url: "/mock-url",
      data: {
        type: data ? data.type : "default",
        ...(typeof data?.recipientUserId === "string"
          ? { recipientUserId: data.recipientUserId }
          : {}),
      },
    })),
    buildNotificationDetails: vi.fn((payload: any) => {
      const data = {
        url: payload.url,
        type: payload.data?.type,
        ...(typeof payload.data?.recipientUserId === "string"
          ? { recipientUserId: payload.data.recipientUserId }
          : {}),
      }
      return { title: "Mock Title", options: { body: payload.body, data }, data }
    }),
  }
})

/** The parts of the worker global the tests replace, typed for reading back. */
type WorkerFakes = {
  clients: { matchAll: Mock<() => Promise<unknown[]>> }
  registration: {
    showNotification: Mock<
      (title: string, options: NotificationOptions & { renotify?: boolean }) => Promise<void>
    >
  }
}

const workerFakes = () => self as unknown as WorkerFakes

const WINDOW_CSRF = "csrf-push"
const WINDOW_SESSION = "session-push"

/** A controlled window answering the replay-credential request, as the app's responder does. */
function answeringWindow(
  answer: unknown = { csrfToken: WINDOW_CSRF, sessionNonce: WINDOW_SESSION }
) {
  return {
    postMessage: vi.fn((_message: unknown, transfer: MessagePort[]) => {
      transfer[0]?.postMessage(answer)
    }),
  }
}

const notificationDetails = (title: string, body: string, data: NotificationData) => ({
  title,
  options: { body, data },
  data,
})

// Mock offline storage helpers
vi.mock("../offline", () => ({
  sanitizeReportPayload: vi.fn((val) => val),
  storePendingNavigation: vi.fn(),
  storePendingReport: vi.fn(),
}))

describe("Service Worker - Push Notifications", () => {
  const eventListeners: Record<string, Function> = {}

  let originalAddEventListener: any
  let originalClients: any
  let originalRegistration: any
  let onlineSpy: any

  beforeEach(() => {
    vi.mocked(parsePushEventData).mockReset()
    vi.mocked(buildNotificationDetails).mockReset()
    eventListeners.push = undefined as any
    eventListeners.notificationclick = undefined as any

    originalAddEventListener = globalThis.addEventListener
    originalClients = (globalThis as any).clients
    originalRegistration = (globalThis as any).registration

    globalThis.addEventListener = vi.fn((event: string, callback: any) => {
      eventListeners[event] = callback
    }) as any

    const mockClients = {
      matchAll: vi.fn(),
      openWindow: vi.fn(),
    }

    const mockRegistration = {
      showNotification: vi.fn(),
    }

    ;(globalThis as any).clients = mockClients
    ;(globalThis as any).registration = mockRegistration

    onlineSpy = vi.spyOn(navigator, "onLine", "get").mockReturnValue(true)

    initPushHandlers()
  })

  afterEach(() => {
    globalThis.addEventListener = originalAddEventListener
    ;(globalThis as any).clients = originalClients
    ;(globalThis as any).registration = originalRegistration
    if (onlineSpy) {
      onlineSpy.mockRestore()
    }
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it("notifies every window of subscription changes without sending subscription data", async () => {
    const clients = [{ postMessage: vi.fn() }, { postMessage: vi.fn() }]
    ;((self as any).clients.matchAll as any).mockResolvedValue(clients)
    const event = {
      oldSubscription: { endpoint: "private-old" },
      newSubscription: { endpoint: "private-new", keys: { auth: "private-key" } },
      waitUntil: vi.fn<(promise: Promise<void>) => void>(),
    }

    expect(eventListeners.pushsubscriptionchange).toEqual(expect.any(Function))
    eventListeners.pushsubscriptionchange?.(event)
    expect(event.waitUntil).toHaveBeenCalledExactlyOnceWith(expect.any(Promise))
    await event.waitUntil.mock.calls[0]?.[0]

    expect((self as any).clients.matchAll).toHaveBeenCalledExactlyOnceWith({
      type: "window",
      includeUncontrolled: true,
    })
    for (const client of clients) {
      expect(client.postMessage).toHaveBeenCalledExactlyOnceWith({
        type: "PUSH_SUBSCRIPTION_CHANGED",
      })
    }
  })

  it("still notifies other windows if a window closes during delivery", async () => {
    const gone = {
      postMessage: vi.fn(() => {
        throw new Error("closed")
      }),
    }
    const live = { postMessage: vi.fn() }
    ;((self as any).clients.matchAll as any).mockResolvedValue([gone, live])
    const event = { waitUntil: vi.fn<(promise: Promise<void>) => void>() }

    eventListeners.pushsubscriptionchange?.(event)
    await expect(event.waitUntil.mock.calls[0]?.[0]).resolves.toBeUndefined()
    expect(live.postMessage).toHaveBeenCalledExactlyOnceWith({ type: "PUSH_SUBSCRIPTION_CHANGED" })
  })

  describe("Push Event Handler", () => {
    it("registers push event listener", () => {
      expect(self.addEventListener).toHaveBeenCalledWith("push", expect.any(Function))
      expect(eventListeners.push).toBeDefined()
    })

    it("shows system notification for default push type without probing windows", async () => {
      const client = { visibilityState: "visible", postMessage: vi.fn() }
      workerFakes().clients.matchAll.mockResolvedValue([client])

      const mockEvent = {
        data: { type: "default" },
        waitUntil: vi.fn((promise) => promise),
      }

      await (eventListeners.push as any)(mockEvent)
      expect(mockEvent.waitUntil).toHaveBeenCalledExactlyOnceWith(expect.any(Promise))
      await mockEvent.waitUntil.mock.calls[0]?.[0]

      expect(workerFakes().clients.matchAll).not.toHaveBeenCalled()
      expect(client.postMessage).not.toHaveBeenCalled()
      expect((self as any).registration.showNotification).toHaveBeenCalledWith("Mock Title", {
        body: "Mock Body",
        data: { url: "/mock-url", type: "default" },
      })
    })

    it("shows a topic-only public broadcast without probing the browser account", async () => {
      const helpers = await vi.importActual<typeof import("@/push/notification-helpers")>(
        "@/push/notification-helpers"
      )
      vi.mocked(parsePushEventData).mockImplementationOnce(helpers.parsePushEventData)
      vi.mocked(buildNotificationDetails).mockImplementationOnce(helpers.buildNotificationDetails)
      const fetchMock = vi.fn()
      vi.stubGlobal("fetch", fetchMock)
      const client = { visibilityState: "visible", postMessage: vi.fn() }
      workerFakes().clients.matchAll.mockResolvedValue([client])
      const payload = {
        title: "Campus update",
        body: "A public update was published.",
        data: { topic: "news.published" },
      }
      const event = {
        data: {
          json: () => payload,
          text: () => "",
        },
        waitUntil: vi.fn<(promise: Promise<void>) => void>(),
      }

      eventListeners.push?.(event)
      await event.waitUntil.mock.calls[0]?.[0]

      const details = helpers.buildNotificationDetails(payload)
      expect(fetchMock).not.toHaveBeenCalled()
      expect(client.postMessage).not.toHaveBeenCalled()
      expect((self as any).registration.showNotification).toHaveBeenCalledExactlyOnceWith(
        details.title,
        details.options
      )
    })

    it.each([
      {
        label: "notification ID only",
        payloadData: {},
        notificationData: { notificationId: "private-notification-id" },
      },
      {
        label: "non-default type only",
        payloadData: { type: "schedule.changed" },
        notificationData: { type: "schedule.changed" },
      },
    ])(
      "suppresses recipientless private content marked by $label",
      async ({ payloadData, notificationData }) => {
        ;((self as any).clients.matchAll as any).mockResolvedValue([])
        vi.mocked(parsePushEventData).mockReturnValueOnce({ data: payloadData } as any)
        vi.mocked(buildNotificationDetails).mockReturnValueOnce(
          notificationDetails("Private title", "Private body", {
            url: "/private-message/123",
            ...notificationData,
          })
        )
        const fetchMock = vi.fn()
        vi.stubGlobal("fetch", fetchMock)
        const event = {
          data: { type: "default" },
          waitUntil: vi.fn<(promise: Promise<void>) => void>(),
        }

        eventListeners.push?.(event)
        await event.waitUntil.mock.calls[0]?.[0]

        expect(fetchMock).not.toHaveBeenCalled()
        expect((self as any).registration.showNotification).not.toHaveBeenCalled()
      }
    )

    it("suppresses recipientless private content marked by an announcement key", async () => {
      const helpers = await vi.importActual<typeof import("@/push/notification-helpers")>(
        "@/push/notification-helpers"
      )
      vi.mocked(parsePushEventData).mockImplementationOnce(helpers.parsePushEventData)
      vi.mocked(buildNotificationDetails).mockImplementationOnce(helpers.buildNotificationDetails)
      workerFakes().clients.matchAll.mockResolvedValue([])
      const fetchMock = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ id: "00000000-0000-4000-8000-000000000002" }),
      })
      vi.stubGlobal("fetch", fetchMock)
      const payload = {
        title: "Custom announcement title",
        body: "Custom announcement body",
        url: "/private-announcement",
        data: { announcementKey: "abc123" },
      }
      const event = {
        data: {
          json: () => payload,
          text: () => "",
        },
        waitUntil: vi.fn<(promise: Promise<void>) => void>(),
      }

      eventListeners.push?.(event)
      await event.waitUntil.mock.calls[0]?.[0]

      expect(fetchMock).not.toHaveBeenCalled()
      expect(workerFakes().registration.showNotification).not.toHaveBeenCalled()
    })
    it("confirms the recipient before showing a targeted native preview", async () => {
      const recipientUserId = "00000000-0000-4000-8000-000000000001"
      ;((self as any).clients.matchAll as any).mockResolvedValue([])
      vi.mocked(parsePushEventData).mockReturnValueOnce({
        data: { type: "news.published" },
      } as any)
      vi.mocked(buildNotificationDetails).mockReturnValueOnce(
        notificationDetails("Private title", "Private body", {
          url: "/private-message/123",
          type: "news.published",
          recipientUserId,
          notificationId: "018f10c0-0000-7000-8000-000000000002",
        })
      )
      const fetchMock = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ id: recipientUserId }),
      })
      vi.stubGlobal("fetch", fetchMock)
      const event = {
        data: { type: "news.published" },
        waitUntil: vi.fn<(promise: Promise<void>) => void>(),
      }

      eventListeners.push?.(event)
      await event.waitUntil.mock.calls[0]?.[0]

      expect(fetchMock).toHaveBeenCalledExactlyOnceWith(
        new URL("/api/v1/users/me", self.location.origin),
        expect.objectContaining({
          method: "GET",
          credentials: "include",
          cache: "no-store",
          headers: { Accept: "application/json", "Cache-Control": "no-store" },
          signal: expect.any(AbortSignal),
        })
      )
      expect((self as any).registration.showNotification).toHaveBeenCalledExactlyOnceWith(
        "Private title",
        expect.objectContaining({
          body: "Private body",
          data: expect.objectContaining({
            url: "/private-message/123",
            recipientUserId,
          }),
        })
      )
    })

    it("posts refresh to visible and hidden clients for a confirmed targeted push", async () => {
      const notificationId = "018f10c0-0000-7000-8000-000000000099"
      const recipientUserId = "00000000-0000-4000-8000-000000000001"
      const visibleClient = { visibilityState: "visible", postMessage: vi.fn() }
      const hiddenClient = { visibilityState: "hidden", postMessage: vi.fn() }
      const expectedData: NotificationData = {
        url: "/mock-url",
        type: "news.published",
        notificationId,
        recipientUserId,
      }
      workerFakes().clients.matchAll.mockResolvedValue([visibleClient, hiddenClient])
      vi.mocked(parsePushEventData).mockReturnValueOnce({
        body: "Mock Body",
        url: "/mock-url",
        data: {
          type: "news.published",
          notificationId,
          recipientUserId,
        },
      })
      vi.mocked(buildNotificationDetails).mockReturnValueOnce(
        notificationDetails("Mock Title", "Mock Body", expectedData)
      )
      const fetchMock = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ id: recipientUserId }),
      })
      vi.stubGlobal("fetch", fetchMock)
      const event = {
        data: {
          type: "news.published",
          notificationId,
          recipientUserId,
        },
        waitUntil: vi.fn<(promise: Promise<void>) => void>(),
      }

      eventListeners.push?.(event)
      expect(event.waitUntil).toHaveBeenCalledExactlyOnceWith(expect.any(Promise))
      await event.waitUntil.mock.calls[0]?.[0]

      expect(fetchMock).toHaveBeenCalledExactlyOnceWith(
        new URL("/api/v1/users/me", self.location.origin),
        expect.objectContaining({
          method: "GET",
          credentials: "include",
          cache: "no-store",
        })
      )
      expect(workerFakes().registration.showNotification).toHaveBeenCalledExactlyOnceWith(
        "Mock Title",
        {
          body: "Mock Body",
          data: expectedData,
        }
      )
      expect(workerFakes().clients.matchAll).toHaveBeenCalledExactlyOnceWith({
        type: "window",
        includeUncontrolled: true,
      })
      const refreshMessage = {
        type: "PUSH_NOTIFICATION",
        notificationId,
        recipientUserId,
      }
      expect(visibleClient.postMessage).toHaveBeenCalledExactlyOnceWith(refreshMessage)
      expect(hiddenClient.postMessage).toHaveBeenCalledExactlyOnceWith(refreshMessage)
    })

    it("trims whitespace around notificationId before refreshing open windows", async () => {
      const notificationId = "018f10c0-0000-7000-8000-000000000100"
      const recipientUserId = "00000000-0000-4000-8000-000000000001"
      const client = { visibilityState: "visible", postMessage: vi.fn() }
      const expectedData: NotificationData = {
        url: "/mock-url",
        type: "news.published",
        notificationId: `  ${notificationId}  `,
        recipientUserId,
      }
      workerFakes().clients.matchAll.mockResolvedValue([client])
      vi.mocked(parsePushEventData).mockReturnValueOnce({
        body: "Mock Body",
        url: "/mock-url",
        data: { type: "news.published", notificationId: `  ${notificationId}  `, recipientUserId },
      })
      vi.mocked(buildNotificationDetails).mockReturnValueOnce(
        notificationDetails("Mock Title", "Mock Body", expectedData)
      )
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue({
          ok: true,
          status: 200,
          json: async () => ({ id: recipientUserId }),
        })
      )
      const event = {
        data: {},
        waitUntil: vi.fn<(promise: Promise<void>) => void>(),
      }

      eventListeners.push?.(event)
      await event.waitUntil.mock.calls[0]?.[0]

      expect(workerFakes().registration.showNotification).toHaveBeenCalledOnce()
      expect(client.postMessage).toHaveBeenCalledExactlyOnceWith({
        type: "PUSH_NOTIFICATION",
        notificationId,
        recipientUserId,
      })
    })

    it.each([
      { label: "missing", notificationId: undefined },
      { label: "non-string", notificationId: 42 },
      { label: "empty", notificationId: "" },
      { label: "whitespace-only", notificationId: "   " },
    ])(
      "shows the notification without posting a refresh message when notificationId is $label",
      async ({ notificationId }) => {
        const recipientUserId = "00000000-0000-4000-8000-000000000001"
        const client = { visibilityState: "visible", postMessage: vi.fn() }
        workerFakes().clients.matchAll.mockResolvedValue([client])
        vi.mocked(parsePushEventData).mockReturnValueOnce({
          body: "Mock Body",
          url: "/mock-url",
          data: { type: "news.published", recipientUserId },
        })
        vi.mocked(buildNotificationDetails).mockReturnValueOnce(
          notificationDetails("Mock Title", "Mock Body", {
            url: "/mock-url",
            type: "news.published",
            recipientUserId,
            ...(notificationId === undefined ? {} : { notificationId }),
          } as NotificationData)
        )
        vi.stubGlobal(
          "fetch",
          vi.fn().mockResolvedValue({
            ok: true,
            status: 200,
            json: async () => ({ id: recipientUserId }),
          })
        )
        const event = {
          data: {},
          waitUntil: vi.fn<(promise: Promise<void>) => void>(),
        }

        eventListeners.push?.(event)
        await event.waitUntil.mock.calls[0]?.[0]

        expect(workerFakes().registration.showNotification).toHaveBeenCalledOnce()
        expect(workerFakes().clients.matchAll).not.toHaveBeenCalled()
        expect(client.postMessage).not.toHaveBeenCalled()
      }
    )

    it("continues refreshing sibling windows when one window throws during postMessage", async () => {
      const notificationId = "018f10c0-0000-7000-8000-000000000101"
      const recipientUserId = "00000000-0000-4000-8000-000000000001"
      const throwingClient = {
        visibilityState: "visible",
        postMessage: vi.fn(() => {
          throw new Error("window closed")
        }),
      }
      const siblingClient = { visibilityState: "hidden", postMessage: vi.fn() }
      workerFakes().clients.matchAll.mockResolvedValue([throwingClient, siblingClient])
      vi.mocked(parsePushEventData).mockReturnValueOnce({
        body: "Mock Body",
        url: "/mock-url",
        data: { type: "news.published", notificationId, recipientUserId },
      })
      vi.mocked(buildNotificationDetails).mockReturnValueOnce(
        notificationDetails("Mock Title", "Mock Body", {
          url: "/mock-url",
          type: "news.published",
          notificationId,
          recipientUserId,
        })
      )
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue({
          ok: true,
          status: 200,
          json: async () => ({ id: recipientUserId }),
        })
      )
      const event = {
        data: {},
        waitUntil: vi.fn<(promise: Promise<void>) => void>(),
      }

      eventListeners.push?.(event)
      await expect(event.waitUntil.mock.calls[0]?.[0]).resolves.toBeUndefined()

      expect(throwingClient.postMessage).toHaveBeenCalledOnce()
      expect(siblingClient.postMessage).toHaveBeenCalledExactlyOnceWith({
        type: "PUSH_NOTIFICATION",
        notificationId,
        recipientUserId,
      })
    })

    it.each([
      {
        scenario: "a different confirmed account",
        response: {
          ok: true,
          status: 200,
          json: async () => ({ id: "00000000-0000-4000-8000-000000000002" }),
        },
      },
    ])("suppresses native private content for $scenario", async ({ response }) => {
      const client = { visibilityState: "visible", postMessage: vi.fn() }
      workerFakes().clients.matchAll.mockResolvedValue([client])
      vi.mocked(parsePushEventData).mockReturnValueOnce({
        data: { type: "news.published" },
      } as any)
      vi.mocked(buildNotificationDetails).mockReturnValueOnce(
        notificationDetails("Private title", "Private body", {
          type: "news.published",
          recipientUserId: "00000000-0000-4000-8000-000000000001",
          notificationId: "private-notification-id",
          url: "/private-message/123",
        })
      )
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response))
      const event = {
        data: { type: "news.published" },
        waitUntil: vi.fn<(promise: Promise<void>) => void>(),
      }

      eventListeners.push?.(event)
      await event.waitUntil.mock.calls[0]?.[0]

      expect((self as any).registration.showNotification).not.toHaveBeenCalled()
      expect(client.postMessage).not.toHaveBeenCalled()
    })

    it.each([
      { status: 401, target: "/messenger/private-chat", opens: "/dashboard" },
      { status: 403, target: "/profile?user=someone", opens: "/dashboard" },
      { status: 401, target: "/newsletter", opens: "/dashboard" },
      { status: 401, target: "https://elsewhere.test/news", opens: "/dashboard" },
      { status: 401, target: "/schedule", opens: "/schedule" },
      { status: 401, target: "/news/42?from=push#top", opens: "/news/42" },
    ])(
      "shows only the neutral notice once the sign-in ended ($status, $target)",
      async ({ status, target, opens }) => {
        const client = { visibilityState: "visible", postMessage: vi.fn() }
        workerFakes().clients.matchAll.mockResolvedValue([client])
        vi.mocked(parsePushEventData).mockReturnValueOnce({
          data: { type: "chat.message.created" },
        })
        vi.mocked(buildNotificationDetails).mockReturnValueOnce(
          notificationDetails("Private title", "Private body", {
            type: "chat.message.created",
            recipientUserId: "00000000-0000-4000-8000-000000000001",
            notificationId: "private-notification-id",
            url: target,
          })
        )
        vi.stubGlobal(
          "fetch",
          vi.fn().mockResolvedValue({ ok: false, status, json: async () => ({}) })
        )
        const event = {
          data: {},
          waitUntil: vi.fn<(promise: Promise<void>) => void>(),
        }

        const helpers = await vi.importActual<typeof import("@/push/notification-helpers")>(
          "@/push/notification-helpers"
        )

        eventListeners.push?.(event)
        await event.waitUntil.mock.calls[0]?.[0]

        expect(client.postMessage).not.toHaveBeenCalled()
        const shown = workerFakes().registration.showNotification
        expect(shown).toHaveBeenCalledExactlyOnceWith(helpers.getDefaultNotificationTitle(), {
          body: helpers.getDefaultNotificationBody(),
          icon: expect.any(String),
          badge: expect.any(String),
          tag: "ue-neutral-notice",
          renotify: false,
          data: { url: opens },
        })
      }
    )

    it("replaces the last neutral notice without alerting again", async () => {
      workerFakes().clients.matchAll.mockResolvedValue([])
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue({ ok: false, status: 401, json: async () => ({}) })
      )
      for (const notificationId of ["first", "second"]) {
        vi.mocked(parsePushEventData).mockReturnValueOnce({
          data: { type: "news.published" },
        })
        vi.mocked(buildNotificationDetails).mockReturnValueOnce(
          notificationDetails("Private title", "Private body", {
            type: "news.published",
            recipientUserId: "00000000-0000-4000-8000-000000000001",
            notificationId,
            url: "/news",
          })
        )
        const event = { data: {}, waitUntil: vi.fn<(promise: Promise<void>) => void>() }
        eventListeners.push?.(event)
        await event.waitUntil.mock.calls[0]?.[0]
      }

      const shown = workerFakes().registration.showNotification.mock.calls
      expect(shown.map(([, options]) => [options.tag, options.renotify])).toEqual([
        ["ue-neutral-notice", false],
        ["ue-neutral-notice", false],
      ])
    })

    it("suppresses a native private notification with no valid recipient", async () => {
      ;((self as any).clients.matchAll as any).mockResolvedValue([])
      vi.mocked(parsePushEventData).mockReturnValueOnce({
        data: { type: "news.published" },
      } as any)
      vi.mocked(buildNotificationDetails).mockReturnValueOnce(
        notificationDetails("Private title", "Private body", {
          type: "news.published",
          notificationId: "private-notification-id",
          url: "/private-message/123",
        })
      )
      const fetchMock = vi.fn()
      vi.stubGlobal("fetch", fetchMock)
      const event = {
        data: { type: "news.published" },
        waitUntil: vi.fn<(promise: Promise<void>) => void>(),
      }

      eventListeners.push?.(event)
      await event.waitUntil.mock.calls[0]?.[0]

      expect(fetchMock).not.toHaveBeenCalled()
      expect((self as any).registration.showNotification).not.toHaveBeenCalled()
    })

    it.each([
      {
        scenario: "the session endpoint is unavailable",
        setupFetch: () => vi.fn().mockRejectedValue(new Error("offline")),
      },
      {
        scenario: "the session endpoint returns a server error",
        setupFetch: () => vi.fn().mockResolvedValue({ ok: false, status: 503 }),
      },
      {
        scenario: "the session response is malformed",
        setupFetch: () =>
          vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ id: "bad" }) }),
      },
      {
        scenario: "the session response contains malformed JSON",
        setupFetch: () =>
          vi.fn().mockResolvedValue({
            ok: true,
            status: 200,
            json: async () => {
              throw new SyntaxError("invalid JSON")
            },
          }),
      },
    ])("uses a generic privacy-safe native notification when $scenario", async ({ setupFetch }) => {
      const recipientUserId = "00000000-0000-4000-8000-000000000001"
      const client = { visibilityState: "visible", postMessage: vi.fn() }
      workerFakes().clients.matchAll.mockResolvedValue([client])
      vi.mocked(parsePushEventData).mockReturnValueOnce({
        data: { type: "schedule.changed" },
      } as any)
      vi.mocked(buildNotificationDetails).mockReturnValueOnce(
        notificationDetails("Private title", "Private body", {
          type: "schedule.changed",
          recipientUserId,
          notificationId: "private-notification-id",
          url: "/private-message/123",
        })
      )
      vi.stubGlobal("fetch", setupFetch())
      const event = {
        data: { type: "schedule.changed" },
        waitUntil: vi.fn<(promise: Promise<void>) => void>(),
      }
      const helpers = await vi.importActual<typeof import("@/push/notification-helpers")>(
        "@/push/notification-helpers"
      )

      eventListeners.push?.(event)
      await event.waitUntil.mock.calls[0]?.[0]

      expect(client.postMessage).not.toHaveBeenCalled()
      expect((self as any).registration.showNotification).toHaveBeenCalledExactlyOnceWith(
        helpers.getDefaultNotificationTitle(),
        {
          body: helpers.getDefaultNotificationBody(),
          icon: helpers.DEFAULT_ICON,
          badge: helpers.DEFAULT_ICON,
          tag: "ue-neutral-notice",
          renotify: false,
          data: { url: "/" },
        }
      )
      expect(
        JSON.stringify((self as any).registration.showNotification.mock.calls[0])
      ).not.toContain("Private")
      expect(
        JSON.stringify((self as any).registration.showNotification.mock.calls[0])
      ).not.toContain(recipientUserId)
    })

    it("uses a generic privacy-safe notification when the session request times out", async () => {
      vi.useFakeTimers()
      try {
        const recipientUserId = "00000000-0000-4000-8000-000000000001"
        ;((self as any).clients.matchAll as any).mockResolvedValue([])
        vi.mocked(parsePushEventData).mockReturnValueOnce({
          data: { type: "schedule.changed" },
        } as any)
        vi.mocked(buildNotificationDetails).mockReturnValueOnce(
          notificationDetails("Private title", "Private body", {
            type: "schedule.changed",
            recipientUserId,
            notificationId: "private-notification-id",
            url: "/private-message/123",
          })
        )
        let requestSignal: AbortSignal | null | undefined
        const fetchMock = vi.fn<typeof fetch>(
          (_input, init) =>
            new Promise<Response>((_, reject) => {
              requestSignal = init?.signal
              requestSignal?.addEventListener(
                "abort",
                () => reject(new Error("session request aborted")),
                { once: true }
              )
            })
        )
        vi.stubGlobal("fetch", fetchMock)
        const event = {
          data: { type: "schedule.changed" },
          waitUntil: vi.fn<(promise: Promise<void>) => void>(),
        }

        ;(eventListeners.push as any)(event)
        const handling = event.waitUntil.mock.calls[0]?.[0]
        expect(handling).toBeDefined()
        await Promise.resolve()
        expect(fetchMock).toHaveBeenCalledExactlyOnceWith(
          new URL("/api/v1/users/me", self.location.origin),
          expect.objectContaining({ signal: expect.any(AbortSignal) })
        )

        await vi.advanceTimersByTimeAsync(2_000)
        await handling

        expect(requestSignal?.aborted).toBe(true)
        const helpers = await vi.importActual<typeof import("@/push/notification-helpers")>(
          "@/push/notification-helpers"
        )
        expect((self as any).registration.showNotification).toHaveBeenCalledExactlyOnceWith(
          helpers.getDefaultNotificationTitle(),
          {
            body: helpers.getDefaultNotificationBody(),
            icon: helpers.DEFAULT_ICON,
            badge: helpers.DEFAULT_ICON,
            tag: "ue-neutral-notice",
            renotify: false,
            data: { url: "/" },
          }
        )
      } finally {
        vi.useRealTimers()
      }
    })
    it("uses a generic native notification without probing when the worker is offline", async () => {
      const recipientUserId = "00000000-0000-4000-8000-000000000001"
      ;((self as any).clients.matchAll as any).mockResolvedValue([])
      vi.mocked(parsePushEventData).mockReturnValueOnce({
        data: { type: "schedule.changed" },
      } as any)
      vi.mocked(buildNotificationDetails).mockReturnValueOnce(
        notificationDetails("Private title", "Private body", {
          type: "schedule.changed",
          recipientUserId,
          notificationId: "private-notification-id",
          url: "/private-message/123",
        })
      )
      const fetchMock = vi.fn()
      vi.stubGlobal("fetch", fetchMock)
      onlineSpy.mockReturnValue(false)
      const event = {
        data: { type: "schedule.changed" },
        waitUntil: vi.fn<(promise: Promise<void>) => void>(),
      }
      const helpers = await vi.importActual<typeof import("@/push/notification-helpers")>(
        "@/push/notification-helpers"
      )

      eventListeners.push?.(event)
      await event.waitUntil.mock.calls[0]?.[0]

      expect(fetchMock).not.toHaveBeenCalled()
      expect((self as any).registration.showNotification).toHaveBeenCalledExactlyOnceWith(
        helpers.getDefaultNotificationTitle(),
        {
          body: helpers.getDefaultNotificationBody(),
          icon: helpers.DEFAULT_ICON,
          badge: helpers.DEFAULT_ICON,
          tag: "ue-neutral-notice",
          renotify: false,
          data: { url: "/" },
        }
      )
    })

    it("shows a fallback system notification for empty push data with a visible window", async () => {
      const helpers = await vi.importActual<typeof import("@/push/notification-helpers")>(
        "@/push/notification-helpers"
      )
      vi.mocked(parsePushEventData).mockImplementationOnce(helpers.parsePushEventData)
      vi.mocked(buildNotificationDetails).mockImplementationOnce(helpers.buildNotificationDetails)
      const client = { visibilityState: "visible", postMessage: vi.fn() }
      ;((self as any).clients.matchAll as any).mockResolvedValue([client])
      const event = {
        data: null,
        waitUntil: vi.fn<(promise: Promise<void>) => void>(),
      }

      eventListeners.push?.(event)
      expect(event.waitUntil).toHaveBeenCalledExactlyOnceWith(expect.any(Promise))
      await event.waitUntil.mock.calls[0]?.[0]

      const { title, options } = helpers.buildNotificationDetails({})
      expect((self as any).registration.showNotification).toHaveBeenCalledExactlyOnceWith(
        title,
        options
      )
      expect(client.postMessage).not.toHaveBeenCalled()
    })
  })

  describe("Notification Click Event Handler", () => {
    it("registers notificationclick event listener", () => {
      expect(self.addEventListener).toHaveBeenCalledWith("notificationclick", expect.any(Function))
      expect(eventListeners.notificationclick).toBeDefined()
    })

    it("opens the root without queuing or reporting when a notification has no data", async () => {
      ;((self as any).clients.matchAll as any).mockResolvedValue([])
      ;((self as any).clients.openWindow as any).mockResolvedValue({})
      const fetchMock = vi.fn()
      vi.stubGlobal("fetch", fetchMock)
      const event = {
        notification: { close: vi.fn(), data: null },
        waitUntil: vi.fn<(promise: Promise<void>) => void>(),
      }

      eventListeners.notificationclick?.(event)
      expect(event.waitUntil).toHaveBeenCalledExactlyOnceWith(expect.any(Promise))
      await event.waitUntil.mock.calls[0]?.[0]

      expect(event.notification.close).toHaveBeenCalledOnce()
      expect((self as any).clients.matchAll).toHaveBeenCalledExactlyOnceWith({
        type: "window",
        includeUncontrolled: true,
      })
      expect((self as any).clients.openWindow).toHaveBeenCalledExactlyOnceWith(
        `${location.origin}/`
      )
      expect(fetchMock).not.toHaveBeenCalled()
      expect(storePendingNavigation).not.toHaveBeenCalled()
      expect(storePendingReport).not.toHaveBeenCalled()
    })

    it("closes the notification and focuses existing window if found", async () => {
      const origin = window.location.origin
      const mockClient = {
        url: `${origin}/mock-url`,
        focus: vi.fn(),
      }
      ;((self as any).clients.matchAll as any).mockResolvedValue([mockClient])

      const mockEvent = {
        notification: {
          close: vi.fn(),
          data: { url: "/mock-url" },
        },
        waitUntil: vi.fn((promise) => promise),
      }

      await (eventListeners.notificationclick as any)(mockEvent)
      await (mockEvent.waitUntil.mock.results[0] as any).value

      expect(mockEvent.notification.close).toHaveBeenCalled()
      expect(mockClient.focus).toHaveBeenCalled()
      expect((self as any).clients.openWindow).not.toHaveBeenCalled()
    })

    it("opens a new window and reports clicks when online", async () => {
      ;((self as any).clients.matchAll as any).mockResolvedValue([answeringWindow()])
      const origin = window.location.origin
      const mockClient = { url: `${origin}/mock-url` }
      ;((self as any).clients.openWindow as any).mockResolvedValue(mockClient)

      const fetchMock = vi.fn().mockResolvedValue({ ok: true })
      vi.stubGlobal("fetch", fetchMock)

      const mockEvent = {
        notification: {
          close: vi.fn(),
          data: {
            url: "/mock-url",
            reportUrl: "/api/report-click",
            notificationId: "123",
            reportPayload: { ref: "email" },
          },
        },
        waitUntil: vi.fn((promise) => promise),
      }

      await (eventListeners.notificationclick as any)(mockEvent)
      await (mockEvent.waitUntil.mock.results[0] as any).value

      expect((self as any).clients.openWindow).toHaveBeenCalledWith(`${origin}/mock-url`)
      expect(fetchMock).toHaveBeenCalledWith(`${origin}/api/report-click`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-CSRF-Token": WINDOW_CSRF },
        body: JSON.stringify({ ref: "email", notificationId: "123" }),
        keepalive: true,
      })
      expect(storePendingNavigation).not.toHaveBeenCalled()
      expect(storePendingReport).not.toHaveBeenCalled()
    })

    it("opens a window after ignoring non-matching clients", async () => {
      const nonMatchingClient = {
        url: `${window.location.origin}/different`,
        focus: vi.fn(),
      }
      ;((self as any).clients.matchAll as any).mockResolvedValue([nonMatchingClient])
      ;((self as any).clients.openWindow as any).mockResolvedValue({
        url: `${window.location.origin}/mock-url`,
      })

      const mockEvent = {
        notification: { close: vi.fn(), data: { url: "/mock-url" } },
        waitUntil: vi.fn((promise) => promise),
      }

      await (eventListeners.notificationclick as any)(mockEvent)
      await (mockEvent.waitUntil.mock.results[0] as any).value

      expect(nonMatchingClient.focus).not.toHaveBeenCalled()
      expect((self as any).clients.openWindow).toHaveBeenCalledWith(
        `${window.location.origin}/mock-url`
      )
    })

    it.each([
      { navigationSucceeds: false, expectQueuedNavigation: true },
      { navigationSucceeds: true, expectQueuedNavigation: false },
    ])(
      "queues a failed online report when navigation success is $navigationSucceeds",
      async ({ navigationSucceeds, expectQueuedNavigation }) => {
        vi.mocked(storePendingNavigation).mockClear()
        vi.mocked(storePendingReport).mockClear()
        ;((self as any).clients.matchAll as any).mockResolvedValue([answeringWindow()])
        ;((self as any).clients.openWindow as any).mockResolvedValue(
          navigationSucceeds ? { url: `${window.location.origin}/mock-url` } : null
        )
        vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline during report")))

        const mockEvent = {
          notification: {
            close: vi.fn(),
            data: {
              url: "/mock-url",
              reportUrl: "/api/report-click",
              notificationId: "without-payload",
            },
          },
          waitUntil: vi.fn((promise) => promise),
        }

        await (eventListeners.notificationclick as any)(mockEvent)
        await (mockEvent.waitUntil.mock.results[0] as any).value

        expect(sanitizeReportPayload).toHaveBeenCalledWith({})
        expect(storePendingReport).toHaveBeenCalledWith({
          url: `${window.location.origin}/mock-url`,
          reportUrl: `${window.location.origin}/api/report-click`,
          timestamp: expect.any(Number),
          payload: { notificationId: "without-payload" },
          sessionNonce: WINDOW_SESSION,
        })
        if (expectQueuedNavigation) {
          expect(storePendingNavigation).toHaveBeenCalled()
        } else {
          expect(storePendingNavigation).not.toHaveBeenCalled()
        }
      }
    )

    it("enqueues report offline if fetch fails or navigator is offline", async () => {
      ;((self as any).clients.matchAll as any).mockResolvedValue([answeringWindow()])
      ;((self as any).clients.openWindow as any).mockResolvedValue(null) // navigation failed

      vi.stubGlobal("self", {
        ...globalThis,
        location: globalThis.location,
        navigator: { onLine: false }, // offline
      })

      const mockEvent = {
        notification: {
          close: vi.fn(),
          data: {
            url: "/mock-url",
            reportUrl: "/api/report-click",
            notificationId: "123",
            reportPayload: { ref: "email" },
          },
        },
        waitUntil: vi.fn((promise) => promise),
      }

      await (eventListeners.notificationclick as any)(mockEvent)
      await (mockEvent.waitUntil.mock.results[0] as any).value

      const origin = window.location.origin
      expect(storePendingNavigation).toHaveBeenCalledWith({
        url: `${origin}/mock-url`,
        timestamp: expect.any(Number),
        sessionNonce: WINDOW_SESSION,
      })
      expect(storePendingReport).toHaveBeenCalledWith({
        url: `${origin}/mock-url`,
        reportUrl: `${origin}/api/report-click`,
        timestamp: expect.any(Number),
        payload: { ref: "email", notificationId: "123" },
        sessionNonce: WINDOW_SESSION,
      })
    })

    it("stores a report bound to the answering session when the server rejects the protected POST", async () => {
      vi.mocked(storePendingNavigation).mockClear()
      vi.mocked(storePendingReport).mockClear()
      ;((self as any).clients.matchAll as any).mockResolvedValue([answeringWindow()])
      ;((self as any).clients.openWindow as any).mockResolvedValue({
        url: `${window.location.origin}/mock-url`,
      })
      const fetchMock = vi.fn().mockResolvedValue({ ok: false, status: 403 })
      vi.stubGlobal("fetch", fetchMock)

      const mockEvent = {
        notification: {
          close: vi.fn(),
          data: {
            url: "/mock-url",
            reportUrl: "/api/report-click",
            notificationId: "rejected",
            reportPayload: { ref: "push" },
          },
        },
        waitUntil: vi.fn((promise) => promise),
      }
      await (eventListeners.notificationclick as any)(mockEvent)
      await (mockEvent.waitUntil.mock.results[0] as any).value

      expect(fetchMock).toHaveBeenCalledOnce()
      expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({
        headers: { "Content-Type": "application/json", "X-CSRF-Token": WINDOW_CSRF },
      })
      expect(storePendingReport).toHaveBeenCalledWith({
        url: `${window.location.origin}/mock-url`,
        reportUrl: `${window.location.origin}/api/report-click`,
        timestamp: expect.any(Number),
        payload: { ref: "push", notificationId: "rejected" },
        sessionNonce: WINDOW_SESSION,
      })
      expect(storePendingNavigation).not.toHaveBeenCalled()
    })

    it.each([
      { label: "no window controls the page", clients: [] },
      { label: "the controlling window refuses credentials", clients: [answeringWindow(null)] },
    ])(
      "does not post a report when $label and queues it without a session binding",
      async ({ clients }) => {
        vi.mocked(storePendingNavigation).mockClear()
        vi.mocked(storePendingReport).mockClear()
        ;((self as any).clients.matchAll as any).mockResolvedValue(clients)
        ;((self as any).clients.openWindow as any).mockResolvedValue({
          url: `${window.location.origin}/mock-url`,
        })
        const fetchMock = vi.fn()
        vi.stubGlobal("fetch", fetchMock)

        const mockEvent = {
          notification: {
            close: vi.fn(),
            data: {
              url: "/mock-url",
              reportUrl: "/api/report-click",
              notificationId: "uncredentialed",
              reportPayload: { ref: "push" },
            },
          },
          waitUntil: vi.fn((promise) => promise),
        }
        await (eventListeners.notificationclick as any)(mockEvent)
        await (mockEvent.waitUntil.mock.results[0] as any).value

        expect(fetchMock).not.toHaveBeenCalled()
        expect(storePendingReport).toHaveBeenCalledWith({
          url: `${window.location.origin}/mock-url`,
          reportUrl: `${window.location.origin}/api/report-click`,
          timestamp: expect.any(Number),
          payload: { ref: "push", notificationId: "uncredentialed" },
          sessionNonce: null,
        })
        expect(storePendingNavigation).not.toHaveBeenCalled()
      }
    )

    it("queues navigation when a click has no report URL and opening fails", async () => {
      vi.mocked(storePendingNavigation).mockClear()
      ;((self as any).clients.matchAll as any).mockResolvedValue([])
      ;((self as any).clients.openWindow as any).mockResolvedValue(null)

      const mockEvent = {
        notification: {
          close: vi.fn(),
          data: { url: "/without-report" },
        },
        waitUntil: vi.fn((promise) => promise),
      }

      await (eventListeners.notificationclick as any)(mockEvent)
      await (mockEvent.waitUntil.mock.results[0] as any).value

      expect(storePendingNavigation).toHaveBeenCalledWith({
        url: `${window.location.origin}/without-report`,
        timestamp: expect.any(Number),
        sessionNonce: null,
      })
    })

    it("queues the root navigation when a click has no URL", async () => {
      vi.mocked(storePendingNavigation).mockClear()
      ;((self as any).clients.matchAll as any).mockResolvedValue([])
      ;((self as any).clients.openWindow as any).mockResolvedValue(null)

      const mockEvent = {
        notification: { close: vi.fn(), data: {} },
        waitUntil: vi.fn((promise) => promise),
      }
      await (eventListeners.notificationclick as any)(mockEvent)
      await (mockEvent.waitUntil.mock.results[0] as any).value

      expect(storePendingNavigation).toHaveBeenCalledWith({
        url: `${window.location.origin}/`,
        timestamp: expect.any(Number),
        sessionNonce: null,
      })
    })

    it("does not report to a cross-origin endpoint", async () => {
      const fetchMock = vi.fn()
      vi.stubGlobal("fetch", fetchMock)
      ;((self as any).clients.matchAll as any).mockResolvedValue([])
      ;((self as any).clients.openWindow as any).mockResolvedValue({
        url: `${window.location.origin}/safe`,
      })
      const mockEvent = {
        notification: {
          close: vi.fn(),
          data: {
            url: "/safe",
            reportUrl: "https://evil.example/collect",
            notificationId: "safe-id",
          },
        },
        waitUntil: vi.fn((promise) => promise),
      }

      await (eventListeners.notificationclick as any)(mockEvent)
      await (mockEvent.waitUntil.mock.results[0] as any).value

      expect(fetchMock).not.toHaveBeenCalled()
      expect(storePendingReport).not.toHaveBeenCalled()
      expect(storePendingNavigation).not.toHaveBeenCalled()
    })

    it("queues navigation when an unsafe report URL and window opening both fail", async () => {
      vi.mocked(storePendingNavigation).mockClear()
      ;((self as any).clients.matchAll as any).mockResolvedValue([])
      ;((self as any).clients.openWindow as any).mockResolvedValue(null)
      const mockEvent = {
        notification: {
          close: vi.fn(),
          data: {
            url: "/safe",
            reportUrl: "https://evil.example/collect",
          },
        },
        waitUntil: vi.fn((promise) => promise),
      }

      await (eventListeners.notificationclick as any)(mockEvent)
      await (mockEvent.waitUntil.mock.results[0] as any).value

      expect(storePendingNavigation).toHaveBeenCalledWith({
        url: `${window.location.origin}/safe`,
        timestamp: expect.any(Number),
        sessionNonce: null,
      })
      expect(storePendingReport).not.toHaveBeenCalled()
    })

    it("drops non-object report payloads while preserving the notification id", async () => {
      vi.mocked(storePendingReport).mockClear()
      vi.mocked(sanitizeReportPayload).mockReturnValueOnce("unsafe" as never)
      ;((self as any).clients.matchAll as any).mockResolvedValue([])
      ;((self as any).clients.openWindow as any).mockResolvedValue(null)
      vi.stubGlobal("self", {
        ...globalThis,
        location: globalThis.location,
        navigator: { onLine: false },
      })

      const mockEvent = {
        notification: {
          close: vi.fn(),
          data: {
            url: "/mock-url",
            reportUrl: "/api/report-click",
            notificationId: "primitive-payload",
            reportPayload: { ignored: true },
          },
        },
        waitUntil: vi.fn((promise) => promise),
      }
      await (eventListeners.notificationclick as any)(mockEvent)
      await (mockEvent.waitUntil.mock.results[0] as any).value

      expect(storePendingReport).toHaveBeenCalledWith({
        url: `${window.location.origin}/mock-url`,
        reportUrl: `${window.location.origin}/api/report-click`,
        timestamp: expect.any(Number),
        payload: { notificationId: "primitive-payload" },
        sessionNonce: null,
      })
    })

    it("drops array report payloads while preserving the notification id", async () => {
      vi.mocked(storePendingReport).mockClear()
      vi.mocked(sanitizeReportPayload).mockReturnValueOnce(["unexpected"] as never)
      ;((self as any).clients.matchAll as any).mockResolvedValue([])
      ;((self as any).clients.openWindow as any).mockResolvedValue(null)
      vi.stubGlobal("self", {
        ...globalThis,
        location: globalThis.location,
        navigator: { onLine: false },
      })

      const mockEvent = {
        notification: {
          close: vi.fn(),
          data: {
            url: "/mock-url",
            reportUrl: "/api/report-click",
            notificationId: "array-payload",
            reportPayload: ["ignored"],
          },
        },
        waitUntil: vi.fn((promise) => promise),
      }
      await (eventListeners.notificationclick as any)(mockEvent)
      await (mockEvent.waitUntil.mock.results[0] as any).value

      expect(storePendingReport).toHaveBeenCalledWith({
        url: `${window.location.origin}/mock-url`,
        reportUrl: `${window.location.origin}/api/report-click`,
        timestamp: expect.any(Number),
        payload: { notificationId: "array-payload" },
        sessionNonce: null,
      })
    })

    it("drops null report payloads while preserving the notification id", async () => {
      vi.mocked(storePendingReport).mockClear()
      vi.mocked(sanitizeReportPayload).mockReturnValueOnce(null)
      ;((self as any).clients.matchAll as any).mockResolvedValue([])
      ;((self as any).clients.openWindow as any).mockResolvedValue(null)
      vi.stubGlobal("self", {
        ...globalThis,
        location: globalThis.location,
        navigator: { onLine: false },
      })

      const mockEvent = {
        notification: {
          close: vi.fn(),
          data: {
            url: "/mock-url",
            reportUrl: "/api/report-click",
            notificationId: "null-payload",
            reportPayload: { ignored: true },
          },
        },
        waitUntil: vi.fn((promise) => promise),
      }
      await (eventListeners.notificationclick as any)(mockEvent)
      await (mockEvent.waitUntil.mock.results[0] as any).value

      expect(storePendingReport).toHaveBeenCalledWith({
        url: `${window.location.origin}/mock-url`,
        reportUrl: `${window.location.origin}/api/report-click`,
        timestamp: expect.any(Number),
        payload: { notificationId: "null-payload" },
        sessionNonce: null,
      })
    })

    it("queues report when fetch responds with a redirect", async () => {
      vi.mocked(storePendingReport).mockClear()
      ;((self as any).clients.matchAll as any).mockResolvedValue([])
      ;((self as any).clients.openWindow as any).mockResolvedValue({
        url: `${window.location.origin}/mock-url`,
      })
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue({
          ok: true,
          redirected: true,
          status: 200,
        })
      )

      const mockEvent = {
        notification: {
          close: vi.fn(),
          data: {
            url: "/mock-url",
            reportUrl: "/api/report-click",
            notificationId: "redirected-report",
          },
        },
        waitUntil: vi.fn((promise) => promise),
      }
      await (eventListeners.notificationclick as any)(mockEvent)
      await (mockEvent.waitUntil.mock.results[0] as any).value

      expect(storePendingReport).toHaveBeenCalledWith({
        url: `${window.location.origin}/mock-url`,
        reportUrl: `${window.location.origin}/api/report-click`,
        timestamp: expect.any(Number),
        payload: { notificationId: "redirected-report" },
        sessionNonce: null,
      })
    })

    it("honors event.action against clickData.actionUrls and guards unsafe or prototype actions", async () => {
      ;((self as any).clients.matchAll as any).mockResolvedValue([])
      ;((self as any).clients.openWindow as any).mockResolvedValue({})

      const validActionEvent = {
        action: "open",
        notification: {
          close: vi.fn(),
          data: {
            url: "/default",
            actionUrls: { open: "/events/42", evil: "https://evil.example/phish" },
          },
        },
        waitUntil: vi.fn((promise) => promise),
      }
      await (eventListeners.notificationclick as any)(validActionEvent)
      await (validActionEvent.waitUntil.mock.results[0] as any).value
      expect((self as any).clients.openWindow).toHaveBeenCalledWith(
        `${window.location.origin}/events/42`
      )
      expect(validActionEvent.notification.close).toHaveBeenCalledOnce()

      for (const action of ["evil", "toString", "constructor", "missing"]) {
        ;((self as any).clients.openWindow as any).mockClear()
        const fallbackEvent = {
          action,
          notification: {
            close: vi.fn(),
            data: {
              url: "/default",
              actionUrls: { open: "/events/42", evil: "https://evil.example/phish" },
            },
          },
          waitUntil: vi.fn((promise) => promise),
        }
        await (eventListeners.notificationclick as any)(fallbackEvent)
        await (fallbackEvent.waitUntil.mock.results[0] as any).value
        expect((self as any).clients.openWindow).toHaveBeenCalledWith(
          `${window.location.origin}/default`
        )
      }
    })
  })
})
