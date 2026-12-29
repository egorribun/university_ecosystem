import { act, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { domAnimation, LazyMotion } from "framer-motion"
import { http, HttpResponse } from "msw"
import * as logger from "@/app/logger"
import type { ChangeEvent, ReactElement, ReactNode } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { usePushPreferences } from "@/hooks/usePushPreferences"
import { NotificationsSection } from "@/pages/settings/sections/NotificationsSection"
import { getConfirmedUserId } from "@/stores/authIdentity"
import { PUSH_SUBSCRIBE_TIMEOUT_MS } from "@/push/pushConnect"
import { acceptBrowserSessionGeneration } from "@/stores/sessionEpoch"
import { useAuthStore } from "@/stores/useAuthStore"
import { server } from "@/tests/mocks/server"
import type { User } from "@/types/User"
import i18n from "../../i18n/config"

// jsdom cannot interpolate the Switch's CSS-variable colors; keep real query and DOM behavior.
vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)

const tNotifications = (key: string, options?: Record<string, unknown>) =>
  options ? i18n.t(`notifications:${key}`, options) : i18n.t(`notifications:${key}`)

const AUTH_USER_ID = "123"

const hoistedMocks = vi.hoisted(() => ({
  deleteSubscriptionMock: vi.fn(),
  fetchPushTopicsMock: vi.fn(),
  updatePushTopicsMock: vi.fn(),
  ensurePushSubscriptionMock: vi.fn(),
  setPushConsentMock: vi.fn(),
  getExistingPushSubscriptionMock: vi.fn(),
  getPersistedTopicsMock: vi.fn(),
  setPersistedTopicsMock: vi.fn(),
  hasPushConsentMock: vi.fn(() => false),
  isPushSupportedMock: vi.fn(() => true),
})) as {
  deleteSubscriptionMock: ReturnType<typeof vi.fn>
  fetchPushTopicsMock: ReturnType<typeof vi.fn>
  updatePushTopicsMock: ReturnType<typeof vi.fn>
  ensurePushSubscriptionMock: ReturnType<typeof vi.fn>
  setPushConsentMock: ReturnType<typeof vi.fn>
  getExistingPushSubscriptionMock: ReturnType<typeof vi.fn>
  getPersistedTopicsMock: ReturnType<typeof vi.fn>
  setPersistedTopicsMock: ReturnType<typeof vi.fn>
  hasPushConsentMock: ReturnType<typeof vi.fn>
  isPushSupportedMock: ReturnType<typeof vi.fn>
}

vi.mock("@/api/notifications", async () => {
  const actual = await vi.importActual<typeof import("@/api/notifications")>("@/api/notifications")
  return {
    ...actual,
    deleteSubscription: hoistedMocks.deleteSubscriptionMock,
    fetchPushTopics: hoistedMocks.fetchPushTopicsMock,
    updatePushTopics: hoistedMocks.updatePushTopicsMock,
  }
})

vi.mock("@/push/subscribe", async () => {
  const actual = await vi.importActual<typeof import("@/push/subscribe")>("@/push/subscribe")
  return {
    ...actual,
    ensurePushSubscription: hoistedMocks.ensurePushSubscriptionMock,
    setPushConsent: hoistedMocks.setPushConsentMock,
    getOwnedPushSubscription: hoistedMocks.getExistingPushSubscriptionMock,
    getPersistedTopics: hoistedMocks.getPersistedTopicsMock,
    setPersistedTopics: hoistedMocks.setPersistedTopicsMock,
    hasPushConsent: hoistedMocks.hasPushConsentMock,
    isPushSupported: hoistedMocks.isPushSupportedMock,
  }
})

const {
  deleteSubscriptionMock,
  fetchPushTopicsMock,
  updatePushTopicsMock,
  ensurePushSubscriptionMock,
  setPushConsentMock,
  getExistingPushSubscriptionMock,
  getPersistedTopicsMock,
  setPersistedTopicsMock,
  hasPushConsentMock,
  isPushSupportedMock,
} = hoistedMocks

class MockNotification {
  static permission: NotificationPermission = "default"
  static requestPermission = vi.fn(async () => MockNotification.permission)
}

type MutableSubscription = PushSubscription & {
  toJSON: () => PushSubscriptionJSON
  unsubscribe: () => Promise<boolean>
  __payload: PushSubscriptionJSON
}

const createMockSubscription = (): MutableSubscription => {
  const payload: PushSubscriptionJSON = {
    endpoint: "https://example.com/sub",
    keys: { p256dh: "p256", auth: "auth" },
  }
  return {
    endpoint: payload.endpoint!,
    expirationTime: null,
    options: {
      applicationServerKey: new Uint8Array([1, 2, 3]),
      userVisibleOnly: true,
    },
    toJSON: vi.fn(() => payload),
    unsubscribe: vi.fn(async () => true),
    getKey: vi.fn(() => new ArrayBuffer(0)),
    __payload: payload,
  } as unknown as MutableSubscription
}

type MockRegistration = ServiceWorkerRegistration & {
  pushManager: {
    getSubscription: ReturnType<typeof vi.fn>
    subscribe: ReturnType<typeof vi.fn>
  }
}

let registration: MockRegistration
let queryClient: QueryClient
let wrapper: ({ children }: { children: ReactNode }) => ReactElement

const ensureAtob = () => {
  if (typeof globalThis.atob !== "function") {
    globalThis.atob = (value: string) => Buffer.from(value, "base64").toString("binary")
  }
}

ensureAtob()

beforeEach(() => {
  MockNotification.permission = "default"
  Object.defineProperty(globalThis, "Notification", {
    value: MockNotification,
    configurable: true,
    writable: true,
  })

  useAuthStore.setState({ user: { id: AUTH_USER_ID } as unknown as User, loading: false })

  const pushManager = {
    getSubscription: vi.fn(),
    subscribe: vi.fn(),
  }

  registration = {
    pushManager,
    showNotification: vi.fn(),
  } as unknown as MockRegistration

  const ready = Promise.resolve(registration)

  Object.defineProperty(navigator, "serviceWorker", {
    value: {
      ready,
      getRegistration: vi.fn(async () => registration),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    },
    configurable: true,
  })

  Object.defineProperty(window, "PushManager", {
    value: function MockPushManager() {},
    configurable: true,
  })

  getExistingPushSubscriptionMock.mockReset()
  getExistingPushSubscriptionMock.mockResolvedValue(null)
  setPushConsentMock.mockReset()
  hasPushConsentMock.mockReset()
  hasPushConsentMock.mockReturnValue(false)
  isPushSupportedMock.mockReset()
  isPushSupportedMock.mockReturnValue(true)
  ensurePushSubscriptionMock.mockReset()
  ensurePushSubscriptionMock.mockResolvedValue(null)
  getPersistedTopicsMock.mockReset()
  getPersistedTopicsMock.mockReturnValue(undefined)
  setPersistedTopicsMock.mockReset()
  deleteSubscriptionMock.mockReset()
  fetchPushTopicsMock.mockReset()
  fetchPushTopicsMock.mockResolvedValue({
    allowed: [
      "news.published",
      "schedule.changed",
      "events.published",
      "chat.message.created",
      "system.release",
    ],
    topics: ["news.published", "schedule.changed", "system.release"],
    has_preferences: true,
    updated_at: null,
  })
  updatePushTopicsMock.mockReset()
  updatePushTopicsMock.mockResolvedValue(undefined)

  queryClient = new QueryClient()
  wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  )
})

afterEach(() => {
  vi.clearAllMocks()
  delete (navigator as unknown as Record<string, unknown>).serviceWorker
  delete (window as unknown as Record<string, unknown>).PushManager
  queryClient.clear()
})

describe("usePushPreferences notifications flow", () => {
  it("enables notifications without overriding the server topic preference", async () => {
    const subscription = createMockSubscription()
    ensurePushSubscriptionMock.mockResolvedValue(subscription)
    getPersistedTopicsMock.mockReturnValue(["news", "schedule"])
    MockNotification.permission = "granted"
    hasPushConsentMock.mockReturnValue(true)

    const onNotify = vi.fn()
    const { result } = renderHook(() => usePushPreferences({ onNotify }), { wrapper })

    await act(async () => {
      await result.current.enableNotifications()
    })

    await waitFor(() => expect(result.current.notificationsEnabled).toBe(true))

    // Mounting is read-only; only the explicit enable persists, without topics.
    expect(ensurePushSubscriptionMock).toHaveBeenCalledOnce()
    expect(ensurePushSubscriptionMock).toHaveBeenCalledWith({
      registration,
      owner: "123",
      droppedEndpoint: undefined,
      requestPermission: false,
      connect: { timeoutMs: PUSH_SUBSCRIBE_TIMEOUT_MS, onRetry: expect.any(Function) },
    })
    expect(updatePushTopicsMock).not.toHaveBeenCalled()

    expect(setPushConsentMock).toHaveBeenCalledWith(true)
    expect(onNotify).toHaveBeenCalledWith(
      expect.objectContaining({ text: tNotifications("messages.enabled"), severity: "success" })
    )
    await waitFor(() =>
      expect(result.current.topicState).toMatchObject({
        "news.published": true,
        "schedule.changed": true,
        "events.published": false,
        "chat.message.created": false,
        "system.release": true,
      })
    )
  })

  it("disables notifications and removes subscription", async () => {
    const subscription = createMockSubscription()
    getExistingPushSubscriptionMock.mockResolvedValue(subscription)
    MockNotification.permission = "granted"
    hasPushConsentMock.mockReturnValue(true)
    registration.pushManager.getSubscription.mockResolvedValue(subscription)

    const onNotify = vi.fn()
    const { result } = renderHook(() => usePushPreferences({ onNotify }), { wrapper })

    await waitFor(() => expect(result.current.notificationsEnabled).toBe(true))

    await act(async () => {
      await result.current.disableNotifications()
    })

    expect(subscription.unsubscribe).toHaveBeenCalled()
    expect(deleteSubscriptionMock).toHaveBeenCalledWith(subscription.endpoint)
    expect(setPushConsentMock).toHaveBeenCalledWith(false, { explicit: true })
    expect(ensurePushSubscriptionMock).not.toHaveBeenCalled()
    expect(onNotify).toHaveBeenCalledWith(
      expect.objectContaining({ text: tNotifications("messages.disabled"), severity: "success" })
    )
    await waitFor(() => expect(result.current.notificationsEnabled).toBe(false))
  })

  it("updates topics explicitly when toggles change", async () => {
    const subscription = createMockSubscription()
    getExistingPushSubscriptionMock.mockResolvedValue(subscription)
    MockNotification.permission = "granted"
    hasPushConsentMock.mockReturnValue(true)

    const { result } = renderHook(() => usePushPreferences(), { wrapper })

    await waitFor(() => expect(result.current.notificationsEnabled).toBe(true))
    await waitFor(() => expect(result.current.topicState["system.release"]).toBe(true))

    const handler = result.current.handleTopicToggle("system.release")
    await act(async () => {
      await handler({} as ChangeEvent<HTMLInputElement>, false)
    })

    expect(updatePushTopicsMock).toHaveBeenCalledWith(["news.published", "schedule.changed"])
    expect(ensurePushSubscriptionMock).not.toHaveBeenCalled()
    expect(result.current.topicState["system.release"]).toBe(false)
  })

  it("saves a topic selection immediately without a push subscription", async () => {
    ensurePushSubscriptionMock.mockResolvedValue(null)

    const { result } = renderHook(() => usePushPreferences(), { wrapper })

    expect(result.current.notificationsEnabled).toBe(false)
    await waitFor(() => expect(result.current.topicState["events.published"]).toBe(false))
    await waitFor(() => expect(result.current.pushInitializing).toBe(false))

    const handler = result.current.handleTopicToggle("news.published")
    await act(async () => {
      await handler({} as ChangeEvent<HTMLInputElement>, false)
    })

    expect(updatePushTopicsMock).toHaveBeenCalledWith(["schedule.changed", "system.release"])
    expect(ensurePushSubscriptionMock).not.toHaveBeenCalled()
    expect(result.current.topicState["news.published"]).toBe(false)
  })

  it("notifies user when permission is denied", async () => {
    ensurePushSubscriptionMock.mockResolvedValue(null)
    MockNotification.permission = "denied"

    const onNotify = vi.fn()
    const { result } = renderHook(() => usePushPreferences({ onNotify }), { wrapper })

    await act(async () => {
      await result.current.enableNotifications()
    })

    expect(ensurePushSubscriptionMock).not.toHaveBeenCalled()
    expect(onNotify).toHaveBeenCalledWith(
      expect.objectContaining({
        text: tNotifications("messages.enableInSettings"),
        severity: "info",
      })
    )
    expect(result.current.notificationsEnabled).toBe(false)
    expect(result.current.notificationPermission).toBe("denied")
  })

  it("asks user to confirm permission prompt when subscription is unavailable", async () => {
    ensurePushSubscriptionMock.mockResolvedValue(null)
    MockNotification.permission = "default"

    const onNotify = vi.fn()
    const { result } = renderHook(() => usePushPreferences({ onNotify }), { wrapper })

    await act(async () => {
      await result.current.enableNotifications()
    })

    expect(onNotify).toHaveBeenCalledWith(
      expect.objectContaining({
        text: tNotifications("messages.confirmPermission"),
        severity: "info",
      })
    )
    expect(result.current.notificationsEnabled).toBe(false)
    expect(result.current.notificationPermission).toBe("default")
    expect(MockNotification.requestPermission).toHaveBeenCalledOnce()
  })

  it("informs user when subscription cannot be created despite granted permission", async () => {
    ensurePushSubscriptionMock.mockResolvedValue(null)
    MockNotification.permission = "granted"

    const onNotify = vi.fn()
    const { result } = renderHook(() => usePushPreferences({ onNotify }), { wrapper })

    await act(async () => {
      await result.current.enableNotifications()
    })

    expect(onNotify).toHaveBeenCalledWith(
      expect.objectContaining({
        text: tNotifications("messages.subscriptionFailed"),
        severity: "error",
      })
    )
    expect(result.current.notificationsEnabled).toBe(false)
    expect(result.current.notificationPermission).toBe("granted")
  })
})

describe("NotificationsSection canonical topic load recovery", () => {
  it.each([
    {
      language: "en",
      error: "Couldn't load notification topics. Try again.",
      retry: "Try again",
    },
    {
      language: "ru",
      error: "Не удалось загрузить темы уведомлений. Попробуйте снова.",
      retry: "Попробовать снова",
    },
  ])("recovers from an authenticated 503 without overwriting topics ($language)", async (copy) => {
    await i18n.changeLanguage(copy.language)
    acceptBrowserSessionGeneration()
    expect(getConfirmedUserId(useAuthStore.getState())).toBe(AUTH_USER_ID)
    MockNotification.permission = "granted"
    getExistingPushSubscriptionMock.mockResolvedValue(createMockSubscription())

    // Disable automatic retries only for this controlled failure/recovery test.
    // The production query policy remains unchanged.
    queryClient.setDefaultOptions({
      queries: {
        retry: false,
        gcTime: Infinity,
        refetchOnWindowFocus: false,
        refetchOnReconnect: false,
      },
    })
    await import("@/api/client")
    const actual =
      await vi.importActual<typeof import("@/api/notifications")>("@/api/notifications")
    fetchPushTopicsMock.mockImplementation(actual.fetchPushTopics)

    const topicsQueryKey = ["notifications", "push-topics", AUTH_USER_ID]
    let releaseRetry: (() => void) | undefined
    const retryGate = new Promise<void>((resolve) => {
      releaseRetry = resolve
    })
    let requests = 0
    const responseStatuses: number[] = []
    server.use(
      http.get("*/api/v1/push/topics", async () => {
        requests += 1
        if (requests === 1) {
          responseStatuses.push(503)
          return HttpResponse.text("Controlled topic service unavailable", { status: 503 })
        }
        await retryGate
        responseStatuses.push(200)
        return HttpResponse.json({
          allowed: [
            "news.published",
            "schedule.changed",
            "events.published",
            "chat.message.created",
            "system.release",
          ],
          topics: [],
          has_preferences: true,
          updated_at: null,
        })
      })
    )

    const view = render(
      <QueryClientProvider client={queryClient}>
        <LazyMotion features={domAnimation}>
          <NotificationsSection
            setSnackbar={vi.fn()}
            dndEnabled={false}
            dndStart="22:00"
            dndEnd="07:00"
            dndSaving={false}
            onDndToggle={vi.fn()}
            onDndStartChange={vi.fn()}
            onDndStartBlur={vi.fn()}
            onDndEndChange={vi.fn()}
            onDndEndBlur={vi.fn()}
          />
        </LazyMotion>
      </QueryClientProvider>
    )

    const expectNoPreferenceWrites = () => {
      expect(updatePushTopicsMock).not.toHaveBeenCalled()
      expect(ensurePushSubscriptionMock).not.toHaveBeenCalled()
      expect(deleteSubscriptionMock).not.toHaveBeenCalled()
      expect(setPushConsentMock).not.toHaveBeenCalled()
    }

    try {
      fireEvent.click(
        screen.getByRole("button", {
          name: i18n.t("settings:notifications.push.title"),
          description: i18n.t("settings:notifications.push.subtitle"),
        })
      )
      const group = await screen.findByRole("group", {
        name: i18n.t("settings:notifications.topics.legend"),
      })
      const topicSwitches = within(group).getAllByRole("switch")
      expect(topicSwitches).toHaveLength(5)
      await waitFor(() =>
        expect(queryClient.getQueryState(topicsQueryKey)).toMatchObject({
          status: "error",
          fetchStatus: "idle",
        })
      )
      expect(responseStatuses).toEqual([503])
      expect(requests).toBe(1)
      expect(fetchPushTopicsMock).toHaveBeenCalledOnce()
      for (const control of topicSwitches) {
        expect(control).toBeDisabled()
      }
      expectNoPreferenceWrites()
      expect(setPersistedTopicsMock).not.toHaveBeenCalled()

      const alert = await within(group).findByRole("alert")
      expect(alert).toHaveTextContent(copy.error)
      expect(alert).not.toHaveTextContent(/Invalid API response|\/api\/v1\/push\/topics/)
      const retry = within(group).getByRole("button", { name: copy.retry })
      expect(retry.tagName).toBe("BUTTON")
      expect(retry).toBeEnabled()
      fireEvent.click(retry)
      await waitFor(() => expect(requests).toBe(2))
      for (const control of topicSwitches) {
        expect(control).toBeDisabled()
      }
      // A pending retry may replace its button with loading feedback, but must
      // never offer a second active retry or permit placeholder topic writes.
      const pendingRetry = within(group).queryByRole("button", { name: copy.retry })
      if (pendingRetry !== null) {
        expect(pendingRetry).toBeDisabled()
        fireEvent.click(pendingRetry)
      }
      expect(requests).toBe(2)
      expectNoPreferenceWrites()
      expect(setPersistedTopicsMock).not.toHaveBeenCalled()

      await act(async () => {
        releaseRetry?.()
      })
      await waitFor(() => {
        for (const control of topicSwitches) {
          expect(control).toBeEnabled()
          expect(control).not.toBeChecked()
        }
      })
      expect(within(group).queryByRole("alert")).not.toBeInTheDocument()
      expect(within(group).queryByRole("button", { name: copy.retry })).not.toBeInTheDocument()
      expect(responseStatuses).toEqual([503, 200])
      expect(requests).toBe(2)
      expect(fetchPushTopicsMock).toHaveBeenCalledTimes(2)
      expect(setPersistedTopicsMock).toHaveBeenCalledOnce()
      expect(setPersistedTopicsMock).toHaveBeenCalledWith([], { userId: AUTH_USER_ID })
      expectNoPreferenceWrites()
    } finally {
      releaseRetry?.()
      view.unmount()
      await queryClient.cancelQueries()
    }
  })
})

describe("NotificationsSection topic persistence without push", () => {
  const ALL_CANONICAL_TOPICS = [
    "news.published",
    "schedule.changed",
    "events.published",
    "chat.message.created",
    "system.release",
  ]

  const createIsolatedQueryClient = () =>
    new QueryClient({
      defaultOptions: {
        queries: {
          retry: false,
          gcTime: Infinity,
          refetchOnWindowFocus: false,
          refetchOnReconnect: false,
        },
      },
    })

  const renderSectionWithClient = (client: QueryClient, setSnackbar = vi.fn()) =>
    render(
      <QueryClientProvider client={client}>
        <LazyMotion features={domAnimation}>
          <NotificationsSection
            setSnackbar={setSnackbar}
            dndEnabled={false}
            dndStart="22:00"
            dndEnd="07:00"
            dndSaving={false}
            onDndToggle={vi.fn()}
            onDndStartChange={vi.fn()}
            onDndStartBlur={vi.fn()}
            onDndEndChange={vi.fn()}
            onDndEndBlur={vi.fn()}
          />
        </LazyMotion>
      </QueryClientProvider>
    )

  const openTopicsGroup = async () => {
    fireEvent.click(
      screen.getByRole("button", {
        name: i18n.t("settings:notifications.push.title"),
        description: i18n.t("settings:notifications.push.subtitle"),
      })
    )
    return screen.findByRole("group", {
      name: i18n.t("settings:notifications.topics.legend"),
    })
  }

  const useRealTopicApi = async () => {
    await i18n.changeLanguage("en")
    acceptBrowserSessionGeneration()
    expect(getConfirmedUserId(useAuthStore.getState())).toBe(AUTH_USER_ID)
    getExistingPushSubscriptionMock.mockResolvedValue(null)
    queryClient.setDefaultOptions({
      queries: {
        retry: false,
        gcTime: Infinity,
        refetchOnWindowFocus: false,
        refetchOnReconnect: false,
      },
    })
    await import("@/api/client")
    const actual =
      await vi.importActual<typeof import("@/api/notifications")>("@/api/notifications")
    fetchPushTopicsMock.mockImplementation(actual.fetchPushTopics)
    updatePushTopicsMock.mockImplementation(actual.updatePushTopics)
  }

  it("saves topic toggle without endpoint and keeps it after remount", async () => {
    await useRealTopicApi()

    let savedTopics = [...ALL_CANONICAL_TOPICS]
    let hasPreferences = false
    let getRequests = 0
    const patchBodies: Array<Record<string, unknown>> = []

    server.use(
      http.get("*/api/v1/push/topics", () => {
        getRequests += 1
        return HttpResponse.json({
          allowed: ALL_CANONICAL_TOPICS,
          topics: savedTopics,
          has_preferences: hasPreferences,
          updated_at: null,
        })
      }),
      http.patch("*/api/v1/push/subscribe/topics", async ({ request }) => {
        const raw: unknown = await request.json()
        if (typeof raw === "object" && raw !== null && !Array.isArray(raw)) {
          const record = raw as Record<string, unknown>
          patchBodies.push(record)
          if (Array.isArray(record.topics)) {
            savedTopics = record.topics.filter(
              (topic): topic is string => typeof topic === "string"
            )
            hasPreferences = true
          }
        }
        return new HttpResponse(null, { status: 204 })
      })
    )

    const reloadClient = createIsolatedQueryClient()
    let activeView = renderSectionWithClient(queryClient)

    try {
      const group = await openTopicsGroup()
      const newsSwitch = within(group).getByRole("switch", {
        name: tNotifications("topics.newsPublished"),
      })
      await waitFor(() => {
        expect(newsSwitch).toBeEnabled()
        expect(newsSwitch).toBeChecked()
      })

      fireEvent.click(newsSwitch)

      const expectedTopics = ALL_CANONICAL_TOPICS.filter((topic) => topic !== "news.published")
      await waitFor(() => expect(patchBodies).toHaveLength(1))
      expect(patchBodies[0]).toEqual({ topics: expectedTopics })
      expect("endpoint" in patchBodies[0]!).toBe(false)
      expect(newsSwitch).not.toBeChecked()
      expect(ensurePushSubscriptionMock).not.toHaveBeenCalled()
      expect(deleteSubscriptionMock).not.toHaveBeenCalled()
      expect(setPushConsentMock).not.toHaveBeenCalled()

      activeView.unmount()
      activeView = renderSectionWithClient(reloadClient)

      const reloadedGroup = await openTopicsGroup()
      const reloadedNewsSwitch = within(reloadedGroup).getByRole("switch", {
        name: tNotifications("topics.newsPublished"),
      })
      const reloadedScheduleSwitch = within(reloadedGroup).getByRole("switch", {
        name: tNotifications("topics.scheduleChanged"),
      })
      await waitFor(() => {
        expect(getRequests).toBeGreaterThanOrEqual(2)
        expect(reloadedNewsSwitch).toBeEnabled()
        expect(reloadedNewsSwitch).not.toBeChecked()
        expect(reloadedScheduleSwitch).toBeChecked()
      })
    } finally {
      activeView.unmount()
      await queryClient.cancelQueries()
      await reloadClient.cancelQueries()
      reloadClient.clear()
    }
  })

  it("reverts switch and shows error snackbar when endpoint-less PATCH fails", async () => {
    await useRealTopicApi()

    const setSnackbar = vi.fn()
    const logErrorSpy = vi.spyOn(logger, "logError").mockImplementation(() => {})
    const patchBodies: Array<Record<string, unknown>> = []

    server.use(
      http.get("*/api/v1/push/topics", () =>
        HttpResponse.json({
          allowed: ALL_CANONICAL_TOPICS,
          topics: ALL_CANONICAL_TOPICS,
          has_preferences: true,
          updated_at: null,
        })
      ),
      http.patch("*/api/v1/push/subscribe/topics", async ({ request }) => {
        const raw: unknown = await request.json()
        if (typeof raw === "object" && raw !== null && !Array.isArray(raw)) {
          patchBodies.push(raw as Record<string, unknown>)
        }
        return HttpResponse.json({ detail: "failure" }, { status: 500 })
      })
    )

    const view = renderSectionWithClient(queryClient, setSnackbar)

    try {
      const group = await openTopicsGroup()
      const newsSwitch = within(group).getByRole("switch", {
        name: tNotifications("topics.newsPublished"),
      })
      await waitFor(() => {
        expect(newsSwitch).toBeEnabled()
        expect(newsSwitch).toBeChecked()
      })

      fireEvent.click(newsSwitch)

      await waitFor(() => expect(patchBodies).toHaveLength(1))
      expect("endpoint" in patchBodies[0]!).toBe(false)
      await waitFor(() => expect(newsSwitch).toBeChecked())
      expect(logErrorSpy).toHaveBeenCalledWith("Failed to update topics", expect.anything())
      expect(setSnackbar).toHaveBeenCalledWith({
        text: tNotifications("messages.updateFailed"),
        severity: "error",
      })
    } finally {
      logErrorSpy.mockRestore()
      view.unmount()
      await queryClient.cancelQueries()
    }
  })

  it("serializes two quick toggles without push and settles on the combined choice", async () => {
    await useRealTopicApi()

    let savedTopics = [...ALL_CANONICAL_TOPICS]
    let getRequests = 0
    const patchBodies: Array<Record<string, unknown>> = []
    let resolveFirst: (() => void) | undefined
    let resolveSecond: (() => void) | undefined
    const firstPatchGate = new Promise<void>((resolve) => {
      resolveFirst = resolve
    })
    const secondPatchGate = new Promise<void>((resolve) => {
      resolveSecond = resolve
    })

    server.use(
      http.get("*/api/v1/push/topics", () => {
        getRequests += 1
        return HttpResponse.json({
          allowed: ALL_CANONICAL_TOPICS,
          topics: savedTopics,
          has_preferences: true,
          updated_at: null,
        })
      }),
      http.patch("*/api/v1/push/subscribe/topics", async ({ request }) => {
        const raw: unknown = await request.json()
        if (typeof raw === "object" && raw !== null && !Array.isArray(raw)) {
          const record = raw as Record<string, unknown>
          patchBodies.push(record)
          if (Array.isArray(record.topics)) {
            savedTopics = record.topics.filter(
              (topic): topic is string => typeof topic === "string"
            )
          }
        }
        if (patchBodies.length === 1) {
          await firstPatchGate
        } else if (patchBodies.length === 2) {
          await secondPatchGate
        }
        return new HttpResponse(null, { status: 204 })
      })
    )

    const view = renderSectionWithClient(queryClient)

    try {
      const group = await openTopicsGroup()
      const newsSwitch = within(group).getByRole("switch", {
        name: tNotifications("topics.newsPublished"),
      })
      const scheduleSwitch = within(group).getByRole("switch", {
        name: tNotifications("topics.scheduleChanged"),
      })
      const eventsSwitch = within(group).getByRole("switch", {
        name: tNotifications("topics.eventsPublished"),
      })
      await waitFor(() => {
        expect(getRequests).toBe(1)
        expect(newsSwitch).toBeEnabled()
        expect(newsSwitch).toBeChecked()
        expect(scheduleSwitch).toBeChecked()
        expect(eventsSwitch).toBeChecked()
      })

      fireEvent.click(newsSwitch)
      fireEvent.click(scheduleSwitch)
      await waitFor(() => expect(patchBodies).toHaveLength(1))
      expect(scheduleSwitch).toBeDisabled()
      const afterFirst = ALL_CANONICAL_TOPICS.filter((topic) => topic !== "news.published")
      expect(patchBodies[0]).toEqual({ topics: afterFirst })
      expect("endpoint" in patchBodies[0]!).toBe(false)

      await act(async () => {
        await Promise.resolve()
        await Promise.resolve()
      })
      expect(patchBodies).toHaveLength(1)

      await act(async () => {
        resolveFirst?.()
      })
      await waitFor(() => expect(patchBodies).toHaveLength(2))
      const afterSecond = afterFirst.filter((topic) => topic !== "schedule.changed")
      expect(patchBodies[1]).toEqual({ topics: afterSecond })
      expect("endpoint" in patchBodies[1]!).toBe(false)

      await act(async () => {
        await Promise.resolve()
        await Promise.resolve()
      })
      expect(getRequests).toBe(1)
      expect(newsSwitch).not.toBeChecked()
      expect(scheduleSwitch).not.toBeChecked()

      await act(async () => {
        resolveSecond?.()
      })
      await waitFor(() => {
        expect(getRequests).toBe(2)
        expect(newsSwitch).not.toBeChecked()
        expect(scheduleSwitch).not.toBeChecked()
        expect(eventsSwitch).toBeChecked()
        expect(newsSwitch).toBeEnabled()
        expect(scheduleSwitch).toBeEnabled()
      })
    } finally {
      resolveFirst?.()
      resolveSecond?.()
      view.unmount()
      await queryClient.cancelQueries()
    }
  })

  it.each(["unsupported browser", "blocked permission"] as const)(
    "persists topic toggles without the push switch in %s",
    async (scenario) => {
      await useRealTopicApi()

      const previousPermission = MockNotification.permission
      if (scenario === "unsupported browser") {
        isPushSupportedMock.mockReturnValue(false)
      } else {
        isPushSupportedMock.mockReturnValue(true)
        MockNotification.permission = "denied"
      }

      let savedTopics = [...ALL_CANONICAL_TOPICS]
      let hasPreferences = false
      let getRequests = 0
      const patchBodies: Array<Record<string, unknown>> = []

      server.use(
        http.get("*/api/v1/push/topics", () => {
          getRequests += 1
          return HttpResponse.json({
            allowed: ALL_CANONICAL_TOPICS,
            topics: savedTopics,
            has_preferences: hasPreferences,
            updated_at: null,
          })
        }),
        http.patch("*/api/v1/push/subscribe/topics", async ({ request }) => {
          const raw: unknown = await request.json()
          if (typeof raw === "object" && raw !== null && !Array.isArray(raw)) {
            const record = raw as Record<string, unknown>
            patchBodies.push(record)
            if (Array.isArray(record.topics)) {
              savedTopics = record.topics.filter(
                (topic): topic is string => typeof topic === "string"
              )
              hasPreferences = true
            }
          }
          return new HttpResponse(null, { status: 204 })
        })
      )

      const reloadClient = createIsolatedQueryClient()
      let activeView = renderSectionWithClient(queryClient)

      const assertScenarioBanner = () => {
        if (scenario === "unsupported browser") {
          expect(
            screen.getByText("Push notifications are not supported in this browser.")
          ).toBeInTheDocument()
        } else {
          expect(screen.getByText("Current status: blocked")).toBeInTheDocument()
          expect(screen.getByText(/Notifications are blocked in the browser\./)).toBeInTheDocument()
        }
        expect(
          screen.queryByRole("switch", {
            name: i18n.t("settings:notifications.toggles.notifications.aria"),
          })
        ).not.toBeInTheDocument()
      }

      try {
        const group = await openTopicsGroup()
        assertScenarioBanner()
        expect(
          within(group).getByText(
            "Choose what push notifications are about. Your choice applies to all your devices."
          )
        ).toBeInTheDocument()
        expect(
          within(group).getByText("Your choice also applies to the bell on the site.")
        ).toBeInTheDocument()

        const newsSwitch = within(group).getByRole("switch", {
          name: tNotifications("topics.newsPublished"),
        })
        await waitFor(() => {
          expect(newsSwitch).toBeEnabled()
          expect(newsSwitch).toBeChecked()
        })

        fireEvent.click(newsSwitch)

        const expectedTopics = ALL_CANONICAL_TOPICS.filter((topic) => topic !== "news.published")
        await waitFor(() => expect(patchBodies).toHaveLength(1))
        expect(patchBodies[0]).toEqual({ topics: expectedTopics })
        expect("endpoint" in patchBodies[0]!).toBe(false)
        expect(newsSwitch).not.toBeChecked()

        activeView.unmount()
        activeView = renderSectionWithClient(reloadClient)

        const reloadedGroup = await openTopicsGroup()
        assertScenarioBanner()
        const reloadedNewsSwitch = within(reloadedGroup).getByRole("switch", {
          name: tNotifications("topics.newsPublished"),
        })
        const reloadedScheduleSwitch = within(reloadedGroup).getByRole("switch", {
          name: tNotifications("topics.scheduleChanged"),
        })
        await waitFor(() => {
          expect(getRequests).toBeGreaterThanOrEqual(2)
          expect(reloadedNewsSwitch).toBeEnabled()
          expect(reloadedNewsSwitch).not.toBeChecked()
          expect(reloadedScheduleSwitch).toBeChecked()
        })
      } finally {
        MockNotification.permission = previousPermission
        activeView.unmount()
        await queryClient.cancelQueries()
        await reloadClient.cancelQueries()
        reloadClient.clear()
      }
    }
  )

  it("sends topic updates without an endpoint when push is active", async () => {
    await useRealTopicApi()

    const previousPermission = MockNotification.permission
    isPushSupportedMock.mockReturnValue(true)
    MockNotification.permission = "granted"
    hasPushConsentMock.mockReturnValue(true)
    getExistingPushSubscriptionMock.mockResolvedValue(createMockSubscription())

    let savedTopics = [...ALL_CANONICAL_TOPICS]
    let hasPreferences = false
    const patchBodies: Array<Record<string, unknown>> = []

    server.use(
      http.get("*/api/v1/push/topics", () =>
        HttpResponse.json({
          allowed: ALL_CANONICAL_TOPICS,
          topics: savedTopics,
          has_preferences: hasPreferences,
          updated_at: null,
        })
      ),
      http.patch("*/api/v1/push/subscribe/topics", async ({ request }) => {
        const raw: unknown = await request.json()
        if (typeof raw === "object" && raw !== null && !Array.isArray(raw)) {
          const record = raw as Record<string, unknown>
          patchBodies.push(record)
          if (Array.isArray(record.topics)) {
            savedTopics = record.topics.filter(
              (topic): topic is string => typeof topic === "string"
            )
            hasPreferences = true
          }
        }
        return new HttpResponse(null, { status: 204 })
      })
    )

    const view = renderSectionWithClient(queryClient)
    try {
      const group = await openTopicsGroup()
      const pushSwitch = screen.getByRole("switch", {
        name: i18n.t("settings:notifications.toggles.notifications.aria"),
      })
      const newsSwitch = within(group).getByRole("switch", {
        name: tNotifications("topics.newsPublished"),
      })
      await waitFor(() => {
        expect(pushSwitch).toBeChecked()
        expect(newsSwitch).toBeEnabled()
        expect(newsSwitch).toBeChecked()
      })

      fireEvent.click(newsSwitch)

      const expectedTopics = ALL_CANONICAL_TOPICS.filter((topic) => topic !== "news.published")
      await waitFor(() => expect(patchBodies).toHaveLength(1))
      expect(patchBodies[0]).toEqual({ topics: expectedTopics })
      expect("endpoint" in patchBodies[0]!).toBe(false)
      expect(newsSwitch).not.toBeChecked()
    } finally {
      MockNotification.permission = previousPermission
      view.unmount()
      await queryClient.cancelQueries()
    }
  })
})
