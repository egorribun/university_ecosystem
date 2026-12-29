type NotificationsModule = typeof import("@/api/notifications")

import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import i18next from "i18next"
import { I18nextProvider, initReactI18next } from "react-i18next"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import type { NotificationsListResult } from "@/api/notifications"
import enCommon from "@/i18n/locales/en/common.json"
import enSystem from "@/i18n/locales/en/system.json"
import { acceptBrowserSessionGeneration } from "@/stores/sessionEpoch"
import { useAuthStore } from "@/stores/useAuthStore"
import { initPushHandlers } from "@/sw/push"
import type { UserState } from "@/types/Auth"

const checkScheduleMock = vi.hoisted(() => vi.fn())

vi.mock("@/api/notifications", async (importOriginal) => ({
  ...(await importOriginal<NotificationsModule>()),
  fetchNotificationsList: vi.fn(),
  checkSchedule: checkScheduleMock,
}))

vi.mock("@/sw/offline", () => ({
  sanitizeReportPayload: vi.fn((value: unknown) => value),
  storePendingNavigation: vi.fn(),
  storePendingReport: vi.fn(),
}))

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)

import { fetchNotificationsList } from "@/api/notifications"
import NotificationsBell from "../NotificationsBell"

const RECIPIENT_USER_ID = "00000000-0000-4000-8000-000000000001"
const NOTIFICATION_ID = "018f10c0-0000-7000-8000-000000000099"

type FakePushEvent = {
  data: { json: () => unknown; text: () => string }
  waitUntil: (promise: Promise<void>) => void
}

type PushHandler = (event: FakePushEvent) => void

function restoreProperty(
  target: object,
  key: string,
  descriptor: PropertyDescriptor | undefined
): void {
  if (descriptor) {
    Object.defineProperty(target, key, descriptor)
    return
  }
  Reflect.deleteProperty(target, key)
}

function createTestI18n() {
  const instance = i18next.createInstance()
  void instance.use(initReactI18next).init({
    lng: "en",
    fallbackLng: "en",
    ns: ["system", "common"],
    defaultNS: "system",
    resources: {
      en: {
        system: enSystem,
        common: enCommon,
      },
    },
    interpolation: { escapeValue: false },
    react: { useSuspense: false },
    pluralSeparator: "_",
    keySeparator: ".",
    initAsync: false,
  })
  return instance
}

function createQueryClient() {
  return new QueryClient({
    defaultOptions: {
      queries: { retry: false, refetchOnWindowFocus: false },
      mutations: { retry: false },
    },
  })
}

const emptyNotifications: NotificationsListResult = {
  items: [],
  unread_count: 0,
  has_more: false,
  next_cursor: null,
}

const updatedNotifications: NotificationsListResult = {
  items: [
    {
      id: NOTIFICATION_ID,
      title: "New campus announcement",
      body: "Check the schedule",
      title_en: null,
      body_en: null,
      type: "news.published",
      url: "/news/1",
      created_at: "2026-12-27T19:00:00Z",
      read: false,
      read_at: null,
    },
  ],
  unread_count: 1,
  has_more: false,
  next_cursor: null,
}

describe("NotificationsBell push refresh", () => {
  const swListeners = new Map<string, PushHandler>()
  const swMessageListeners = new Set<(event: MessageEvent<unknown>) => void>()

  let originalClientsDescriptor: PropertyDescriptor | undefined
  let originalRegistrationDescriptor: PropertyDescriptor | undefined
  let originalServiceWorkerDescriptor: PropertyDescriptor | undefined
  let onlineSpy: { mockRestore: () => void } | undefined
  let showNotification: ReturnType<
    typeof vi.fn<(title: string, options?: NotificationOptions) => Promise<void>>
  >
  let queryClient: QueryClient | undefined

  const serviceWorkerContainer = {
    addEventListener: vi.fn((type: string, listener: EventListenerOrEventListenerObject) => {
      if (type === "message" && typeof listener === "function") {
        swMessageListeners.add(listener as (event: MessageEvent<unknown>) => void)
      }
    }),
    removeEventListener: vi.fn((type: string, listener: EventListenerOrEventListenerObject) => {
      if (type === "message" && typeof listener === "function") {
        swMessageListeners.delete(listener as (event: MessageEvent<unknown>) => void)
      }
    }),
    dispatchMessage(data: unknown) {
      const event = new MessageEvent("message", { data })
      for (const listener of swMessageListeners) {
        listener(event)
      }
    },
  }

  beforeEach(() => {
    swListeners.clear()
    swMessageListeners.clear()
    vi.clearAllMocks()

    localStorage.clear()
    acceptBrowserSessionGeneration()
    useAuthStore.setState({
      user: { id: RECIPIENT_USER_ID } as UserState,
      loading: false,
    })

    originalClientsDescriptor = Object.getOwnPropertyDescriptor(globalThis, "clients")
    originalRegistrationDescriptor = Object.getOwnPropertyDescriptor(globalThis, "registration")
    originalServiceWorkerDescriptor = Object.getOwnPropertyDescriptor(navigator, "serviceWorker")

    const windowClient = {
      visibilityState: "hidden" as const,
      postMessage: vi.fn((data: unknown) => {
        serviceWorkerContainer.dispatchMessage(data)
      }),
    }

    showNotification = vi
      .fn<(title: string, options?: NotificationOptions) => Promise<void>>()
      .mockResolvedValue(undefined)

    Object.defineProperty(globalThis, "clients", {
      value: {
        matchAll: vi.fn().mockResolvedValue([windowClient]),
        openWindow: vi.fn(),
      },
      configurable: true,
      writable: true,
    })
    Object.defineProperty(globalThis, "registration", {
      value: { showNotification },
      configurable: true,
      writable: true,
    })
    Object.defineProperty(navigator, "serviceWorker", {
      value: serviceWorkerContainer,
      configurable: true,
    })

    onlineSpy = vi.spyOn(navigator, "onLine", "get").mockReturnValue(true)

    const originalAddEventListenerDescriptor = Object.getOwnPropertyDescriptor(
      globalThis,
      "addEventListener"
    )
    Object.defineProperty(globalThis, "addEventListener", {
      value: (type: string, listener: EventListenerOrEventListenerObject | null) => {
        if (type === "push" && typeof listener === "function") {
          swListeners.set(type, listener as unknown as PushHandler)
        }
      },
      configurable: true,
      writable: true,
    })
    try {
      initPushHandlers()
    } finally {
      restoreProperty(globalThis, "addEventListener", originalAddEventListenerDescriptor)
    }

    checkScheduleMock.mockResolvedValue({
      data: emptyNotifications,
    })
    vi.mocked(fetchNotificationsList)
      .mockResolvedValueOnce(emptyNotifications)
      .mockResolvedValue(updatedNotifications)
  })

  afterEach(() => {
    cleanup()
    queryClient?.clear()
    queryClient = undefined
    useAuthStore.setState({ user: null, loading: true })
    swListeners.clear()
    swMessageListeners.clear()
    restoreProperty(globalThis, "clients", originalClientsDescriptor)
    restoreProperty(globalThis, "registration", originalRegistrationDescriptor)
    restoreProperty(navigator, "serviceWorker", originalServiceWorkerDescriptor)
    onlineSpy?.mockRestore()
    onlineSpy = undefined
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it("refreshes the bell immediately when a confirmed targeted push arrives", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ id: RECIPIENT_USER_ID }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })
    )
    vi.stubGlobal("fetch", fetchMock)

    queryClient = createQueryClient()
    const i18n = createTestI18n()

    render(
      <QueryClientProvider client={queryClient}>
        <I18nextProvider i18n={i18n}>
          <NotificationsBell />
        </I18nextProvider>
      </QueryClientProvider>
    )

    await waitFor(() => expect(fetchNotificationsList).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(queryClient?.isFetching()).toBe(0))
    expect(screen.getByRole("button", { name: "Open notifications" })).toBeInTheDocument()

    const pushPayload = {
      title: "New campus announcement",
      body: "Check the schedule",
      url: "/news/1",
      data: {
        type: "news.published",
        notificationId: NOTIFICATION_ID,
        recipientUserId: RECIPIENT_USER_ID,
      },
    }
    const waitUntilPromises: Array<Promise<void>> = []
    const pushEvent: FakePushEvent = {
      data: {
        json: () => pushPayload,
        text: () => JSON.stringify(pushPayload),
      },
      waitUntil: vi.fn((promise: Promise<void>) => {
        waitUntilPromises.push(promise)
      }),
    }

    const pushHandler = swListeners.get("push")
    expect(pushHandler).toBeDefined()

    await act(async () => {
      pushHandler?.(pushEvent)
      await Promise.all(waitUntilPromises)
    })

    expect(pushEvent.waitUntil).toHaveBeenCalledTimes(1)
    expect(showNotification).toHaveBeenCalledExactlyOnceWith(
      "New campus announcement",
      expect.objectContaining({
        body: "Check the schedule",
        data: expect.objectContaining({
          type: "news.published",
          notificationId: NOTIFICATION_ID,
          recipientUserId: RECIPIENT_USER_ID,
          url: "/news/1",
        }),
      })
    )

    await waitFor(() => expect(fetchNotificationsList).toHaveBeenCalledTimes(2))
    const unreadTrigger = await screen.findByRole("button", {
      name: "Open notifications: 1 unread",
    })
    expect(unreadTrigger).toBeInTheDocument()

    fireEvent.click(unreadTrigger)
    expect(screen.getByText("New campus announcement")).toBeInTheDocument()
  })
})
