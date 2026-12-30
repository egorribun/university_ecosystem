import { renderHook, render, act, fireEvent, screen, waitFor } from "@testing-library/react"
import { AxiosError } from "axios"
import type { PushTopicsResponse } from "@/types/notifications"
import { useAuthStore } from "@/stores/useAuthStore"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { describe, expect, it, vi, beforeEach, afterEach } from "vitest"
import type { ChangeEvent, ComponentProps, ReactNode } from "react"
import { createElement } from "react"
import {
  createMemoryHistory,
  createRootRouteWithContext,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router"
import { domAnimation, LazyMotion } from "framer-motion"
import { Route as AuthRoute } from "@/routes/_auth"
import { Route as SettingsRoute } from "@/routes/_auth/settings"
import { evaluateAuthGuard } from "@/routes/guards"
import { NotificationsSection } from "@/pages/settings/sections/NotificationsSection"
import { getConfirmedUserId } from "@/stores/authIdentity"
import { acceptBrowserSessionGeneration, rotateBrowserSession } from "@/stores/sessionEpoch"
import { pushOwnerStorage, pushSubStorage } from "@/utils/storage"

// Motion values are not evaluated by jsdom; retain the real controls while
// rendering their decorative animated elements as ordinary DOM elements.
vi.mock("framer-motion", async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import("framer-motion")
  const { createElement: element } = await import("react")
  type SpanProps = ComponentProps<"span"> &
    Pick<ComponentProps<typeof actual.m.span>, "initial" | "animate" | "transition">
  type SvgProps = ComponentProps<"svg"> &
    Pick<ComponentProps<typeof actual.m.svg>, "initial" | "animate" | "transition">
  const StaticSpan = ({
    initial: _initial,
    animate: _animate,
    transition: _transition,
    ...props
  }: SpanProps) => element("span", props)
  const StaticSvg = ({
    initial: _initial,
    animate: _animate,
    transition: _transition,
    ...props
  }: SvgProps) => element("svg", props)
  return { ...actual, m: { ...actual.m, span: StaticSpan, svg: StaticSvg } }
})

// ---- Module mocks (NEVER hit MSW for /api/ paths) ----
const mockDeleteSubscription = vi.fn(async (..._a: unknown[]) => undefined)
const mockFetchPushTopics = vi.fn(async (..._a: unknown[]): Promise<PushTopicsResponse> =>
  serverTopics(false)
)
const mockUpdatePushTopics = vi.fn(async (..._a: unknown[]) => undefined)
const mockSaveSubscription = vi.fn(async (..._a: unknown[]) => ({ topics: [] }))
const mockGetVapidPublicKey = vi.fn(async () => "AQID")
vi.mock("@/api/notifications", () => ({
  deleteSubscription: (...args: unknown[]) => mockDeleteSubscription(...args),
  fetchPushTopics: (...args: unknown[]) => mockFetchPushTopics(...args),
  updatePushTopics: (...args: unknown[]) => mockUpdatePushTopics(...args),
  saveSubscription: (...args: unknown[]) => mockSaveSubscription(...args),
  getVapidPublicKey: () => mockGetVapidPublicKey(),
  fetchSessionUserId: vi.fn(),
}))

function serverTopics(hasPreferences: boolean, topics: string[] = []): PushTopicsResponse {
  return {
    allowed: [...ALL_TOPICS],
    topics,
    has_preferences: hasPreferences,
    updated_at: null,
  }
}

const mockLogError = vi.fn((..._a: unknown[]) => undefined)
const mockLogWarning = vi.fn((..._a: unknown[]) => undefined)
vi.mock("@/app/logger", () => ({
  logError: (...args: unknown[]) => mockLogError(...args),
  logWarning: (...args: unknown[]) => mockLogWarning(...args),
}))

const mockIsPushSupported = vi.fn(() => true)
const mockResolveServiceWorkerRegistration = vi.fn(async (..._a: unknown[]) => null as any)
const mockEnsurePushSubscription = vi.fn(async (..._a: unknown[]) => null as any)
const mockSetPushConsent = vi.fn((..._a: unknown[]) => undefined)
const mockGetPersistedTopics = vi.fn((..._a: unknown[]) => undefined as any)
const mockGetExistingPushSubscription = vi.fn(async (..._a: unknown[]) => null as any)
const mockHasPushConsent = vi.fn(() => false)
const mockSetPersistedTopics = vi.fn((..._a: unknown[]) => undefined)
vi.mock("@/push/subscribe", () => ({
  isPushSupported: () => mockIsPushSupported(),
  resolveServiceWorkerRegistration: (...args: unknown[]) =>
    mockResolveServiceWorkerRegistration(...args),
  ensurePushSubscription: (...args: unknown[]) => mockEnsurePushSubscription(...args),
  setPushConsent: (...args: unknown[]) => mockSetPushConsent(...args),
  getPersistedTopics: (...args: unknown[]) => mockGetPersistedTopics(...args),
  getOwnedPushSubscription: (...args: unknown[]) => mockGetExistingPushSubscription(...args),
  hasPushConsent: () => mockHasPushConsent(),
  setPersistedTopics: (...args: unknown[]) => mockSetPersistedTopics(...args),
}))

vi.mock("@/contexts/AuthContext", () => ({
  currentUserQueryKey: ["users", "me"] as const,
}))

const ALL_TOPICS = [
  "news.published",
  "schedule.changed",
  "events.published",
  "chat.message.created",
  "system.release",
] as const

const setIdentity = (id: unknown, loading = false) =>
  useAuthStore.setState({ user: id === null ? null : ({ id } as any), loading })

const topicStateOf = (enabled: readonly string[]) =>
  Object.fromEntries(ALL_TOPICS.map((topic) => [topic, enabled.includes(topic)]))

function never<T>(): Promise<T> {
  return new Promise<T>(() => {})
}

// IMPORTANT: useTranslation must return a STABLE object/`t` reference across renders.
// `t` is a dependency of the detectSubscription effect (which calls setState); a fresh
// `t` per render re-runs that effect → infinite render loop → heap OOM.
const stableT = (k: string, opts?: Record<string, unknown>) =>
  opts && "label" in opts ? `${k}:${String(opts.label)}` : k
const stableTranslation = {
  t: stableT,
  i18n: { language: "en", changeLanguage: () => Promise.resolve() },
}
// Swapped only to model a language change; reset before every test.
let activeTranslation = stableTranslation
const mockUseTranslation = vi.fn((..._namespaces: unknown[]) => activeTranslation)
vi.mock("react-i18next", () => ({
  useTranslation: (...namespaces: unknown[]) => mockUseTranslation(...namespaces),
}))

import { PUSH_SUBSCRIBE_TIMEOUT_MS, PushSubscribeTimeoutError } from "@/push/pushConnect"
import { NOTIFICATION_TOPIC_KEYS, usePushPreferences } from "../usePushPreferences"

// The topic handler never reads its event.
const unusedEvent = {} as ChangeEvent<HTMLInputElement>

function wrapper({ children }: { children: ReactNode }) {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: 0 },
      mutations: { retry: false },
    },
  })
  return createElement(QueryClientProvider, { client }, children)
}

// Helper to install a Notification global with a controllable permission
function installNotification(permission: NotificationPermission) {
  ;(globalThis as any).Notification = {
    permission,
    requestPermission: vi.fn(async () => permission),
  }
}

describe("usePushPreferences", () => {
  // The first 12 hex characters of SHA-256 of "https://push.example/this-browser".
  const THIS_BROWSER = "https://push.example/this-browser"
  const THIS_BROWSER_FINGERPRINT = "93693797fd1d"

  const renderOwned = async (answer: () => Promise<PushTopicsResponse>) => {
    mockGetExistingPushSubscription.mockResolvedValue({ endpoint: THIS_BROWSER })
    mockFetchPushTopics.mockImplementation(answer)
    const rendered = renderHook(() => usePushPreferences(), { wrapper })
    await waitFor(() => expect(mockFetchPushTopics).toHaveBeenCalled())
    await waitFor(() => expect(rendered.result.current.pushInitializing).toBe(false))
    return rendered
  }

  /** The server's answer is in and the browser found the subscription. */
  const answerArrived = (result: { current: ReturnType<typeof usePushPreferences> }) =>
    waitFor(() => expect(result.current.topicsFetching).toBe(false))

  /** The answer named devices, and this endpoint has been compared with them. */
  const deviceCheckRan = async (digest: { mock: { results: { value: unknown }[] } }) => {
    await waitFor(() => expect(digest.mock.results).not.toHaveLength(0))
    await act(async () => {
      await Promise.all(digest.mock.results.map((call) => call.value))
    })
  }

  it("shows push as off on a device that a newer one replaced", async () => {
    const digest = vi.spyOn(crypto.subtle, "digest")
    try {
      const { result } = await renderOwned(async () => ({
        ...serverTopics(false),
        device_fingerprints: ["000000000000"],
      }))
      await deviceCheckRan(digest)

      expect(result.current.notificationsEnabled).toBe(false)
      expect(mockFetchPushTopics).toHaveBeenCalledOnce()
    } finally {
      digest.mockRestore()
    }
  })

  it("keeps push on while the server lists this device", async () => {
    const digest = vi.spyOn(crypto.subtle, "digest")
    try {
      const { result } = await renderOwned(async () => ({
        ...serverTopics(false),
        device_fingerprints: [THIS_BROWSER_FINGERPRINT],
      }))
      await deviceCheckRan(digest)

      expect(result.current.notificationsEnabled).toBe(true)
    } finally {
      digest.mockRestore()
    }
  })

  it("keeps push on while the answer names no devices", async () => {
    const { result } = await renderOwned(async () => serverTopics(false))
    await answerArrived(result)

    expect(result.current.notificationsEnabled).toBe(true)
  })

  it("keeps the subscription made while the server was still answering", async () => {
    installNotification("granted")
    let answer: (value: PushTopicsResponse) => void = () => {}
    const { result } = await renderOwned(
      () =>
        new Promise<PushTopicsResponse>((resolve) => {
          answer = resolve
        })
    )
    const renewed = { endpoint: "https://push.example/renewed" }
    mockResolveServiceWorkerRegistration.mockResolvedValue({})
    mockEnsurePushSubscription.mockResolvedValue(renewed)
    await act(async () => {
      await result.current.enableNotifications()
    })

    const digest = vi.spyOn(crypto.subtle, "digest")
    try {
      await act(async () => {
        answer({ ...serverTopics(false), device_fingerprints: [] })
      })
      await answerArrived(result)
      expect(digest).not.toHaveBeenCalled()
      await act(async () => {
        await result.current.handleTopicToggle("news.published")(unusedEvent, false)
      })

      expect(result.current.notificationsEnabled).toBe(true)
      expect(mockUpdatePushTopics).toHaveBeenLastCalledWith(expect.anything())
    } finally {
      digest.mockRestore()
    }
  })

  it("keeps replacement detection active when an older pre-enable response finishes after a newer response", async () => {
    installNotification("granted")
    let resolveFirst: (value: PushTopicsResponse) => void = () => {}
    let resolveSecond: (value: PushTopicsResponse) => void = () => {}
    let calls = 0
    const client = new QueryClient({
      defaultOptions: {
        queries: { retry: false, gcTime: 0 },
        mutations: { retry: false },
      },
    })
    client.setQueryData(["notifications", "push-topics", "7"], serverTopics(false))
    mockGetExistingPushSubscription.mockResolvedValue({ endpoint: THIS_BROWSER })
    mockFetchPushTopics.mockImplementation(() => {
      calls += 1
      if (calls === 1) {
        return new Promise<PushTopicsResponse>((resolve) => {
          resolveFirst = resolve
        })
      }
      if (calls === 2) {
        return new Promise<PushTopicsResponse>((resolve) => {
          resolveSecond = resolve
        })
      }
      return Promise.resolve(serverTopics(false))
    })

    const { result } = renderHook(() => usePushPreferences(), {
      wrapper: ({ children }) => createElement(QueryClientProvider, { client }, children),
    })
    await waitFor(() => expect(calls).toBe(1))
    await waitFor(() => expect(result.current.pushInitializing).toBe(false))

    const renewed = { endpoint: "https://push.example/renewed" }
    mockResolveServiceWorkerRegistration.mockResolvedValue({})
    mockEnsurePushSubscription.mockResolvedValue(renewed)
    await act(async () => {
      await result.current.enableNotifications()
    })
    await waitFor(() => expect(calls).toBe(2))

    await act(async () => {
      resolveSecond(serverTopics(false))
    })
    await answerArrived(result)

    await act(async () => {
      resolveFirst(serverTopics(false))
    })
    await act(async () => {
      await Promise.resolve()
    })

    await act(async () => {
      client.setQueryData(["notifications", "push-topics", "7"], {
        ...serverTopics(false),
        device_fingerprints: [],
      })
    })
    await waitFor(() => expect(result.current.notificationsEnabled).toBe(false))
  })

  it("keeps push on when the server cannot be asked", async () => {
    const { result } = await renderOwned(async () => {
      throw new Error("offline")
    })
    await answerArrived(result)

    expect(result.current.notificationsEnabled).toBe(true)
  })

  const offline = () => new AxiosError("Network Error", "ERR_NETWORK")
  const answered = (status: number) =>
    Object.assign(new AxiosError("Request failed"), { response: { status } })

  /** Renders over an answer kept from earlier (or none) while the next request fails. */
  const renderFailing = async (error: Error, earlier?: PushTopicsResponse) => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    if (earlier) client.setQueryData(["notifications", "push-topics", "7"], earlier)
    mockFetchPushTopics.mockRejectedValue(error)
    const rendered = renderHook(() => usePushPreferences(), {
      wrapper: ({ children }) => createElement(QueryClientProvider, { client }, children),
    })
    await waitFor(() => expect(mockFetchPushTopics).toHaveBeenCalled())
    await waitFor(() => expect(rendered.result.current.topicsFetching).toBe(false))
    await waitFor(() => expect(rendered.result.current.pushInitializing).toBe(false))
    return rendered
  }

  const onlyNews = topicStateOf(["news.published"])

  it.each([
    ["the browser is offline", offline()],
    ["the service worker gave up waiting", answered(504)],
  ])("keeps the last fetched topics usable while %s", async (_case, error) => {
    const { result } = await renderFailing(error, serverTopics(true, ["news.published"]))

    expect(result.current.topicState).toEqual(onlyNews)
    expect(result.current.topicsReady).toBe(true)
    expect(result.current.topicsError).toBe(false)
  })

  it("only shows the topics this device remembers when nothing was fetched yet", async () => {
    mockGetPersistedTopics.mockReturnValue(["news.published"])

    const { result } = await renderFailing(offline())

    expect(result.current.topicState).toEqual(onlyNews)
    expect(result.current.topicsReady).toBe(false)
    expect(result.current.topicsError).toBe(false)
  })

  it("never writes a choice made on the remembered topics over the server's", async () => {
    installNotification("granted")
    mockGetPersistedTopics.mockReturnValue(["news.published"])
    mockResolveServiceWorkerRegistration.mockResolvedValue({})
    mockEnsurePushSubscription.mockResolvedValue({ endpoint: THIS_BROWSER })
    mockFetchPushTopics.mockRejectedValue(offline())
    const { result } = renderHook(() => usePushPreferences(), { wrapper })
    await waitFor(() => expect(mockFetchPushTopics).toHaveBeenCalled())
    await waitFor(() => expect(result.current.topicsFetching).toBe(false))
    await waitFor(() => expect(result.current.pushInitializing).toBe(false))

    await act(async () => {
      await result.current.handleTopicToggle("events.published")(unusedEvent, true)
    })
    expect(result.current.topicState).toEqual(onlyNews)

    // Back online, with an opt-out stored from elsewhere: switching on sends nothing.
    mockFetchPushTopics.mockResolvedValue(serverTopics(true, []))
    await act(async () => {
      await result.current.enableNotifications()
    })
    await waitFor(() => expect(result.current.topicState).toEqual(topicStateOf([])))
    expect(mockUpdatePushTopics).not.toHaveBeenCalled()
  })

  it("ignores the answer from before when a topic write cuts the device check short", async () => {
    installNotification("granted")
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    // Fetched long before the question: this device was not registered then.
    client.setQueryData(
      ["notifications", "push-topics", "7"],
      { ...serverTopics(false), device_fingerprints: [] },
      { updatedAt: 1 }
    )
    mockGetExistingPushSubscription.mockResolvedValue({ endpoint: THIS_BROWSER })
    // The check is still being answered when the topic is toggled.
    mockFetchPushTopics.mockReturnValueOnce(never()).mockResolvedValue({
      ...serverTopics(false),
      device_fingerprints: [THIS_BROWSER_FINGERPRINT],
    })
    const digest = vi.spyOn(crypto.subtle, "digest")
    try {
      const { result } = renderHook(() => usePushPreferences(), {
        wrapper: ({ children }) => createElement(QueryClientProvider, { client }, children),
      })
      await waitFor(() => expect(result.current.notificationsEnabled).toBe(true))

      await act(async () => {
        await result.current.handleTopicToggle("news.published")(unusedEvent, false)
      })
      // Whatever the check still has to compute is done before the switch is judged.
      await act(async () => {
        await Promise.all(digest.mock.results.map((call) => call.value))
      })

      expect(mockUpdatePushTopics).toHaveBeenCalledOnce()
      expect(result.current.notificationsEnabled).toBe(true)
    } finally {
      digest.mockRestore()
    }
  })

  it("reports the load error when no list is known", async () => {
    const { result } = await renderFailing(offline())

    expect(result.current.topicsReady).toBe(false)
    expect(result.current.topicsError).toBe(true)
  })

  it("reports a refusal by the server even with a known list", async () => {
    const { result } = await renderFailing(answered(500), serverTopics(true, ["news.published"]))

    expect(result.current.topicsReady).toBe(false)
    expect(result.current.topicsError).toBe(true)
  })

  it("never switches push off on an answer kept from earlier", async () => {
    mockGetExistingPushSubscription.mockResolvedValue({ endpoint: THIS_BROWSER })

    const { result } = await renderFailing(offline(), {
      ...serverTopics(false),
      device_fingerprints: ["000000000000"],
    })

    expect(result.current.notificationsEnabled).toBe(true)
  })

  const renderReady = async (options?: Parameters<typeof usePushPreferences>[0]) => {
    mockFetchPushTopics.mockResolvedValue(serverTopics(false))
    const rendered = renderHook(() => usePushPreferences(options), { wrapper })
    await waitFor(() => expect(rendered.result.current.topicsReady).toBe(true))
    return rendered
  }

  beforeEach(() => {
    vi.clearAllMocks()
    activeTranslation = stableTranslation
    mockIsPushSupported.mockReturnValue(true)
    mockResolveServiceWorkerRegistration.mockResolvedValue(null)
    mockEnsurePushSubscription.mockResolvedValue(null)
    mockGetPersistedTopics.mockReturnValue(undefined)
    mockGetExistingPushSubscription.mockResolvedValue(null)
    mockHasPushConsent.mockReturnValue(false)
    // Hydration is exercised explicitly; elsewhere it must not race toggles.
    mockFetchPushTopics.mockReturnValue(never())
    mockUpdatePushTopics.mockResolvedValue(undefined)
    setIdentity(7)
    installNotification("default")
    // Clean navigator.permissions to a no-op so the permission effect doesn't query.
    delete (globalThis.navigator as any).permissions
  })

  afterEach(() => {
    delete (globalThis as any).Notification
    delete (globalThis.navigator as any).permissions
  })

  it.each([
    ["loading", null, true],
    ["SSR stub", "ssr-stub", false],
  ] as const)(
    "keeps Settings opt-in unavailable until %s identity settles",
    async (_label, id, loading) => {
      setIdentity(id, loading)
      const notification = {
        permission: "default" as NotificationPermission,
        requestPermission: vi.fn(() => {
          notification.permission = "granted"
          return Promise.resolve("granted" as NotificationPermission)
        }),
      }
      vi.stubGlobal("Notification", notification)
      vi.stubGlobal("PushManager", class PushManager {})
      vi.stubEnv("VITE_VAPID_PUBLIC_KEY", "AQID")
      const originalServiceWorker = Object.getOwnPropertyDescriptor(navigator, "serviceWorker")
      Object.defineProperty(navigator, "serviceWorker", { configurable: true, value: {} })

      const subscription = {
        endpoint: "https://push.example.invalid/owned",
        options: { applicationServerKey: new Uint8Array([1, 2, 3]).buffer },
        toJSON: () => ({ endpoint: "https://push.example.invalid/owned", keys: {} }),
      }
      const subscribe = vi.fn(async () => subscription)
      const registration = {
        pushManager: { getSubscription: vi.fn(async () => null), subscribe },
      } as unknown as ServiceWorkerRegistration
      const actualPush =
        await vi.importActual<typeof import("@/push/subscribe")>("@/push/subscribe")
      mockGetExistingPushSubscription.mockImplementation((...args) =>
        actualPush.getOwnedPushSubscription(
          args[0] as string | null,
          args[1] as ServiceWorkerRegistration | undefined
        )
      )
      mockResolveServiceWorkerRegistration.mockResolvedValue(registration)
      mockEnsurePushSubscription.mockImplementation((...args) =>
        actualPush.ensurePushSubscription(
          args[0] as Parameters<typeof actualPush.ensurePushSubscription>[0]
        )
      )
      mockFetchPushTopics.mockResolvedValue(serverTopics(false))
      const ownerAtSave: Array<string | null> = []
      mockSaveSubscription.mockImplementation(async () => {
        ownerAtSave.push(getConfirmedUserId(useAuthStore.getState()))
        return { topics: [] }
      })

      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false, gcTime: 0 } },
      })
      // The Settings loader can consume prefetched profile data before the
      // independent auth bootstrap has committed the browser identity.
      queryClient.setQueryData(["users", "me"], { id: "7" })
      const root = createRootRouteWithContext<{ queryClient: QueryClient }>()({
        component: () => <Outlet />,
      })
      const layout = createRoute({
        getParentRoute: () => root,
        id: "_auth",
        beforeLoad: ({ location }) => evaluateAuthGuard(useAuthStore.getState(), location),
        component: AuthRoute.options.component,
      })
      const setSnackbar = vi.fn()
      const settings = createRoute({
        getParentRoute: () => layout,
        path: "/settings",
        loader: SettingsRoute.options.loader as never,
        component: () => (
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
        ),
      })
      const router = createRouter({
        routeTree: root.addChildren([layout.addChildren([settings as never])]),
        history: createMemoryHistory({ initialEntries: ["/settings?tab=3"] }),
        context: { queryClient },
      })

      try {
        await router.load()
        render(
          <QueryClientProvider client={queryClient}>
            <LazyMotion features={domAnimation}>
              <RouterProvider router={router as never} />
            </LazyMotion>
          </QueryClientProvider>
        )
        fireEvent.click(
          await screen.findByRole("button", { name: /settings:notifications\.push\.title/u })
        )
        const toggle = await screen.findByRole("switch", {
          name: "settings:notifications.toggles.notifications.aria",
        })
        await waitFor(() => expect(toggle).toBeDisabled(), { timeout: 2_000 })
        fireEvent.click(toggle)
        expect(mockEnsurePushSubscription).not.toHaveBeenCalled()
        expect(notification.requestPermission).not.toHaveBeenCalled()
        expect(subscribe).not.toHaveBeenCalled()
        expect(mockSaveSubscription).not.toHaveBeenCalled()

        act(() => setIdentity("7"))
        expect(getConfirmedUserId(useAuthStore.getState())).toBe("7")
        await waitFor(() =>
          expect(
            screen.getByRole("switch", {
              name: "settings:notifications.toggles.notifications.aria",
            })
          ).toBeEnabled()
        )
        fireEvent.click(
          screen.getByRole("switch", { name: "settings:notifications.toggles.notifications.aria" })
        )
        expect(notification.requestPermission).toHaveBeenCalledOnce()
        await waitFor(() => expect(mockSaveSubscription).toHaveBeenCalledOnce(), { timeout: 2_000 })
        expect(ownerAtSave).toEqual(["7"])
        expect(subscribe).toHaveBeenCalledOnce()
        await waitFor(() =>
          expect(
            screen.getByRole("switch", {
              name: "settings:notifications.toggles.notifications.aria",
            })
          ).toBeChecked()
        )
      } finally {
        if (originalServiceWorker) {
          Object.defineProperty(navigator, "serviceWorker", originalServiceWorker)
        } else {
          Reflect.deleteProperty(navigator, "serviceWorker")
        }
        for (const key of ["push:last_payload", "push:last_owner"]) localStorage.removeItem(key)
        vi.unstubAllGlobals()
        vi.unstubAllEnvs()
        mockGetExistingPushSubscription.mockReset()
        mockEnsurePushSubscription.mockReset()
        mockSaveSubscription.mockReset()
      }
    }
  )

  it("returns default permission text and clears pushInitializing after detection", async () => {
    const { result } = renderHook(() => usePushPreferences(), { wrapper })

    expect(result.current.permissionText).toBe("notifications:permission.default")

    // detectSubscription effect resolves → pushInitializing flips false (lines 410-463 happy path)
    await waitFor(() => expect(result.current.pushInitializing).toBe(false))
  })

  // ---- enableNotifications branches (lines 150-216) ----

  it("requests native permission before awaiting service-worker readiness", async () => {
    const notification = {
      permission: "default" as NotificationPermission,
      requestPermission: vi.fn(async () => {
        notification.permission = "granted"
        return "granted" as NotificationPermission
      }),
    }
    vi.stubGlobal("Notification", notification)
    let permissionRequestsAtReadiness = -1
    mockResolveServiceWorkerRegistration.mockImplementation(async () => {
      permissionRequestsAtReadiness = notification.requestPermission.mock.calls.length
      return {} as ServiceWorkerRegistration
    })
    mockEnsurePushSubscription.mockResolvedValue(null)
    const { result } = renderHook(() => usePushPreferences(), { wrapper })

    await act(async () => {
      const enabling = result.current.enableNotifications()
      expect(notification.requestPermission).toHaveBeenCalledOnce()
      await enabling
    })

    expect(permissionRequestsAtReadiness).toBe(1)
    expect(notification.requestPermission).toHaveBeenCalledOnce()
    expect(mockEnsurePushSubscription).toHaveBeenCalledWith(
      expect.objectContaining({ requestPermission: false })
    )
  })

  it("enableNotifications: unsupported push → warning + setPushSupported(false) (152-159)", async () => {
    mockIsPushSupported.mockReturnValue(false)
    const onNotify = vi.fn()
    const { result } = renderHook(() => usePushPreferences({ onNotify }), { wrapper })

    await act(async () => {
      await result.current.enableNotifications()
    })

    expect(onNotify).toHaveBeenCalledWith(
      expect.objectContaining({ text: "notifications:messages.browserUnsupported" })
    )
    await waitFor(() => expect(result.current.pushSupported).toBe(false))
  })

  it("enableNotifications: Notification undefined → notificationsUnsupported (156-159)", async () => {
    // push supported true (re-enable after detect effect) but Notification missing
    mockIsPushSupported.mockReturnValue(true)
    delete (globalThis as any).Notification
    const onNotify = vi.fn()
    const { result } = renderHook(() => usePushPreferences({ onNotify }), { wrapper })

    await act(async () => {
      await result.current.enableNotifications()
    })

    expect(onNotify).toHaveBeenCalledWith(
      expect.objectContaining({ text: "notifications:messages.notificationsUnsupported" })
    )
  })

  it("enableNotifications: no SW registration → workerNotReady (167-171)", async () => {
    installNotification("granted")
    mockResolveServiceWorkerRegistration.mockResolvedValue(null)
    const onNotify = vi.fn()
    const { result } = renderHook(() => usePushPreferences({ onNotify }), { wrapper })

    await act(async () => {
      await result.current.enableNotifications()
    })

    expect(onNotify).toHaveBeenCalledWith(
      expect.objectContaining({ text: "notifications:messages.workerNotReady", severity: "info" })
    )
  })

  it("enableNotifications: subscription null + permission denied → enableInSettings (179-189)", async () => {
    installNotification("denied")
    mockResolveServiceWorkerRegistration.mockResolvedValue({} as any)
    mockEnsurePushSubscription.mockResolvedValue(null)
    const onNotify = vi.fn()
    const { result } = renderHook(() => usePushPreferences({ onNotify }), { wrapper })

    await act(async () => {
      await result.current.enableNotifications()
    })

    expect(onNotify).toHaveBeenCalledWith(
      expect.objectContaining({
        text: "notifications:messages.enableInSettings",
        severity: "info",
      })
    )
  })

  it("enableNotifications: subscription null + permission granted → subscriptionFailed error (179-189)", async () => {
    installNotification("granted")
    mockResolveServiceWorkerRegistration.mockResolvedValue({} as any)
    mockEnsurePushSubscription.mockResolvedValue(null)
    const onNotify = vi.fn()
    const { result } = renderHook(() => usePushPreferences({ onNotify }), { wrapper })

    await act(async () => {
      await result.current.enableNotifications()
    })

    expect(onNotify).toHaveBeenCalledWith(
      expect.objectContaining({
        text: "notifications:messages.subscriptionFailed",
        severity: "error",
      })
    )
  })

  it.each([
    ["denied", "notifications:messages.enableInSettings"],
    ["default", "notifications:messages.confirmPermission"],
  ] as const)(
    "reports a %s permission revoked while subscription was pending",
    async (permission, text) => {
      installNotification("granted")
      mockResolveServiceWorkerRegistration.mockResolvedValue({} as ServiceWorkerRegistration)
      mockEnsurePushSubscription.mockImplementation(async () => {
        ;(globalThis as any).Notification.permission = permission
        return null
      })
      const onNotify = vi.fn()
      const { result } = renderHook(() => usePushPreferences({ onNotify }), { wrapper })

      await act(async () => {
        await result.current.enableNotifications()
      })

      expect(onNotify).toHaveBeenCalledWith(expect.objectContaining({ text, severity: "info" }))
      expect(result.current.notificationsEnabled).toBe(false)
      expect(result.current.notificationPermission).toBe(permission)
    }
  )

  it("enableNotifications: subscription null + undecided permission asks for confirmation", async () => {
    installNotification("default")
    mockResolveServiceWorkerRegistration.mockResolvedValue({} as any)
    mockEnsurePushSubscription.mockResolvedValue(null)
    const onNotify = vi.fn()
    const { result } = renderHook(() => usePushPreferences({ onNotify }), { wrapper })

    await act(async () => {
      await result.current.enableNotifications()
    })

    expect(onNotify).toHaveBeenCalledWith(
      expect.objectContaining({
        text: "notifications:messages.confirmPermission",
        severity: "info",
      })
    )
  })

  it("does not await service-worker readiness when the native permission request rejects", async () => {
    const onNotify = vi.fn()
    const notification = {
      permission: "default" as NotificationPermission,
      requestPermission: vi.fn(async () => {
        throw new DOMException("Not allowed", "NotAllowedError")
      }),
    }
    vi.stubGlobal("Notification", notification)
    const { result } = renderHook(() => usePushPreferences({ onNotify }), { wrapper })

    await act(async () => {
      await result.current.enableNotifications()
    })

    expect(notification.requestPermission).toHaveBeenCalledOnce()
    expect(mockResolveServiceWorkerRegistration).not.toHaveBeenCalled()
    expect(onNotify).toHaveBeenCalledWith(
      expect.objectContaining({ text: "notifications:messages.enableFailed", severity: "error" })
    )
    expect(result.current.pushBusy).toBe(false)
    expect(result.current.notificationsEnabled).toBe(false)
  })

  it("enableNotifications: subscription present but permission not granted → enableInSettings (191-199)", async () => {
    installNotification("granted")
    mockResolveServiceWorkerRegistration.mockResolvedValue({} as any)
    mockEnsurePushSubscription.mockImplementation(async () => {
      ;(globalThis as any).Notification.permission = "denied"
      return { endpoint: "https://x" } as any
    })
    const onNotify = vi.fn()
    const { result } = renderHook(() => usePushPreferences({ onNotify }), { wrapper })

    await act(async () => {
      await result.current.enableNotifications()
    })

    expect(onNotify).toHaveBeenCalledWith(
      expect.objectContaining({
        text: "notifications:messages.enableInSettings",
        severity: "info",
      })
    )
  })

  it("enableNotifications: full success path → enabled + setPushConsent (200-205)", async () => {
    installNotification("granted")
    const registration = {} as ServiceWorkerRegistration
    mockResolveServiceWorkerRegistration.mockResolvedValue(registration)
    mockEnsurePushSubscription.mockResolvedValue({ endpoint: "https://x" } as any)
    mockGetPersistedTopics.mockReturnValue(["news", "events"])
    const onNotify = vi.fn()
    const { result } = renderHook(() => usePushPreferences({ onNotify }), { wrapper })

    await act(async () => {
      await result.current.enableNotifications()
    })

    // Enabling never chooses topics implicitly: the server keeps the
    // account's canonical preference, including an explicit opt-out.
    expect(mockEnsurePushSubscription).toHaveBeenCalledWith({
      registration,
      requestPermission: false,
      owner: "7",
      droppedEndpoint: undefined,
      connect: { timeoutMs: PUSH_SUBSCRIBE_TIMEOUT_MS, onRetry: expect.any(Function) },
    })
    expect(mockUpdatePushTopics).not.toHaveBeenCalled()
    expect(mockSetPushConsent).toHaveBeenCalledWith(true)
    expect(onNotify).toHaveBeenCalledWith(
      expect.objectContaining({ text: "notifications:messages.enabled", severity: "success" })
    )
    await waitFor(() => expect(result.current.notificationsEnabled).toBe(true))
  })

  it("enableNotifications: thrown error → enableFailed + logError (206-209)", async () => {
    installNotification("granted")
    mockResolveServiceWorkerRegistration.mockRejectedValue(new Error("boom"))
    const onNotify = vi.fn()
    const { result } = renderHook(() => usePushPreferences({ onNotify }), { wrapper })

    await act(async () => {
      await result.current.enableNotifications()
    })

    expect(mockLogError).toHaveBeenCalledWith("Failed to enable notifications", expect.anything())
    expect(onNotify).toHaveBeenCalledWith(
      expect.objectContaining({ text: "notifications:messages.enableFailed", severity: "error" })
    )
  })

  describe("connecting state while the browser registers with its push service", () => {
    const connectOptionsOf = () =>
      (mockEnsurePushSubscription.mock.calls[0]?.[0] as { connect: { onRetry: () => void } })
        .connect

    it("is connecting from the granted permission until the subscription is bound", async () => {
      installNotification("granted")
      mockResolveServiceWorkerRegistration.mockResolvedValue({} as any)
      let bind!: (subscription: unknown) => void
      mockEnsurePushSubscription.mockReturnValue(new Promise((resolve) => (bind = resolve)))
      const onNotify = vi.fn()
      const { result } = renderHook(() => usePushPreferences({ onNotify }), { wrapper })
      expect(result.current.pushConnectStatus).toBe("idle")

      let enabling!: Promise<void>
      act(() => {
        enabling = result.current.enableNotifications()
      })
      await waitFor(() => expect(result.current.pushConnectStatus).toBe("connecting"))
      // The switch stays on and busy; the status is what tells the user why.
      expect(result.current.notificationsEnabled).toBe(true)
      expect(result.current.pushBusy).toBe(true)

      act(() => connectOptionsOf().onRetry())
      expect(result.current.pushConnectStatus).toBe("retrying")
      expect(result.current.pushBusy).toBe(true)

      await act(async () => {
        bind({ endpoint: "https://x" })
        await enabling
      })
      expect(result.current.pushConnectStatus).toBe("idle")
      expect(result.current.pushBusy).toBe(false)
      expect(result.current.notificationsEnabled).toBe(true)
      expect(onNotify).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ text: "notifications:messages.enabled", severity: "success" })
      )
    })

    it("is not connecting while the browser's permission prompt is open", async () => {
      installNotification("default")
      let answer!: (permission: NotificationPermission) => void
      ;(Notification.requestPermission as ReturnType<typeof vi.fn>).mockReturnValue(
        new Promise((resolve) => (answer = resolve))
      )
      mockResolveServiceWorkerRegistration.mockResolvedValue({} as any)
      mockEnsurePushSubscription.mockResolvedValue({ endpoint: "https://x" } as any)
      const { result } = renderHook(() => usePushPreferences(), { wrapper })

      let enabling!: Promise<void>
      act(() => {
        enabling = result.current.enableNotifications()
      })
      expect(result.current.pushConnectStatus).toBe("idle")
      expect(result.current.pushBusy).toBe(true)

      // The prompt's answer also lands on the real Notification global.
      ;(Notification as any).permission = "granted"
      await act(async () => {
        answer("granted")
        await enabling
      })
      expect(mockEnsurePushSubscription).toHaveBeenCalledOnce()
      expect(result.current.pushConnectStatus).toBe("idle")
    })

    it("reports a timed out registration as a clear error and returns the switch to off", async () => {
      installNotification("granted")
      mockResolveServiceWorkerRegistration.mockResolvedValue({} as any)
      mockEnsurePushSubscription.mockRejectedValue(new PushSubscribeTimeoutError())
      const onNotify = vi.fn()
      const { result } = renderHook(() => usePushPreferences({ onNotify }), { wrapper })

      await act(async () => {
        await result.current.enableNotifications()
      })

      expect(onNotify).toHaveBeenCalledExactlyOnceWith({
        text: "notifications:messages.connectTimeout",
        severity: "error",
      })
      expect(mockLogError).toHaveBeenCalledWith(
        "Failed to enable notifications",
        expect.any(PushSubscribeTimeoutError)
      )
      expect(result.current.notificationsEnabled).toBe(false)
      expect(result.current.pushBusy).toBe(false)
      expect(result.current.pushConnectStatus).toBe("idle")
      expect(mockSetPushConsent).not.toHaveBeenCalled()
    })

    it("lets the user try again after a failed attempt", async () => {
      installNotification("granted")
      mockResolveServiceWorkerRegistration.mockResolvedValue({} as any)
      mockEnsurePushSubscription
        .mockRejectedValueOnce(new PushSubscribeTimeoutError())
        .mockResolvedValueOnce({ endpoint: "https://x" } as any)
      const onNotify = vi.fn()
      const { result } = renderHook(() => usePushPreferences({ onNotify }), { wrapper })

      await act(async () => {
        await result.current.enableNotifications()
      })
      expect(result.current.notificationsEnabled).toBe(false)
      await act(async () => {
        await result.current.enableNotifications()
      })

      expect(result.current.notificationsEnabled).toBe(true)
      expect(onNotify).toHaveBeenLastCalledWith(
        expect.objectContaining({ text: "notifications:messages.enabled", severity: "success" })
      )
    })

    it("reports an error from the permission prompt without ever connecting", async () => {
      installNotification("default")
      ;(Notification.requestPermission as ReturnType<typeof vi.fn>).mockRejectedValue(
        new Error("prompt blocked")
      )
      const onNotify = vi.fn()
      const { result } = renderHook(() => usePushPreferences({ onNotify }), { wrapper })

      await act(async () => {
        await result.current.enableNotifications()
      })

      expect(mockResolveServiceWorkerRegistration).not.toHaveBeenCalled()
      expect(mockEnsurePushSubscription).not.toHaveBeenCalled()
      expect(onNotify).toHaveBeenCalledExactlyOnceWith({
        text: "notifications:messages.enableFailed",
        severity: "error",
      })
      expect(result.current.notificationsEnabled).toBe(false)
      expect(result.current.pushBusy).toBe(false)
      expect(result.current.pushConnectStatus).toBe("idle")
    })

    it("returns to idle when the service worker cannot be registered", async () => {
      installNotification("granted")
      mockResolveServiceWorkerRegistration.mockResolvedValue(null)
      const { result } = renderHook(() => usePushPreferences(), { wrapper })

      await act(async () => {
        await result.current.enableNotifications()
      })

      expect(mockEnsurePushSubscription).not.toHaveBeenCalled()
      expect(result.current.notificationsEnabled).toBe(false)
      expect(result.current.pushConnectStatus).toBe("idle")
    })
  })

  it("sends topics toggled while disabled immediately without re-sending on enable", async () => {
    installNotification("granted")
    mockResolveServiceWorkerRegistration.mockResolvedValue({} as ServiceWorkerRegistration)
    mockEnsurePushSubscription.mockResolvedValue({ endpoint: "https://x" } as PushSubscription)
    const { result } = await renderReady()
    await waitFor(() => expect(result.current.pushInitializing).toBe(false))

    await act(async () => {
      await result.current.handleTopicToggle("news.published")(unusedEvent, false)
    })
    expect(mockUpdatePushTopics).toHaveBeenCalledOnce()
    expect(mockUpdatePushTopics).toHaveBeenCalledWith(
      ALL_TOPICS.filter((topic) => topic !== "news.published")
    )

    await act(async () => {
      await result.current.enableNotifications()
    })

    expect(mockEnsurePushSubscription).toHaveBeenCalledWith(
      expect.not.objectContaining({ topics: expect.anything() })
    )
    expect(mockUpdatePushTopics).toHaveBeenCalledOnce()
    expect(mockSetPushConsent).toHaveBeenCalledWith(true)
  })

  it("sends an all-off choice made while disabled immediately as an empty update", async () => {
    installNotification("granted")
    mockResolveServiceWorkerRegistration.mockResolvedValue({} as ServiceWorkerRegistration)
    mockEnsurePushSubscription.mockResolvedValue({ endpoint: "https://x" } as PushSubscription)
    const { result } = await renderReady()
    await waitFor(() => expect(result.current.pushInitializing).toBe(false))

    for (const topic of ALL_TOPICS) {
      await act(async () => {
        await result.current.handleTopicToggle(topic)(unusedEvent, false)
      })
    }
    expect(mockUpdatePushTopics).toHaveBeenLastCalledWith([])
    const callsBeforeEnable = mockUpdatePushTopics.mock.calls.length

    await act(async () => {
      await result.current.enableNotifications()
    })

    expect(mockUpdatePushTopics).toHaveBeenCalledTimes(callsBeforeEnable)
  })

  it("does not send a topic update when enabling notifications for a newly confirmed account", async () => {
    installNotification("granted")
    mockResolveServiceWorkerRegistration.mockResolvedValue({} as ServiceWorkerRegistration)
    mockEnsurePushSubscription.mockResolvedValue({ endpoint: "https://x" } as PushSubscription)
    const { result } = await renderReady()
    await waitFor(() => expect(result.current.pushInitializing).toBe(false))
    await act(async () => {
      await result.current.handleTopicToggle("news.published")(unusedEvent, false)
    })
    expect(mockUpdatePushTopics).toHaveBeenCalledOnce()
    expect(mockUpdatePushTopics).toHaveBeenCalledWith(
      ALL_TOPICS.filter((topic) => topic !== "news.published")
    )
    mockUpdatePushTopics.mockClear()

    act(() => {
      setIdentity(8)
    })
    await waitFor(() => expect(mockGetExistingPushSubscription).toHaveBeenCalledTimes(2))
    await act(async () => {
      await result.current.enableNotifications()
    })

    expect(mockEnsurePushSubscription).toHaveBeenCalledOnce()
    expect(mockUpdatePushTopics).not.toHaveBeenCalled()
  })

  it("does not grant push consent when subscription persistence fails", async () => {
    installNotification("granted")
    mockResolveServiceWorkerRegistration.mockResolvedValue({} as any)
    mockEnsurePushSubscription.mockRejectedValue(new Error("persistence failed"))
    const onNotify = vi.fn()
    const { result } = renderHook(() => usePushPreferences({ onNotify }), { wrapper })

    await act(async () => {
      await result.current.enableNotifications()
    })

    expect(mockSetPushConsent).not.toHaveBeenCalledWith(true)
    expect(onNotify).toHaveBeenCalledWith(
      expect.objectContaining({ text: "notifications:messages.enableFailed", severity: "error" })
    )
  })

  // ---- disableNotifications branches (lines 218-276) ----

  it("disableNotifications: unsupported → clears state without notify (222-227)", async () => {
    mockIsPushSupported.mockReturnValue(false)
    const onNotify = vi.fn()
    const { result } = renderHook(() => usePushPreferences({ onNotify }), { wrapper })

    await act(async () => {
      await result.current.disableNotifications()
    })

    expect(mockSetPushConsent).toHaveBeenCalledWith(false, { explicit: true })
    expect(onNotify).not.toHaveBeenCalled()
  })

  it("disableNotifications: no SW registration → workerUnavailable (231-235)", async () => {
    mockIsPushSupported.mockReturnValue(true)
    mockResolveServiceWorkerRegistration.mockResolvedValue(null)
    const onNotify = vi.fn()
    const { result } = renderHook(() => usePushPreferences({ onNotify }), { wrapper })

    await act(async () => {
      await result.current.disableNotifications()
    })

    expect(onNotify).toHaveBeenCalledWith(
      expect.objectContaining({
        text: "notifications:messages.workerUnavailable",
        severity: "warning",
      })
    )
  })

  it("disableNotifications: no active subscription → disabled success (238-244)", async () => {
    mockIsPushSupported.mockReturnValue(true)
    mockResolveServiceWorkerRegistration.mockResolvedValue({
      pushManager: { getSubscription: vi.fn(async () => null) },
    } as any)
    const onNotify = vi.fn()
    const { result } = await renderReady({ onNotify })

    await act(async () => {
      await result.current.disableNotifications()
    })

    expect(mockSetPushConsent).toHaveBeenCalledWith(false, { explicit: true })
    expect(onNotify).toHaveBeenCalledWith(
      expect.objectContaining({ text: "notifications:messages.disabled", severity: "success" })
    )
    // Disabling refreshes the server-backed push state.
    await waitFor(() => expect(mockFetchPushTopics).toHaveBeenCalledTimes(2))
  })

  it("disableNotifications: unsubscribe + delete success → disabled (245-266)", async () => {
    mockIsPushSupported.mockReturnValue(true)
    const sub = {
      endpoint: "https://endpoint",
      unsubscribe: vi.fn(async () => true),
    }
    mockResolveServiceWorkerRegistration.mockResolvedValue({
      pushManager: { getSubscription: vi.fn(async () => sub) },
    } as any)
    mockDeleteSubscription.mockResolvedValue(undefined)
    const onNotify = vi.fn()
    const { result } = await renderReady({ onNotify })

    await act(async () => {
      await result.current.disableNotifications()
    })

    expect(mockDeleteSubscription).toHaveBeenCalledWith("https://endpoint")
    expect(onNotify).toHaveBeenCalledWith(
      expect.objectContaining({ text: "notifications:messages.disabled", severity: "success" })
    )
    await waitFor(() => expect(mockFetchPushTopics).toHaveBeenCalledTimes(2))
  })

  it("disableNotifications: an endpoint-free subscription warns when unsubscribe returns false", async () => {
    const sub = {
      endpoint: "",
      unsubscribe: vi.fn(async () => false),
    }
    mockGetExistingPushSubscription.mockResolvedValue(sub)
    mockResolveServiceWorkerRegistration.mockResolvedValue({
      pushManager: { getSubscription: vi.fn(async () => sub) },
    } as any)
    const onNotify = vi.fn()
    const { result } = renderHook(() => usePushPreferences({ onNotify }), { wrapper })
    await waitFor(() => expect(result.current.notificationsEnabled).toBe(true))
    await waitFor(() => expect(result.current.pushInitializing).toBe(false))

    await act(async () => {
      await result.current.disableNotifications()
    })

    expect(mockDeleteSubscription).not.toHaveBeenCalled()
    expect(result.current.notificationsEnabled).toBe(true)
    expect(mockSetPushConsent).not.toHaveBeenCalledWith(false, { explicit: true })
    expect(onNotify).toHaveBeenCalledWith(
      expect.objectContaining({
        text: "notifications:messages.disableFailed",
        severity: "warning",
      })
    )
  })

  it("disableNotifications: an endpoint-free subscription warns and stays enabled when unsubscribe throws", async () => {
    const sub = {
      endpoint: "",
      unsubscribe: vi.fn(async () => {
        throw new Error("unsub fail")
      }),
    }
    mockGetExistingPushSubscription.mockResolvedValue(sub)
    mockResolveServiceWorkerRegistration.mockResolvedValue({
      pushManager: { getSubscription: vi.fn(async () => sub) },
    } as unknown as ServiceWorkerRegistration)
    const onNotify = vi.fn()
    const { result } = renderHook(() => usePushPreferences({ onNotify }), { wrapper })
    await waitFor(() => expect(result.current.notificationsEnabled).toBe(true))
    await waitFor(() => expect(result.current.pushInitializing).toBe(false))

    await act(async () => {
      await result.current.disableNotifications()
    })

    expect(mockLogError).toHaveBeenCalledWith("Failed to unsubscribe push", expect.anything())
    expect(mockDeleteSubscription).not.toHaveBeenCalled()
    expect(result.current.notificationsEnabled).toBe(true)
    expect(mockSetPushConsent).not.toHaveBeenCalledWith(false, { explicit: true })
    expect(onNotify).toHaveBeenCalledWith(
      expect.objectContaining({
        text: "notifications:messages.disableFailed",
        severity: "warning",
      })
    )
  })

  it("disableNotifications: an endpoint-free subscription disables cleanly when unsubscribe returns true", async () => {
    const sub = {
      endpoint: "",
      unsubscribe: vi.fn(async () => true),
    }
    mockResolveServiceWorkerRegistration.mockResolvedValue({
      pushManager: { getSubscription: vi.fn(async () => sub) },
    } as unknown as ServiceWorkerRegistration)
    const onNotify = vi.fn()
    const { result } = renderHook(() => usePushPreferences({ onNotify }), { wrapper })

    await act(async () => {
      await result.current.disableNotifications()
    })

    expect(mockDeleteSubscription).not.toHaveBeenCalled()
    expect(onNotify).toHaveBeenCalledWith(
      expect.objectContaining({ text: "notifications:messages.disabled", severity: "success" })
    )
  })

  it("disableNotifications: unsubscribe throws + delete throws → disableFailed + logging (250-271)", async () => {
    mockIsPushSupported.mockReturnValue(true)
    const sub = {
      endpoint: "https://endpoint",
      unsubscribe: vi.fn(async () => {
        throw new Error("unsub fail")
      }),
    }
    mockGetExistingPushSubscription.mockResolvedValue(sub)
    mockResolveServiceWorkerRegistration.mockResolvedValue({
      pushManager: { getSubscription: vi.fn(async () => sub) },
    } as unknown as ServiceWorkerRegistration)
    mockDeleteSubscription.mockRejectedValue(new Error("delete fail"))
    const onNotify = vi.fn()
    const { result } = renderHook(() => usePushPreferences({ onNotify }), { wrapper })
    await waitFor(() => expect(result.current.notificationsEnabled).toBe(true))
    await waitFor(() => expect(result.current.pushInitializing).toBe(false))

    await act(async () => {
      await result.current.disableNotifications()
    })

    expect(mockLogError).toHaveBeenCalledWith("Failed to unsubscribe push", expect.anything())
    expect(mockLogWarning).toHaveBeenCalledWith(
      "Failed to delete push subscription on server",
      expect.anything()
    )
    expect(result.current.notificationsEnabled).toBe(true)
    expect(mockSetPushConsent).not.toHaveBeenCalledWith(false, { explicit: true })
    // unsubscribed=false and delete failed -> disableFailed warning
    expect(onNotify).toHaveBeenCalledWith(
      expect.objectContaining({
        text: "notifications:messages.disableFailed",
        severity: "warning",
      })
    )
  })

  it("keeps push enabled and consent intact when unsubscribe returns false and server deletion fails", async () => {
    const sub = {
      endpoint: "https://endpoint",
      unsubscribe: vi.fn(async () => false),
    }
    mockGetExistingPushSubscription.mockResolvedValue(sub)
    mockResolveServiceWorkerRegistration.mockResolvedValue({
      pushManager: { getSubscription: vi.fn(async () => sub) },
    } as unknown as ServiceWorkerRegistration)
    mockDeleteSubscription.mockRejectedValue(new Error("delete fail"))
    const onNotify = vi.fn()
    const { result } = await renderReady({ onNotify })
    await waitFor(() => expect(result.current.notificationsEnabled).toBe(true))
    await waitFor(() => expect(result.current.pushInitializing).toBe(false))

    await act(async () => {
      await result.current.disableNotifications()
    })

    expect(result.current.notificationsEnabled).toBe(true)
    expect(mockSetPushConsent).not.toHaveBeenCalledWith(false, { explicit: true })
    expect(onNotify).toHaveBeenCalledWith({
      text: "notifications:messages.disableFailed",
      severity: "warning",
    })
  })

  it("disableNotifications: outer error → disableFailed + logError (267-271)", async () => {
    mockIsPushSupported.mockReturnValue(true)
    mockResolveServiceWorkerRegistration.mockRejectedValue(new Error("sw boom"))
    const onNotify = vi.fn()
    const { result } = renderHook(() => usePushPreferences({ onNotify }), { wrapper })

    await act(async () => {
      await result.current.disableNotifications()
    })

    expect(mockLogError).toHaveBeenCalledWith("Failed to disable notifications", expect.anything())
    expect(onNotify).toHaveBeenCalledWith(
      expect.objectContaining({ text: "notifications:messages.disableFailed", severity: "error" })
    )
  })

  // ---- handleTopicToggle branches (lines 289-332) ----

  it("handleTopicToggle: saves immediately without a subscription while disabled", async () => {
    const onNotify = vi.fn()
    const { result } = await renderReady({ onNotify })
    await waitFor(() => expect(result.current.pushInitializing).toBe(false))

    await act(async () => {
      await result.current.handleTopicToggle("news.published")(unusedEvent, false)
    })

    expect(result.current.topicState["news.published"]).toBe(false)
    expect(mockUpdatePushTopics).toHaveBeenCalledOnce()
    expect(mockUpdatePushTopics).toHaveBeenCalledWith(
      ALL_TOPICS.filter((topic) => topic !== "news.published")
    )
    expect(onNotify).toHaveBeenCalledWith(
      expect.objectContaining({
        text: "notifications:messages.topicDisabled:notifications:topics.newsPublished",
        severity: "success",
      })
    )
    expect(mockEnsurePushSubscription).not.toHaveBeenCalled()
  })

  it("handleTopicToggle: failed save while disabled reverts topic and reports error", async () => {
    const onNotify = vi.fn()
    const { result } = await renderReady({ onNotify })
    await waitFor(() => expect(result.current.pushInitializing).toBe(false))

    mockUpdatePushTopics.mockRejectedValueOnce(new Error("patch boom"))
    await act(async () => {
      await result.current.handleTopicToggle("news.published")(unusedEvent, false)
    })

    expect(mockUpdatePushTopics).toHaveBeenCalledWith(
      ALL_TOPICS.filter((topic) => topic !== "news.published")
    )
    expect(result.current.topicState["news.published"]).toBe(true)
    expect(onNotify).toHaveBeenCalledWith(
      expect.objectContaining({ text: "notifications:messages.updateFailed", severity: "error" })
    )
    expect(mockLogError).toHaveBeenCalledWith("Failed to update topics", expect.anything())
  })

  it("handleTopicToggle: serializes two quick toggles while disabled", async () => {
    const { result } = await renderReady()
    await waitFor(() => expect(result.current.pushInitializing).toBe(false))

    let resolveFirst: (() => void) | undefined
    let resolveSecond: (() => void) | undefined
    const firstWrite = new Promise<undefined>((resolve) => {
      resolveFirst = () => resolve(undefined)
    })
    const secondWrite = new Promise<undefined>((resolve) => {
      resolveSecond = () => resolve(undefined)
    })
    mockUpdatePushTopics
      .mockImplementationOnce(() => firstWrite)
      .mockImplementationOnce(() => secondWrite)

    let firstToggle!: Promise<void>
    let secondToggle!: Promise<void>
    try {
      act(() => {
        firstToggle = result.current.handleTopicToggle("news.published")(unusedEvent, false)
      })
      await waitFor(() => expect(mockUpdatePushTopics).toHaveBeenCalledTimes(1))
      expect(mockUpdatePushTopics).toHaveBeenNthCalledWith(
        1,
        ALL_TOPICS.filter((topic) => topic !== "news.published")
      )

      act(() => {
        secondToggle = result.current.handleTopicToggle("schedule.changed")(unusedEvent, false)
      })
      await act(async () => {
        await Promise.resolve()
        await Promise.resolve()
      })
      expect(mockUpdatePushTopics).toHaveBeenCalledTimes(1)

      await act(async () => {
        resolveFirst?.()
        await firstToggle
      })
      await waitFor(() => expect(mockUpdatePushTopics).toHaveBeenCalledTimes(2))
      expect(mockUpdatePushTopics).toHaveBeenNthCalledWith(
        2,
        ALL_TOPICS.filter((topic) => topic !== "news.published" && topic !== "schedule.changed")
      )

      await act(async () => {
        resolveSecond?.()
        await secondToggle
      })
      expect(result.current.topicState).toEqual(
        topicStateOf(
          ALL_TOPICS.filter((topic) => topic !== "news.published" && topic !== "schedule.changed")
        )
      )
    } finally {
      resolveFirst?.()
      resolveSecond?.()
    }
  })

  it("handleTopicToggle: rolls back both topics when two quick toggles both fail", async () => {
    mockFetchPushTopics.mockImplementation(async () => serverTopics(true, [...ALL_TOPICS]))
    mockUpdatePushTopics
      .mockRejectedValueOnce(new Error("first patch failed"))
      .mockRejectedValueOnce(new Error("second patch failed"))
    const { result } = renderHook(() => usePushPreferences(), { wrapper })
    await waitFor(() => expect(result.current.topicsReady).toBe(true))
    await waitFor(() => expect(result.current.pushInitializing).toBe(false))
    await waitFor(() => expect(result.current.topicsFetching).toBe(false))
    expect(mockFetchPushTopics).toHaveBeenCalledTimes(1)

    let firstToggle!: Promise<void>
    let secondToggle!: Promise<void>
    act(() => {
      firstToggle = result.current.handleTopicToggle("news.published")(unusedEvent, false)
      secondToggle = result.current.handleTopicToggle("events.published")(unusedEvent, false)
    })
    await act(async () => {
      await Promise.all([firstToggle, secondToggle])
    })
    await waitFor(() => expect(result.current.pushBusy).toBe(false))
    await waitFor(() => expect(mockFetchPushTopics).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(result.current.topicsFetching).toBe(false))

    expect(result.current.topicState).toEqual(topicStateOf(ALL_TOPICS))

    mockUpdatePushTopics.mockResolvedValueOnce(undefined)
    await act(async () => {
      await result.current.handleTopicToggle("system.release")(unusedEvent, false)
    })

    expect(mockUpdatePushTopics).toHaveBeenLastCalledWith([
      "news.published",
      "schedule.changed",
      "events.published",
      "chat.message.created",
    ])
  })

  it("handleTopicToggle: keeps a succeeded toggle and rolls back only the failed one in two quick toggles", async () => {
    const afterFirstWrite = ALL_TOPICS.filter((topic) => topic !== "news.published")
    mockFetchPushTopics
      .mockResolvedValueOnce(serverTopics(true, [...ALL_TOPICS]))
      .mockResolvedValue(serverTopics(true, afterFirstWrite))
    let resolveFirst: (() => void) | undefined
    let rejectSecond: ((reason: unknown) => void) | undefined
    const firstWrite = new Promise<undefined>((resolve) => {
      resolveFirst = () => resolve(undefined)
    })
    const secondWrite = new Promise<undefined>((_resolve, reject) => {
      rejectSecond = reject
    })
    mockUpdatePushTopics.mockReturnValueOnce(firstWrite).mockReturnValueOnce(secondWrite)
    const { result } = renderHook(() => usePushPreferences(), { wrapper })
    await waitFor(() => expect(result.current.topicsReady).toBe(true))
    await waitFor(() => expect(result.current.pushInitializing).toBe(false))
    await waitFor(() => expect(result.current.topicsFetching).toBe(false))

    let firstToggle!: Promise<void>
    let secondToggle!: Promise<void>
    act(() => {
      firstToggle = result.current.handleTopicToggle("news.published")(unusedEvent, false)
      secondToggle = result.current.handleTopicToggle("events.published")(unusedEvent, false)
    })
    await waitFor(() => expect(mockUpdatePushTopics).toHaveBeenCalledTimes(1))

    await act(async () => {
      resolveFirst?.()
      await firstToggle
    })
    await waitFor(() => expect(mockUpdatePushTopics).toHaveBeenCalledTimes(2))

    await act(async () => {
      rejectSecond?.(new Error("second patch failed"))
      await secondToggle
    })
    await waitFor(() => expect(result.current.pushBusy).toBe(false))
    expect(result.current.topicState).toEqual(topicStateOf(afterFirstWrite))

    await waitFor(() => expect(mockFetchPushTopics).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(result.current.topicsFetching).toBe(false))
    expect(result.current.topicState).toEqual(topicStateOf(afterFirstWrite))
  })

  const enableWith = async (
    result: { current: ReturnType<typeof usePushPreferences> },
    endpoint = "https://x"
  ) => {
    installNotification("granted")
    mockResolveServiceWorkerRegistration.mockResolvedValue({} as any)
    mockEnsurePushSubscription.mockResolvedValue({ endpoint } as any)
    await waitFor(() => expect(result.current.pushInitializing).toBe(false))
    await act(async () => {
      await result.current.enableNotifications()
    })
    await waitFor(() => expect(result.current.notificationsEnabled).toBe(true))
  }

  it("handleTopicToggle: enabled success → explicit PATCH + label notification (316-328)", async () => {
    mockFetchPushTopics.mockResolvedValue(serverTopics(false))
    const onNotify = vi.fn()
    const { result } = await renderReady({ onNotify })
    await enableWith(result, "https://endpoint")
    await waitFor(() => expect(mockFetchPushTopics).toHaveBeenCalledTimes(2))
    onNotify.mockClear()

    await act(async () => {
      await result.current.handleTopicToggle("news.published")({} as any, false)
    })

    expect(mockUpdatePushTopics).toHaveBeenCalledWith(
      ALL_TOPICS.filter((topic) => topic !== "news.published")
    )
    expect(mockEnsurePushSubscription).toHaveBeenCalledOnce()
    expect(onNotify).toHaveBeenCalledWith(
      expect.objectContaining({
        text: "notifications:messages.topicDisabled:notifications:topics.newsPublished",
        severity: "success",
      })
    )
    // The server copy is refreshed after an explicit update.
    await waitFor(() => expect(mockFetchPushTopics).toHaveBeenCalledTimes(3))

    onNotify.mockClear()
    await act(async () => {
      await result.current.handleTopicToggle("news.published")({} as any, true)
    })

    expect(mockUpdatePushTopics).toHaveBeenLastCalledWith([...ALL_TOPICS])
    expect(onNotify).toHaveBeenCalledWith(
      expect.objectContaining({
        text: "notifications:messages.topicEnabled:notifications:topics.newsPublished",
        severity: "success",
      })
    )
  })

  it("handleTopicToggle: turning every topic off sends an explicit empty PATCH", async () => {
    const { result } = await renderReady()
    await enableWith(result)

    for (const topic of ALL_TOPICS) {
      await act(async () => {
        await result.current.handleTopicToggle(topic)({} as any, false)
      })
    }

    expect(mockUpdatePushTopics).toHaveBeenLastCalledWith([])
    expect(mockEnsurePushSubscription).toHaveBeenCalledOnce()
  })

  it("handleTopicToggle: ignores toggles while another push operation is running", async () => {
    installNotification("granted")
    mockResolveServiceWorkerRegistration.mockResolvedValue({} as any)
    mockEnsurePushSubscription.mockReturnValue(never())
    const { result } = renderHook(() => usePushPreferences(), { wrapper })
    await waitFor(() => expect(result.current.pushInitializing).toBe(false))

    act(() => {
      void result.current.enableNotifications()
    })
    await waitFor(() => expect(result.current.pushBusy).toBe(true))
    await act(async () => {
      await result.current.handleTopicToggle("news.published")({} as any, false)
    })

    expect(result.current.topicState["news.published"]).toBe(true)
    expect(mockUpdatePushTopics).not.toHaveBeenCalled()
  })

  it("handleTopicToggle: enabled, PATCH throws → updateFailed + revert + logError (329-332)", async () => {
    const onNotify = vi.fn()
    const { result } = await renderReady({ onNotify })
    await enableWith(result)
    onNotify.mockClear()

    mockUpdatePushTopics.mockRejectedValue(new Error("patch boom"))
    await act(async () => {
      await result.current.handleTopicToggle("news.published")({} as any, false)
    })

    expect(mockLogError).toHaveBeenCalledWith("Failed to update topics", expect.anything())
    expect(onNotify).toHaveBeenCalledWith(
      expect.objectContaining({ text: "notifications:messages.updateFailed", severity: "error" })
    )
    expect(result.current.topicState["news.published"]).toBe(true)
    expect(result.current.pushBusy).toBe(false)
  })

  // ---- server topic hydration (ADR-041) ----

  it.each([
    ["an explicit topic list", serverTopics(true, ["news.published"]), ["news.published"]],
    ["an explicit opt-out of every topic", serverTopics(true, []), []],
    ["no stored preference (default all on)", serverTopics(false, ["news.published"]), ALL_TOPICS],
  ] as const)("hydrates topic state from %s", async (_label, response, expected) => {
    mockFetchPushTopics.mockResolvedValue(response)
    const { result } = renderHook(() => usePushPreferences(), { wrapper })

    await waitFor(() => expect(result.current.topicState).toEqual(topicStateOf(expected)))
    expect(mockSetPersistedTopics).toHaveBeenCalledWith(
      response.has_preferences ? response.topics : null,
      { userId: "7" }
    )
  })

  it("keeps a newer topic choice when a refetch started before the write answers late", async () => {
    mockFetchPushTopics.mockResolvedValue(
      serverTopics(true, ["news.published", "events.published", "system.release"])
    )
    const { result } = renderHook(() => usePushPreferences(), { wrapper })
    await waitFor(() => expect(result.current.topicsReady).toBe(true))
    await enableWith(result, "https://endpoint")

    const refetches: Array<(value: PushTopicsResponse) => void> = []
    mockFetchPushTopics.mockImplementation(
      () => new Promise<PushTopicsResponse>((resolve) => refetches.push(resolve))
    )
    await act(async () => {
      await result.current.handleTopicToggle("news.published")({} as any, false)
    })
    await waitFor(() => expect(refetches.length).toBeGreaterThan(0))

    // The refetch answers with the server state from before the next write.
    let eventsWrite!: Promise<void>
    act(() => {
      eventsWrite = result.current.handleTopicToggle("events.published")({} as any, false)
    })
    await act(async () => {
      refetches[0]?.(serverTopics(true, ["events.published", "system.release"]))
      await eventsWrite
    })
    expect(result.current.topicState["events.published"]).toBe(false)

    await act(async () => {
      await result.current.handleTopicToggle("system.release")({} as any, false)
    })
    expect(mockUpdatePushTopics).toHaveBeenLastCalledWith([])
    expect(result.current.topicState).toEqual(topicStateOf([]))
  })

  it("aborts and ignores a cancelled topics fetch that resolves after a newer fetch", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    client.setQueryData(["notifications", "push-topics", "7"], serverTopics(false), {
      updatedAt: 1,
    })
    const localWrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client }, children)

    const signals: unknown[] = []
    let resolveFirst: ((value: PushTopicsResponse) => void) | undefined
    let resolveSecond: ((value: PushTopicsResponse) => void) | undefined
    const firstFetch = new Promise<PushTopicsResponse>((resolve) => {
      resolveFirst = resolve
    })
    const secondFetch = new Promise<PushTopicsResponse>((resolve) => {
      resolveSecond = resolve
    })
    mockFetchPushTopics
      .mockImplementationOnce((signal?: unknown) => {
        signals.push(signal)
        return firstFetch
      })
      .mockImplementationOnce((signal?: unknown) => {
        signals.push(signal)
        return secondFetch
      })

    const { result } = renderHook(() => usePushPreferences(), { wrapper: localWrapper })
    await waitFor(() => expect(result.current.topicsReady).toBe(true))
    await waitFor(() => expect(result.current.pushInitializing).toBe(false))
    await waitFor(() => expect(mockFetchPushTopics).toHaveBeenCalledTimes(1))

    let toggle!: Promise<void>
    act(() => {
      toggle = result.current.handleTopicToggle("news.published")(unusedEvent, false)
    })
    await act(async () => {
      await toggle
    })
    await waitFor(() => expect(mockFetchPushTopics).toHaveBeenCalledTimes(2))

    const updatedTopics = [
      "schedule.changed",
      "events.published",
      "chat.message.created",
      "system.release",
    ]
    await act(async () => {
      resolveSecond?.(serverTopics(true, updatedTopics))
      await secondFetch
    })
    await waitFor(() => expect(result.current.topicsFetching).toBe(false))
    expect(mockSetPersistedTopics).toHaveBeenCalledWith(updatedTopics, { userId: "7" })

    mockSetPersistedTopics.mockClear()
    await act(async () => {
      resolveFirst?.(serverTopics(false))
      await firstFetch
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(mockSetPersistedTopics).not.toHaveBeenCalled()
    const firstSignal = signals[0]
    expect(firstSignal).toBeInstanceOf(AbortSignal)
    if (firstSignal instanceof AbortSignal) {
      expect(firstSignal.aborted).toBe(true)
    }
  })

  it("queues a topic choice made during an in-flight write and sends the latest state last", async () => {
    mockFetchPushTopics.mockResolvedValue(
      serverTopics(true, ["news.published", "events.published", "system.release"])
    )
    const { result } = renderHook(() => usePushPreferences(), { wrapper })
    await waitFor(() => expect(result.current.topicsReady).toBe(true))
    await enableWith(result, "https://endpoint")

    let finishFirstWrite: () => void = () => undefined
    mockUpdatePushTopics.mockImplementationOnce(
      () =>
        new Promise<undefined>((resolve) => {
          finishFirstWrite = () => resolve(undefined)
        })
    )
    let newsWrite!: Promise<void>
    let eventsWrite!: Promise<void>
    act(() => {
      newsWrite = result.current.handleTopicToggle("news.published")({} as any, false)
    })
    await waitFor(() => expect(mockUpdatePushTopics).toHaveBeenCalledTimes(1))
    act(() => {
      eventsWrite = result.current.handleTopicToggle("events.published")({} as any, false)
    })
    expect(mockUpdatePushTopics).toHaveBeenCalledTimes(1)

    await act(async () => {
      finishFirstWrite()
      await newsWrite
      await eventsWrite
    })
    expect(mockUpdatePushTopics.mock.calls.map((call) => call[0])).toEqual([
      ["events.published", "system.release"],
      ["system.release"],
    ])
    expect(result.current.topicState).toEqual(topicStateOf(["system.release"]))
    expect(result.current.pushBusy).toBe(false)
  })

  it("keeps a newer topic choice when an earlier queued write fails", async () => {
    mockFetchPushTopics.mockResolvedValue(
      serverTopics(true, ["news.published", "events.published", "system.release"])
    )
    const onNotify = vi.fn()
    const { result } = renderHook(() => usePushPreferences({ onNotify }), { wrapper })
    await waitFor(() => expect(result.current.topicsReady).toBe(true))
    await enableWith(result, "https://endpoint")

    let failFirstWrite: () => void = () => undefined
    mockUpdatePushTopics.mockImplementationOnce(
      () =>
        new Promise<undefined>((_resolve, reject) => {
          failFirstWrite = () => reject(new Error("first write failed"))
        })
    )
    let newsWrite!: Promise<void>
    let eventsWrite!: Promise<void>
    act(() => {
      newsWrite = result.current.handleTopicToggle("news.published")({} as any, false)
    })
    await waitFor(() => expect(mockUpdatePushTopics).toHaveBeenCalledTimes(1))
    act(() => {
      eventsWrite = result.current.handleTopicToggle("events.published")({} as any, false)
    })

    await act(async () => {
      failFirstWrite()
      await newsWrite
      await eventsWrite
    })
    expect(mockUpdatePushTopics.mock.calls.map((call) => call[0])).toEqual([
      ["events.published", "system.release"],
      ["system.release"],
    ])
    expect(result.current.topicState).toEqual(topicStateOf(["system.release"]))
    expect(onNotify).toHaveBeenCalledWith(
      expect.objectContaining({ text: "notifications:messages.updateFailed", severity: "error" })
    )
    expect(result.current.pushBusy).toBe(false)
  })

  it("refreshes saved topics once after two queued writes succeed", async () => {
    mockFetchPushTopics.mockResolvedValue(
      serverTopics(true, ["news.published", "events.published", "system.release"])
    )
    const client = new QueryClient({
      defaultOptions: {
        queries: { retry: false, gcTime: 0 },
        mutations: { retry: false },
      },
    })
    const invalidateSpy = vi.spyOn(client, "invalidateQueries")
    const localWrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client }, children)
    let resolveFirst: (() => void) | undefined
    let resolveSecond: (() => void) | undefined
    const firstWrite = new Promise<undefined>((resolve) => {
      resolveFirst = () => resolve(undefined)
    })
    const secondWrite = new Promise<undefined>((resolve) => {
      resolveSecond = () => resolve(undefined)
    })
    mockUpdatePushTopics
      .mockImplementationOnce(() => firstWrite)
      .mockImplementationOnce(() => secondWrite)

    try {
      const { result } = renderHook(() => usePushPreferences(), { wrapper: localWrapper })
      await waitFor(() => expect(result.current.topicsReady).toBe(true))
      await waitFor(() => expect(result.current.pushInitializing).toBe(false))
      await waitFor(() => expect(result.current.topicsFetching).toBe(false))
      invalidateSpy.mockClear()

      let newsWrite!: Promise<void>
      let eventsWrite!: Promise<void>
      act(() => {
        newsWrite = result.current.handleTopicToggle("news.published")(unusedEvent, false)
      })
      await waitFor(() => expect(mockUpdatePushTopics).toHaveBeenCalledTimes(1))

      act(() => {
        eventsWrite = result.current.handleTopicToggle("events.published")(unusedEvent, false)
      })
      expect(mockUpdatePushTopics).toHaveBeenCalledTimes(1)

      await act(async () => {
        resolveFirst?.()
        await newsWrite
      })
      await waitFor(() => expect(mockUpdatePushTopics).toHaveBeenCalledTimes(2))
      expect(invalidateSpy).not.toHaveBeenCalled()

      await act(async () => {
        resolveSecond?.()
        await eventsWrite
      })
      expect(invalidateSpy).toHaveBeenCalledOnce()
    } finally {
      resolveFirst?.()
      resolveSecond?.()
      invalidateSpy.mockRestore()
    }
  })

  it("refreshes saved topics once after the last write when an earlier queued write fails", async () => {
    mockFetchPushTopics.mockResolvedValue(
      serverTopics(true, ["news.published", "events.published", "system.release"])
    )
    const client = new QueryClient({
      defaultOptions: {
        queries: { retry: false, gcTime: 0 },
        mutations: { retry: false },
      },
    })
    const invalidateSpy = vi.spyOn(client, "invalidateQueries")
    const localWrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client }, children)
    let rejectFirst: ((reason: Error) => void) | undefined
    let resolveSecond: (() => void) | undefined
    const firstWrite = new Promise<undefined>((_resolve, reject) => {
      rejectFirst = reject
    })
    const secondWrite = new Promise<undefined>((resolve) => {
      resolveSecond = () => resolve(undefined)
    })
    mockUpdatePushTopics
      .mockImplementationOnce(() => firstWrite)
      .mockImplementationOnce(() => secondWrite)

    try {
      const { result } = renderHook(() => usePushPreferences(), { wrapper: localWrapper })
      await waitFor(() => expect(result.current.topicsReady).toBe(true))
      await waitFor(() => expect(result.current.pushInitializing).toBe(false))
      await waitFor(() => expect(result.current.topicsFetching).toBe(false))
      invalidateSpy.mockClear()

      let newsWrite!: Promise<void>
      let eventsWrite!: Promise<void>
      act(() => {
        newsWrite = result.current.handleTopicToggle("news.published")(unusedEvent, false)
      })
      await waitFor(() => expect(mockUpdatePushTopics).toHaveBeenCalledTimes(1))

      act(() => {
        eventsWrite = result.current.handleTopicToggle("events.published")(unusedEvent, false)
      })
      expect(mockUpdatePushTopics).toHaveBeenCalledTimes(1)

      await act(async () => {
        rejectFirst?.(new Error("first write failed"))
        await newsWrite
      })
      await waitFor(() => expect(mockUpdatePushTopics).toHaveBeenCalledTimes(2))
      expect(invalidateSpy).not.toHaveBeenCalled()

      await act(async () => {
        resolveSecond?.()
        await eventsWrite
      })
      expect(invalidateSpy).toHaveBeenCalledOnce()
    } finally {
      resolveSecond?.()
      invalidateSpy.mockRestore()
    }
  })

  it("lets the server response override the cached placeholder", async () => {
    let resolveTopics!: (value: PushTopicsResponse) => void
    mockFetchPushTopics.mockReturnValue(
      new Promise<PushTopicsResponse>((resolve) => {
        resolveTopics = resolve
      })
    )
    mockGetPersistedTopics.mockReturnValue(["news.published"])
    const { result } = renderHook(() => usePushPreferences(), { wrapper })

    expect(result.current.topicState).toEqual(topicStateOf(["news.published"]))
    expect(mockGetPersistedTopics).toHaveBeenCalledWith({ userId: "7" })

    await act(async () => {
      resolveTopics(serverTopics(false))
    })

    await waitFor(() => expect(result.current.topicState).toEqual(topicStateOf(ALL_TOPICS)))
  })

  it.each([
    ["an SSR stub", "ssr-stub", false],
    ["an encrypted-cache placeholder", "-1", false],
    ["a loading real user", 7, true],
    ["a signed-out user", null, false],
  ] as const)("does not fetch server topics for %s", async (_label, id, loading) => {
    setIdentity(id, loading)
    const { result } = renderHook(() => usePushPreferences(), { wrapper })

    await waitFor(() => expect(result.current.pushInitializing).toBe(false))
    expect(mockFetchPushTopics).not.toHaveBeenCalled()
    expect(result.current.topicState).toEqual(topicStateOf(ALL_TOPICS))
  })

  it("fetches server topics even when push is unsupported", async () => {
    mockIsPushSupported.mockReturnValue(false)
    mockFetchPushTopics.mockResolvedValue(serverTopics(true, ["events.published"]))
    const { result } = renderHook(() => usePushPreferences(), { wrapper })

    await waitFor(() => {
      expect(result.current.pushSupported).toBe(false)
      expect(result.current.topicsReady).toBe(true)
    })
    expect(mockFetchPushTopics).toHaveBeenCalled()
    expect(result.current.topicState).toEqual(topicStateOf(["events.published"]))
  })

  it("never stores a topic answer for an account that changed during the request", async () => {
    let answer: (response: PushTopicsResponse) => void = () => undefined
    mockFetchPushTopics.mockReturnValueOnce(
      new Promise<PushTopicsResponse>((resolve) => {
        answer = resolve
      })
    )
    const { result } = renderHook(() => usePushPreferences(), { wrapper })

    act(() => {
      setIdentity(8)
    })
    await act(async () => {
      answer(serverTopics(true, ["system.release"]))
    })

    expect(mockSetPersistedTopics).not.toHaveBeenCalledWith(["system.release"], { userId: "7" })
    await waitFor(() => expect(result.current.pushInitializing).toBe(false))
  })

  it("reports whether the canonical preference has loaded", async () => {
    const { result } = await renderReady()

    expect(result.current.topicsReady).toBe(true)
  })

  it("caches the server preference under the account-scoped push-topics key", async () => {
    const response = serverTopics(true, ["events.published"])
    mockFetchPushTopics.mockResolvedValue(response)
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const withClient = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client }, children)

    const { result } = renderHook(() => usePushPreferences(), { wrapper: withClient })

    await waitFor(() =>
      expect(result.current.topicState).toEqual(topicStateOf(["events.published"]))
    )
    expect(client.getQueryData(["notifications", "push-topics", "7"])).toEqual(response)
  })

  it("shows the next account's cached topics while its server copy is loading", async () => {
    mockGetPersistedTopics.mockImplementation((...args: unknown[]) =>
      (args[0] as { userId?: string } | undefined)?.userId === "8"
        ? ["system.release"]
        : ["news.published"]
    )
    const { result } = renderHook(() => usePushPreferences(), { wrapper })
    expect(result.current.topicState).toEqual(topicStateOf(["news.published"]))

    act(() => {
      setIdentity(8)
    })

    expect(result.current.topicState).toEqual(topicStateOf(["system.release"]))
    expect(mockFetchPushTopics).toHaveBeenCalledTimes(2)
    await waitFor(() => expect(result.current.pushInitializing).toBe(false))
  })

  it("reports through the latest onNotify callback", async () => {
    mockIsPushSupported.mockReturnValue(false)
    const first = vi.fn()
    const latest = vi.fn()
    const { result, rerender } = renderHook(({ onNotify }) => usePushPreferences({ onNotify }), {
      wrapper,
      initialProps: { onNotify: first },
    })

    rerender({ onNotify: latest })
    await act(async () => {
      await result.current.enableNotifications()
    })

    expect(latest).toHaveBeenCalledWith(expect.objectContaining({ severity: "warning" }))
    expect(first).not.toHaveBeenCalled()
  })

  it("handleTopicToggle: marks push as busy until the explicit update settles", async () => {
    const { result } = await renderReady()
    await enableWith(result)
    let finish: () => void = () => undefined
    mockUpdatePushTopics.mockReturnValue(
      new Promise<undefined>((resolve) => {
        finish = () => resolve(undefined)
      })
    )

    let pending: Promise<void> = Promise.resolve()
    act(() => {
      pending = result.current.handleTopicToggle("news.published")({} as any, false)
    })
    expect(result.current.pushBusy).toBe(true)

    await act(async () => {
      finish()
      await pending
    })
    expect(result.current.pushBusy).toBe(false)
  })

  it("re-hydrates topics for a newly confirmed account", async () => {
    mockFetchPushTopics.mockResolvedValueOnce(serverTopics(true, ["news.published"]))
    const { result } = renderHook(() => usePushPreferences(), { wrapper })
    await waitFor(() => expect(result.current.topicState).toEqual(topicStateOf(["news.published"])))

    mockFetchPushTopics.mockResolvedValueOnce(serverTopics(true, ["system.release"]))
    act(() => {
      setIdentity(8)
    })

    await waitFor(() => expect(result.current.topicState).toEqual(topicStateOf(["system.release"])))
    expect(mockSetPersistedTopics).toHaveBeenLastCalledWith(["system.release"], { userId: "8" })
  })

  // ---- permission-query effect (lines 369-402) ----

  it("permission effect: addEventListener path drives notificationPermission (369-388)", async () => {
    installNotification("default")
    let changeHandler: (() => void) | undefined
    const status: any = {
      state: "granted",
      addEventListener: vi.fn((_evt: string, h: () => void) => {
        changeHandler = h
      }),
      removeEventListener: vi.fn(),
    }
    ;(globalThis.navigator as any).permissions = {
      query: vi.fn(async () => status),
    }

    const { result, unmount } = renderHook(() => usePushPreferences(), { wrapper })

    // Initial handler() call sets permission to "granted"
    await waitFor(() => expect(result.current.notificationPermission).toBe("granted"))

    // Drive a change event with "prompt" → maps to "default" (line 376)
    status.state = "prompt"
    await act(async () => {
      changeHandler?.()
    })
    await waitFor(() => expect(result.current.notificationPermission).toBe("default"))

    unmount()
    expect(status.removeEventListener).toHaveBeenCalledWith("change", expect.any(Function))
    expect(() => changeHandler?.()).not.toThrow()
  })

  it("permission effect: onchange fallback path (389-399)", async () => {
    installNotification("default")
    const status: any = {
      state: "denied",
      onchange: null,
      // no addEventListener → falls into the onchange branch
    }
    ;(globalThis.navigator as any).permissions = {
      query: vi.fn(async () => status),
    }

    const { result, unmount } = renderHook(() => usePushPreferences(), { wrapper })

    await waitFor(() => expect(result.current.notificationPermission).toBe("denied"))
    expect(typeof status.onchange).toBe("function")

    unmount()
    expect(status.onchange).toBeNull()
  })

  it("does not clear a replacement permission onchange listener during cleanup", async () => {
    const replacement = vi.fn()
    const status: any = { state: "denied", onchange: null }
    ;(globalThis.navigator as any).permissions = {
      query: vi.fn(async () => status),
    }

    const { result, unmount } = renderHook(() => usePushPreferences(), { wrapper })
    await waitFor(() => expect(result.current.notificationPermission).toBe("denied"))
    status.onchange = replacement

    unmount()
    expect(status.onchange).toBe(replacement)
  })

  it("ignores a rejected permission status query", async () => {
    ;(globalThis.navigator as any).permissions = {
      query: vi.fn().mockRejectedValue(new Error("permissions unavailable")),
    }

    const { result } = renderHook(() => usePushPreferences(), { wrapper })

    await waitFor(() => expect(result.current.pushInitializing).toBe(false))
    expect(result.current.notificationPermission).toBe("default")
  })

  it("does not downgrade explicit Notification.permission denied when permissions.query returns prompt", async () => {
    installNotification("denied")
    let resolveQuery!: (status: PermissionStatus) => void
    const pendingQuery = new Promise<PermissionStatus>((resolve) => {
      resolveQuery = resolve
    })
    ;(globalThis.navigator as any).permissions = {
      query: vi.fn(() => pendingQuery),
    }

    const { result } = renderHook(() => usePushPreferences(), { wrapper })
    expect(result.current.notificationPermission).toBe("denied")

    await act(async () => {
      resolveQuery({
        state: "prompt",
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      } as unknown as PermissionStatus)
      await pendingQuery
    })

    await waitFor(() => expect(result.current.pushInitializing).toBe(false))
    expect(result.current.notificationPermission).toBe("denied")
  })

  // ---- detectSubscription effect error path (lines 452-454) ----

  it("detectSubscription: getExistingPushSubscription throws → logWarning detectFailed (452-454)", async () => {
    mockIsPushSupported.mockReturnValue(true)
    mockHasPushConsent.mockReturnValue(false)
    mockGetExistingPushSubscription.mockRejectedValue(new Error("detect boom"))

    const { result } = renderHook(() => usePushPreferences(), { wrapper })

    await waitFor(() =>
      expect(mockLogWarning).toHaveBeenCalledWith(
        "notifications:messages.detectFailed",
        expect.anything()
      )
    )
    await waitFor(() => expect(result.current.pushInitializing).toBe(false))
  })

  it("detectSubscription is read-only even with consent and granted permission", async () => {
    installNotification("granted")
    mockIsPushSupported.mockReturnValue(true)
    mockHasPushConsent.mockReturnValue(true)
    mockGetPersistedTopics.mockReturnValue(["news"])
    const subscription = { endpoint: "https://detected" } as PushSubscription
    mockGetExistingPushSubscription.mockResolvedValue(subscription)

    const { result } = renderHook(() => usePushPreferences(), { wrapper })

    await waitFor(() => expect(result.current.notificationsEnabled).toBe(true))
    await waitFor(() => expect(result.current.pushInitializing).toBe(false))
    expect(mockEnsurePushSubscription).not.toHaveBeenCalled()
    expect(mockUpdatePushTopics).not.toHaveBeenCalled()
    expect(mockSetPushConsent).not.toHaveBeenCalled()
  })

  it("detectSubscription: keeps an existing subscription without local consent or topics", async () => {
    const subscription = { endpoint: "https://existing" } as PushSubscription
    mockHasPushConsent.mockReturnValue(false)
    mockGetPersistedTopics.mockReturnValue(undefined)
    mockGetExistingPushSubscription.mockResolvedValue(subscription)

    const { result } = renderHook(() => usePushPreferences(), { wrapper })

    await waitFor(() => expect(result.current.notificationsEnabled).toBe(true))
    expect(mockSetPushConsent).not.toHaveBeenCalledWith(true)
  })

  it("detectSubscription asks only for the confirmed account's own subscription", async () => {
    setIdentity("user-7")
    mockGetExistingPushSubscription.mockResolvedValue(null)

    const { result } = renderHook(() => usePushPreferences(), { wrapper })

    await waitFor(() => expect(result.current.pushInitializing).toBe(false))
    expect(mockGetExistingPushSubscription).toHaveBeenLastCalledWith("user-7")
    expect(result.current.notificationsEnabled).toBe(false)
  })

  // ---- invalidatePushQueries predicate (lines 86-95) ----

  it("invalidatePushQueries predicate is exercised via enable success path (86-95)", async () => {
    installNotification("granted")
    mockResolveServiceWorkerRegistration.mockResolvedValue({} as any)
    mockEnsurePushSubscription.mockResolvedValue({ endpoint: "https://x" } as any)

    // Seed a query client with matching + non-matching keys so the predicate runs both branches.
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 } },
    })
    client.setQueryData(["users", "me"], { id: 7 })
    client.setQueryData(["notifications", "list"], [])
    client.setQueryData(["unrelated", "thing"], 1)
    const invalidateSpy = vi.spyOn(client, "invalidateQueries")
    const localWrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client }, children)

    const { result } = renderHook(() => usePushPreferences(), { wrapper: localWrapper })

    await act(async () => {
      await result.current.enableNotifications()
    })

    expect(invalidateSpy).toHaveBeenCalled()
    const predicate = invalidateSpy.mock.calls[0]![0]!.predicate as (q: any) => boolean
    expect(predicate({ queryKey: ["users", "me"] })).toBe(true)
    expect(predicate({ queryKey: ["notifications", "list"] })).toBe(true)
    expect(predicate({ queryKey: ["notifications", "push-topics", "7"] })).toBe(true)
    expect(predicate({ queryKey: ["unrelated", "thing"] })).toBe(false)
    expect(predicate({ queryKey: "not-an-array" })).toBe(false)
  })

  it("ignores topic toggles for an anonymous user whose preference cannot load", async () => {
    setIdentity(null)
    const { result } = renderHook(() => usePushPreferences(), { wrapper })

    await waitFor(() => expect(result.current.pushInitializing).toBe(false))
    for (const topic of NOTIFICATION_TOPIC_KEYS) {
      await act(async () => {
        await result.current.handleTopicToggle(topic)({} as any, false)
      })
    }

    expect(result.current.topicsReady).toBe(false)
    expect(result.current.topicState).toEqual(topicStateOf([...NOTIFICATION_TOPIC_KEYS]))
    expect(mockUpdatePushTopics).not.toHaveBeenCalled()
  })

  it("ignores a null persisted-topic payload", async () => {
    mockGetPersistedTopics.mockReturnValue(null)

    const { result } = renderHook(() => usePushPreferences(), { wrapper })

    await waitFor(() => expect(result.current.pushInitializing).toBe(false))
    expect(result.current.topicState).toEqual(
      Object.fromEntries(NOTIFICATION_TOPIC_KEYS.map((topic) => [topic, true]))
    )
  })

  it("filters empty persisted topic values", async () => {
    mockGetPersistedTopics.mockReturnValue(["", "news"])

    const { result } = renderHook(() => usePushPreferences(), { wrapper })

    await waitFor(() => expect(result.current.pushInitializing).toBe(false))
    expect(result.current.topicState).toEqual({
      "news.published": true,
      "schedule.changed": false,
      "events.published": false,
      "chat.message.created": false,
      "system.release": false,
    })
  })

  it("ignores normalized topic names outside the supported set", async () => {
    mockGetPersistedTopics.mockReturnValue(["unknown-topic"])

    const { result } = renderHook(() => usePushPreferences(), { wrapper })

    await waitFor(() => expect(result.current.pushInitializing).toBe(false))
    expect(result.current.topicState).toEqual({
      "news.published": false,
      "schedule.changed": false,
      "events.published": false,
      "chat.message.created": false,
      "system.release": false,
    })
  })

  it("does not update permission state after the hook unmounts", async () => {
    let resolveQuery: ((status: PermissionStatus) => void) | undefined
    const pendingQuery = new Promise<PermissionStatus>((resolve) => {
      resolveQuery = resolve
    })
    const status = {
      state: "granted",
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }
    ;(globalThis.navigator as any).permissions = {
      query: vi.fn(() => pendingQuery),
    }

    const { unmount } = renderHook(() => usePushPreferences(), { wrapper })
    unmount()
    resolveQuery?.(status as unknown as PermissionStatus)
    await act(async () => {
      await pendingQuery
    })

    expect(status.addEventListener).not.toHaveBeenCalled()
  })

  it("does not update subscription state after an async detection resolves post-unmount", async () => {
    let resolveSubscription: ((value: PushSubscription | null) => void) | undefined
    const pendingSubscription = new Promise<PushSubscription | null>((resolve) => {
      resolveSubscription = resolve
    })
    const subscription: PushSubscription = {
      endpoint: THIS_BROWSER,
      expirationTime: null,
      options: { applicationServerKey: null, userVisibleOnly: true },
      getKey: () => null,
      toJSON: () => ({ endpoint: THIS_BROWSER, expirationTime: null, keys: {} }),
      unsubscribe: vi.fn(async () => true),
    }
    mockFetchPushTopics.mockResolvedValue(serverTopics(false))
    mockGetExistingPushSubscription.mockReturnValue(pendingSubscription)

    const { result, unmount } = renderHook(() => usePushPreferences(), { wrapper })
    await waitFor(() => expect(result.current.topicsReady).toBe(true))
    unmount()
    mockFetchPushTopics.mockClear()
    resolveSubscription?.(subscription)
    await act(async () => {
      await pendingSubscription
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(mockFetchPushTopics).not.toHaveBeenCalled()
  })

  it("does not log a late subscription detection failure after unmount", async () => {
    let rejectSubscription: ((reason: Error) => void) | undefined
    const pendingSubscription = new Promise<PushSubscription | null>((_resolve, reject) => {
      rejectSubscription = reject
    })
    mockGetExistingPushSubscription.mockReturnValue(pendingSubscription)

    const { unmount } = renderHook(() => usePushPreferences(), { wrapper })
    unmount()
    rejectSubscription?.(new Error("late detection failure"))
    await act(async () => {
      await pendingSubscription.catch(() => undefined)
    })

    expect(mockLogWarning).not.toHaveBeenCalledWith(
      "notifications:messages.detectFailed",
      expect.anything()
    )
  })

  it("swallows permission listener cleanup failures", async () => {
    const status = {
      state: "granted",
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(() => {
        throw new Error("listener already gone")
      }),
    }
    ;(globalThis.navigator as any).permissions = {
      query: vi.fn(async () => status),
    }

    const { result, unmount } = renderHook(() => usePushPreferences(), { wrapper })
    await waitFor(() => expect(result.current.notificationPermission).toBe("granted"))
    expect(() => unmount()).not.toThrow()
    expect(status.removeEventListener).toHaveBeenCalled()
  })

  it("loads the notifications namespace", async () => {
    const { result } = renderHook(() => usePushPreferences(), { wrapper })

    expect(mockUseTranslation).toHaveBeenCalledWith(["notifications"])
    await waitFor(() => expect(result.current.pushInitializing).toBe(false))
  })

  it("assumes support while the first subscription detection is pending", async () => {
    const renders: Array<[boolean, boolean]> = []
    const { result } = renderHook(
      () => {
        const state = usePushPreferences()
        renders.push([state.pushSupported, state.pushInitializing])
        return state
      },
      { wrapper }
    )

    expect(renders[0]).toEqual([true, true])
    await waitFor(() => expect(result.current.pushInitializing).toBe(false))
  })

  it("reads the browser permission when it mounts", async () => {
    installNotification("granted")

    const { result } = renderHook(() => usePushPreferences(), { wrapper })

    expect(result.current.notificationPermission).toBe("granted")
    expect(result.current.permissionText).toBe("notifications:permission.granted")
    await waitFor(() => expect(result.current.pushInitializing).toBe(false))
  })

  it("treats a missing Notification API as an undecided permission", async () => {
    delete (globalThis as any).Notification

    const { result } = renderHook(() => usePushPreferences(), { wrapper })

    expect(result.current.notificationPermission).toBe("default")
    await waitFor(() => expect(result.current.pushInitializing).toBe(false))
  })

  it("relabels topics when the translation function changes", async () => {
    const { result, rerender } = renderHook(() => usePushPreferences(), { wrapper })
    await waitFor(() => expect(result.current.pushInitializing).toBe(false))
    const label = result.current.topicLabels["news.published"]

    activeTranslation = { ...stableTranslation, t: (key: string) => `ru:${key}` }
    rerender()

    expect(result.current.topicLabels["news.published"]).toBe(`ru:${label}`)
    await waitFor(() => expect(result.current.pushInitializing).toBe(false))
  })

  it("warns about a partial disable when deleting the subscription on the server fails", async () => {
    const sub = {
      endpoint: "https://endpoint",
      unsubscribe: vi.fn(async () => true),
    }
    mockGetExistingPushSubscription.mockResolvedValue(sub)
    mockResolveServiceWorkerRegistration.mockResolvedValue({
      pushManager: { getSubscription: vi.fn(async () => sub) },
    } as unknown as ServiceWorkerRegistration)
    mockDeleteSubscription.mockRejectedValue(new Error("delete fail"))
    const onNotify = vi.fn()
    const { result } = await renderReady({ onNotify })
    await waitFor(() => expect(result.current.notificationsEnabled).toBe(true))
    await waitFor(() => expect(result.current.pushInitializing).toBe(false))

    await act(async () => {
      await result.current.disableNotifications()
    })

    expect(result.current.notificationsEnabled).toBe(false)
    expect(mockSetPushConsent).toHaveBeenCalledWith(false, { explicit: true })
    expect(onNotify).toHaveBeenCalledWith({
      text: "notifications:messages.disabledLocal",
      severity: "warning",
    })
  })

  it("warns about a failed disable when browser unsubscribe returns false", async () => {
    const sub = {
      endpoint: "https://endpoint",
      unsubscribe: vi.fn(async () => false),
    }
    mockGetExistingPushSubscription.mockResolvedValue(sub)
    mockResolveServiceWorkerRegistration.mockResolvedValue({
      pushManager: { getSubscription: vi.fn(async () => sub) },
    } as unknown as ServiceWorkerRegistration)
    mockDeleteSubscription.mockResolvedValue(undefined)
    const onNotify = vi.fn()
    const { result } = await renderReady({ onNotify })
    await waitFor(() => expect(result.current.notificationsEnabled).toBe(true))
    await waitFor(() => expect(result.current.pushInitializing).toBe(false))

    await act(async () => {
      await result.current.disableNotifications()
    })

    expect(result.current.notificationsEnabled).toBe(false)
    expect(mockSetPushConsent).toHaveBeenCalledWith(false, { explicit: true })
    expect(onNotify).toHaveBeenCalledWith({
      text: "notifications:messages.disableFailed",
      severity: "warning",
    })
  })

  it("passes the server-deleted endpoint as droppedEndpoint when re-enabling after unsubscribe returns false", async () => {
    installNotification("granted")
    const sub = {
      endpoint: "https://endpoint",
      unsubscribe: vi.fn(async () => false),
    }
    mockGetExistingPushSubscription.mockResolvedValue(sub)
    mockResolveServiceWorkerRegistration.mockResolvedValue({
      pushManager: { getSubscription: vi.fn(async () => sub) },
    } as unknown as ServiceWorkerRegistration)
    mockDeleteSubscription.mockResolvedValue(undefined)
    mockEnsurePushSubscription.mockResolvedValue({
      endpoint: "https://push.example/new",
    } as PushSubscription)
    const { result } = await renderReady()
    await waitFor(() => expect(result.current.notificationsEnabled).toBe(true))
    await waitFor(() => expect(result.current.pushInitializing).toBe(false))

    await act(async () => {
      await result.current.disableNotifications()
    })
    await act(async () => {
      await result.current.enableNotifications()
    })

    expect(mockDeleteSubscription).toHaveBeenCalledWith("https://endpoint")
    expect(mockEnsurePushSubscription).toHaveBeenCalledWith(
      expect.objectContaining({ droppedEndpoint: "https://endpoint" })
    )
  })

  it("clears the stored payload while keeping the owner marker when server deletion succeeds after unsubscribe fails", async () => {
    const endpoint = "https://endpoint"
    const sub = {
      endpoint,
      unsubscribe: vi.fn(async () => false),
    }
    mockGetExistingPushSubscription.mockResolvedValue(sub)
    mockResolveServiceWorkerRegistration.mockResolvedValue({
      pushManager: { getSubscription: vi.fn(async () => sub) },
    } as unknown as ServiceWorkerRegistration)
    mockDeleteSubscription.mockResolvedValue(undefined)
    pushSubStorage.set({ endpoint })
    pushOwnerStorage.set("7")
    try {
      const { result } = await renderReady()
      await waitFor(() => expect(result.current.notificationsEnabled).toBe(true))
      await waitFor(() => expect(result.current.pushInitializing).toBe(false))

      await act(async () => {
        await result.current.disableNotifications()
      })

      expect(mockDeleteSubscription).toHaveBeenCalledWith(endpoint)
      expect(mockSetPushConsent).toHaveBeenCalledWith(false, { explicit: true })
      expect(pushOwnerStorage.get()).toBe("7")
      expect(pushSubStorage.get()).toBeNull()
    } finally {
      localStorage.clear()
    }
  })

  it("does not carry a replaced endpoint from a previous account whose topics resolve late", async () => {
    installNotification("granted")
    mockResolveServiceWorkerRegistration.mockResolvedValue({} as ServiceWorkerRegistration)
    mockEnsurePushSubscription.mockResolvedValue({
      endpoint: "https://push.example/new",
    } as PushSubscription)
    let resolveUser7Topics!: (value: PushTopicsResponse) => void
    mockFetchPushTopics
      .mockImplementationOnce(
        () =>
          new Promise<PushTopicsResponse>((resolve) => {
            resolveUser7Topics = resolve
          })
      )
      .mockReturnValue(never())
    mockGetExistingPushSubscription
      .mockResolvedValueOnce({ endpoint: THIS_BROWSER })
      .mockResolvedValue(null)
    const { result } = renderHook(() => usePushPreferences(), { wrapper })
    await waitFor(() => expect(mockFetchPushTopics).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(result.current.pushInitializing).toBe(false))

    act(() => {
      setIdentity(8)
    })
    await waitFor(() => expect(mockGetExistingPushSubscription).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(result.current.pushInitializing).toBe(false))

    await act(async () => {
      resolveUser7Topics({ ...serverTopics(false), device_fingerprints: ["000000000000"] })
    })
    await act(async () => {
      await Promise.resolve()
    })

    await act(async () => {
      await result.current.enableNotifications()
    })

    expect(mockEnsurePushSubscription).toHaveBeenCalledOnce()
    expect(
      (mockEnsurePushSubscription.mock.calls.at(-1)?.[0] as { droppedEndpoint?: string })
        ?.droppedEndpoint
    ).toBeUndefined()
  })

  it("does not carry a replaced endpoint from a previous account whose digest resolves late", async () => {
    installNotification("granted")
    mockResolveServiceWorkerRegistration.mockResolvedValue({} as ServiceWorkerRegistration)
    mockEnsurePushSubscription.mockResolvedValue({
      endpoint: "https://push.example/new",
    } as PushSubscription)
    let resolveDigest!: (value: ArrayBuffer) => void
    const digestPromise = new Promise<ArrayBuffer>((resolve) => {
      resolveDigest = resolve
    })
    const digest = vi.spyOn(crypto.subtle, "digest").mockReturnValue(digestPromise)
    try {
      mockGetExistingPushSubscription
        .mockResolvedValueOnce({ endpoint: THIS_BROWSER })
        .mockResolvedValue(null)
      mockFetchPushTopics
        .mockResolvedValueOnce({
          ...serverTopics(false),
          device_fingerprints: ["000000000000"],
        })
        .mockReturnValue(never())
      const { result } = renderHook(() => usePushPreferences(), { wrapper })
      await waitFor(() => expect(digest).toHaveBeenCalledTimes(1))

      act(() => {
        setIdentity(8)
      })
      await waitFor(() => expect(mockGetExistingPushSubscription).toHaveBeenCalledTimes(2))
      await waitFor(() => expect(result.current.pushInitializing).toBe(false))

      await act(async () => {
        resolveDigest(new Uint8Array(32).fill(0xaa).buffer)
        await digestPromise
      })
      await act(async () => {
        await Promise.resolve()
      })

      await act(async () => {
        await result.current.enableNotifications()
      })

      expect(mockEnsurePushSubscription).toHaveBeenCalledOnce()
      expect(
        (mockEnsurePushSubscription.mock.calls.at(-1)?.[0] as { droppedEndpoint?: string })
          ?.droppedEndpoint
      ).toBeUndefined()
    } finally {
      digest.mockRestore()
    }
  })

  it("skips the device fingerprint check when unmounted while topics are pending", async () => {
    const digest = vi.spyOn(crypto.subtle, "digest")
    try {
      let resolveTopics!: (value: PushTopicsResponse) => void
      mockFetchPushTopics.mockImplementationOnce(
        () =>
          new Promise<PushTopicsResponse>((resolve) => {
            resolveTopics = resolve
          })
      )
      mockGetExistingPushSubscription.mockResolvedValueOnce({ endpoint: THIS_BROWSER })
      const { result, unmount } = renderHook(() => usePushPreferences(), { wrapper })
      await waitFor(() => expect(mockFetchPushTopics).toHaveBeenCalledTimes(1))
      await waitFor(() => expect(result.current.pushInitializing).toBe(false))

      unmount()
      await act(async () => {
        resolveTopics({ ...serverTopics(false), device_fingerprints: ["000000000000"] })
      })
      await act(async () => {
        await Promise.resolve()
      })

      expect(digest).not.toHaveBeenCalled()
    } finally {
      digest.mockRestore()
    }
  })

  it("clears the replaced endpoint after enabling notifications succeeds", async () => {
    const digest = vi.spyOn(crypto.subtle, "digest")
    try {
      installNotification("granted")
      mockResolveServiceWorkerRegistration.mockResolvedValue({} as ServiceWorkerRegistration)
      mockEnsurePushSubscription.mockResolvedValue({
        endpoint: "https://push.example/new",
      } as PushSubscription)
      const { result } = await renderOwned(async () => ({
        ...serverTopics(false),
        device_fingerprints: ["000000000000"],
      }))
      await deviceCheckRan(digest)
      expect(result.current.notificationsEnabled).toBe(false)

      await act(async () => {
        await result.current.enableNotifications()
      })
      await act(async () => {
        await result.current.enableNotifications()
      })

      expect(mockEnsurePushSubscription).toHaveBeenCalledTimes(2)
      expect(
        (mockEnsurePushSubscription.mock.calls[0]?.[0] as { droppedEndpoint?: string })
          ?.droppedEndpoint
      ).toBe(THIS_BROWSER)
      expect(
        (mockEnsurePushSubscription.mock.calls[1]?.[0] as { droppedEndpoint?: string })
          ?.droppedEndpoint
      ).toBeUndefined()
    } finally {
      digest.mockRestore()
    }
  })

  describe("account changes while push actions are pending", () => {
    function deferred<T>() {
      let resolve!: (value: T) => void
      let reject!: (reason: unknown) => void
      const promise = new Promise<T>((res, rej) => {
        resolve = res
        reject = rej
      })
      return { promise, resolve, reject }
    }

    const createSubscription = (
      endpoint: string,
      unsubscribe: () => Promise<boolean> = vi.fn(async () => true)
    ): PushSubscription => ({
      endpoint,
      expirationTime: null,
      options: { applicationServerKey: null, userVisibleOnly: true },
      getKey: () => null,
      toJSON: () => ({ endpoint, expirationTime: null, keys: {} }),
      unsubscribe,
    })

    it("does not enable notifications when the account changes during permission prompt", async () => {
      setIdentity("7")
      const permissionRequest = deferred<NotificationPermission>()
      const notification = {
        permission: "default" as NotificationPermission,
        requestPermission: vi.fn(() => permissionRequest.promise),
      }
      vi.stubGlobal("Notification", notification)
      mockResolveServiceWorkerRegistration.mockResolvedValue({} as ServiceWorkerRegistration)
      mockEnsurePushSubscription.mockResolvedValue(
        createSubscription("https://push.example/account-7")
      )
      const onNotify = vi.fn()
      try {
        const { result } = await renderReady({ onNotify })
        await waitFor(() => expect(result.current.pushInitializing).toBe(false))

        let enabling!: Promise<void>
        act(() => {
          enabling = result.current.enableNotifications()
        })
        expect(notification.requestPermission).toHaveBeenCalledOnce()

        act(() => {
          setIdentity("8")
        })
        await waitFor(() => expect(mockGetExistingPushSubscription).toHaveBeenLastCalledWith("8"))

        notification.permission = "granted"
        await act(async () => {
          permissionRequest.resolve("granted")
          await enabling
        })

        expect(mockEnsurePushSubscription).not.toHaveBeenCalled()
        expect(mockSetPushConsent).not.toHaveBeenCalledWith(true)
        expect(mockUpdatePushTopics).not.toHaveBeenCalled()
        expect(onNotify).not.toHaveBeenCalled()
      } finally {
        vi.unstubAllGlobals()
      }
    })

    it("does not subscribe or grant consent when the account changes while waiting for the service worker", async () => {
      setIdentity("7")
      installNotification("granted")
      const registrationRequest = deferred<ServiceWorkerRegistration>()
      mockResolveServiceWorkerRegistration.mockReturnValueOnce(registrationRequest.promise)
      mockEnsurePushSubscription.mockResolvedValue(
        createSubscription("https://push.example/account-7")
      )
      const onNotify = vi.fn()
      const { result } = await renderReady({ onNotify })
      await waitFor(() => expect(result.current.pushInitializing).toBe(false))

      let enabling!: Promise<void>
      act(() => {
        enabling = result.current.enableNotifications()
      })
      await waitFor(() => expect(mockResolveServiceWorkerRegistration).toHaveBeenCalledOnce())

      act(() => {
        setIdentity("8")
      })
      await waitFor(() => expect(mockGetExistingPushSubscription).toHaveBeenLastCalledWith("8"))

      await act(async () => {
        registrationRequest.resolve({} as ServiceWorkerRegistration)
        await enabling
      })

      expect(mockEnsurePushSubscription).not.toHaveBeenCalled()
      expect(mockSetPushConsent).not.toHaveBeenCalledWith(true)
      expect(mockUpdatePushTopics).not.toHaveBeenCalled()
      expect(onNotify).not.toHaveBeenCalled()
    })

    it("does not clear consent or show a disable toast when the account changes while waiting for the service worker", async () => {
      setIdentity("7")
      const unsubscribe = vi.fn(async () => true)
      const subscription = createSubscription("https://push.example/account-7", unsubscribe)
      const registration = {
        pushManager: { getSubscription: vi.fn(async () => subscription) },
      } as unknown as ServiceWorkerRegistration
      const registrationRequest = deferred<ServiceWorkerRegistration>()
      mockGetExistingPushSubscription.mockImplementation(async (userId: unknown) =>
        userId === "7" ? subscription : null
      )
      mockResolveServiceWorkerRegistration.mockReturnValueOnce(registrationRequest.promise)
      mockDeleteSubscription.mockResolvedValue(undefined)
      const onNotify = vi.fn()
      const { result } = await renderReady({ onNotify })
      await waitFor(() => expect(result.current.notificationsEnabled).toBe(true))
      await waitFor(() => expect(result.current.pushInitializing).toBe(false))

      let disabling!: Promise<void>
      act(() => {
        disabling = result.current.disableNotifications()
      })
      await waitFor(() => expect(mockResolveServiceWorkerRegistration).toHaveBeenCalledOnce())

      act(() => {
        setIdentity("8")
      })
      await waitFor(() => expect(mockGetExistingPushSubscription).toHaveBeenLastCalledWith("8"))

      await act(async () => {
        registrationRequest.resolve(registration)
        await disabling
      })

      expect(unsubscribe).not.toHaveBeenCalled()
      expect(mockDeleteSubscription).not.toHaveBeenCalled()
      expect(mockSetPushConsent).not.toHaveBeenCalledWith(false, { explicit: true })
      expect(onNotify).not.toHaveBeenCalled()
    })

    it("does not clear consent or show a disable toast when the account changes while deleting the subscription", async () => {
      setIdentity("7")
      const subscription = createSubscription("https://push.example/account-7")
      const registration = {
        pushManager: { getSubscription: vi.fn(async () => subscription) },
      } as unknown as ServiceWorkerRegistration
      const deleteRequest = deferred<undefined>()
      mockGetExistingPushSubscription.mockImplementation(async (userId: unknown) =>
        userId === "7" ? subscription : null
      )
      mockResolveServiceWorkerRegistration.mockResolvedValueOnce(registration)
      mockDeleteSubscription.mockReturnValueOnce(deleteRequest.promise)
      const onNotify = vi.fn()
      const { result } = await renderReady({ onNotify })
      await waitFor(() => expect(result.current.notificationsEnabled).toBe(true))
      await waitFor(() => expect(result.current.pushInitializing).toBe(false))

      let disabling!: Promise<void>
      act(() => {
        disabling = result.current.disableNotifications()
      })
      await waitFor(() => expect(mockDeleteSubscription).toHaveBeenCalledOnce())

      act(() => {
        setIdentity("8")
      })
      await waitFor(() => expect(mockGetExistingPushSubscription).toHaveBeenLastCalledWith("8"))

      await act(async () => {
        deleteRequest.resolve(undefined)
        await disabling
      })

      expect(mockSetPushConsent).not.toHaveBeenCalledWith(false, { explicit: true })
      expect(onNotify).not.toHaveBeenCalled()
    })

    it("does not send a queued topic update or show a topic toast when the account changes during an in-flight write", async () => {
      setIdentity("7")
      const subscription = createSubscription("https://push.example/account-7")
      const firstWrite = deferred<undefined>()
      mockGetExistingPushSubscription.mockImplementation(async (userId: unknown) =>
        userId === "7" ? subscription : null
      )
      mockUpdatePushTopics.mockReturnValueOnce(firstWrite.promise)
      const onNotify = vi.fn()
      const { result } = await renderReady({ onNotify })
      await waitFor(() => expect(result.current.notificationsEnabled).toBe(true))
      await waitFor(() => expect(result.current.pushInitializing).toBe(false))
      await waitFor(() => expect(result.current.topicsFetching).toBe(false))

      let newsWrite!: Promise<void>
      let eventsWrite!: Promise<void>
      act(() => {
        newsWrite = result.current.handleTopicToggle("news.published")(unusedEvent, false)
      })
      await waitFor(() => expect(mockUpdatePushTopics).toHaveBeenCalledTimes(1))

      act(() => {
        eventsWrite = result.current.handleTopicToggle("events.published")(unusedEvent, false)
      })
      expect(mockUpdatePushTopics).toHaveBeenCalledTimes(1)

      act(() => {
        setIdentity("8")
      })
      await waitFor(() => expect(mockGetExistingPushSubscription).toHaveBeenLastCalledWith("8"))

      await act(async () => {
        firstWrite.resolve(undefined)
        await newsWrite
        await eventsWrite
      })

      expect(mockUpdatePushTopics).toHaveBeenCalledTimes(1)
      expect(onNotify).not.toHaveBeenCalled()
    })

    it("does not grant consent or notify when the account changes while subscribing", async () => {
      setIdentity("7")
      installNotification("granted")
      const subscriptionRequest = deferred<PushSubscription>()
      mockResolveServiceWorkerRegistration.mockResolvedValueOnce({} as ServiceWorkerRegistration)
      mockEnsurePushSubscription.mockReturnValueOnce(subscriptionRequest.promise)
      const onNotify = vi.fn()
      const { result } = await renderReady({ onNotify })
      await waitFor(() => expect(result.current.pushInitializing).toBe(false))

      let enabling!: Promise<void>
      act(() => {
        enabling = result.current.enableNotifications()
      })
      await waitFor(() => expect(mockEnsurePushSubscription).toHaveBeenCalledOnce())

      act(() => {
        setIdentity("8")
      })
      await waitFor(() => expect(mockGetExistingPushSubscription).toHaveBeenLastCalledWith("8"))

      await act(async () => {
        subscriptionRequest.resolve(createSubscription("https://push.example/account-7"))
        await enabling
      })

      expect(mockSetPushConsent).not.toHaveBeenCalledWith(true)
      expect(mockUpdatePushTopics).not.toHaveBeenCalled()
      expect(onNotify).not.toHaveBeenCalled()
    })

    it("does not show an enable error when the account changes before subscribing fails", async () => {
      setIdentity("7")
      installNotification("granted")
      const subscriptionRequest = deferred<PushSubscription>()
      mockResolveServiceWorkerRegistration.mockResolvedValueOnce({} as ServiceWorkerRegistration)
      mockEnsurePushSubscription.mockReturnValueOnce(subscriptionRequest.promise)
      const onNotify = vi.fn()
      const { result } = await renderReady({ onNotify })
      await waitFor(() => expect(result.current.pushInitializing).toBe(false))

      let enabling!: Promise<void>
      act(() => {
        enabling = result.current.enableNotifications()
      })
      await waitFor(() => expect(mockEnsurePushSubscription).toHaveBeenCalledOnce())

      act(() => {
        setIdentity("8")
      })
      await waitFor(() => expect(mockGetExistingPushSubscription).toHaveBeenLastCalledWith("8"))

      await act(async () => {
        subscriptionRequest.reject(new Error("subscribe failed"))
        await enabling
      })

      expect(mockLogError).toHaveBeenCalledWith("Failed to enable notifications", expect.any(Error))
      expect(onNotify).not.toHaveBeenCalled()
    })

    it("does not unsubscribe or clear consent when the account changes while reading the browser subscription", async () => {
      setIdentity("7")
      const unsubscribe = vi.fn(async () => true)
      const subscription = createSubscription("https://push.example/account-7", unsubscribe)
      const browserSubscription = deferred<PushSubscription | null>()
      const getSubscription = vi.fn(() => browserSubscription.promise)
      const registration = {
        pushManager: { getSubscription },
      } as unknown as ServiceWorkerRegistration
      mockGetExistingPushSubscription.mockImplementation(async (userId: unknown) =>
        userId === "7" ? subscription : null
      )
      mockResolveServiceWorkerRegistration.mockResolvedValueOnce(registration)
      const onNotify = vi.fn()
      const { result } = await renderReady({ onNotify })
      await waitFor(() => expect(result.current.notificationsEnabled).toBe(true))
      await waitFor(() => expect(result.current.pushInitializing).toBe(false))

      let disabling!: Promise<void>
      act(() => {
        disabling = result.current.disableNotifications()
      })
      await waitFor(() => expect(getSubscription).toHaveBeenCalledOnce())

      act(() => {
        setIdentity("8")
      })
      await waitFor(() => expect(mockGetExistingPushSubscription).toHaveBeenLastCalledWith("8"))

      await act(async () => {
        browserSubscription.resolve(subscription)
        await disabling
      })

      expect(unsubscribe).not.toHaveBeenCalled()
      expect(mockDeleteSubscription).not.toHaveBeenCalled()
      expect(mockSetPushConsent).not.toHaveBeenCalledWith(false, { explicit: true })
      expect(onNotify).not.toHaveBeenCalled()
    })

    it("does not delete or clear consent when the account changes while unsubscribing", async () => {
      setIdentity("7")
      const unsubscribeRequest = deferred<boolean>()
      const unsubscribe = vi.fn(() => unsubscribeRequest.promise)
      const subscription = createSubscription("https://push.example/account-7", unsubscribe)
      const registration = {
        pushManager: { getSubscription: vi.fn(async () => subscription) },
      } as unknown as ServiceWorkerRegistration
      mockGetExistingPushSubscription.mockImplementation(async (userId: unknown) =>
        userId === "7" ? subscription : null
      )
      mockResolveServiceWorkerRegistration.mockResolvedValueOnce(registration)
      const onNotify = vi.fn()
      const { result } = await renderReady({ onNotify })
      await waitFor(() => expect(result.current.notificationsEnabled).toBe(true))
      await waitFor(() => expect(result.current.pushInitializing).toBe(false))

      let disabling!: Promise<void>
      act(() => {
        disabling = result.current.disableNotifications()
      })
      await waitFor(() => expect(unsubscribe).toHaveBeenCalledOnce())

      act(() => {
        setIdentity("8")
      })
      await waitFor(() => expect(mockGetExistingPushSubscription).toHaveBeenLastCalledWith("8"))

      await act(async () => {
        unsubscribeRequest.resolve(true)
        await disabling
      })

      expect(mockDeleteSubscription).not.toHaveBeenCalled()
      expect(mockSetPushConsent).not.toHaveBeenCalledWith(false, { explicit: true })
      expect(onNotify).not.toHaveBeenCalled()
    })

    it("does not show a disable error when the account changes before disabling fails", async () => {
      setIdentity("7")
      const subscription = createSubscription("https://push.example/account-7")
      const registrationRequest = deferred<ServiceWorkerRegistration>()
      mockGetExistingPushSubscription.mockImplementation(async (userId: unknown) =>
        userId === "7" ? subscription : null
      )
      mockResolveServiceWorkerRegistration.mockReturnValueOnce(registrationRequest.promise)
      const onNotify = vi.fn()
      const { result } = await renderReady({ onNotify })
      await waitFor(() => expect(result.current.notificationsEnabled).toBe(true))
      await waitFor(() => expect(result.current.pushInitializing).toBe(false))

      let disabling!: Promise<void>
      act(() => {
        disabling = result.current.disableNotifications()
      })
      await waitFor(() => expect(mockResolveServiceWorkerRegistration).toHaveBeenCalledOnce())

      act(() => {
        setIdentity("8")
      })
      await waitFor(() => expect(mockGetExistingPushSubscription).toHaveBeenLastCalledWith("8"))

      await act(async () => {
        registrationRequest.reject(new Error("sw failed"))
        await disabling
      })

      expect(mockLogError).toHaveBeenCalledWith(
        "Failed to disable notifications",
        expect.any(Error)
      )
      expect(onNotify).not.toHaveBeenCalled()
    })

    it("does not revert topics or show an error when the account changes before a topic update fails", async () => {
      setIdentity("7")
      const subscription = createSubscription("https://push.example/account-7")
      const firstWrite = deferred<undefined>()
      mockGetExistingPushSubscription.mockImplementation(async (userId: unknown) =>
        userId === "7" ? subscription : null
      )
      mockUpdatePushTopics.mockReturnValueOnce(firstWrite.promise)
      const onNotify = vi.fn()
      const { result } = await renderReady({ onNotify })
      await waitFor(() => expect(result.current.notificationsEnabled).toBe(true))
      await waitFor(() => expect(result.current.pushInitializing).toBe(false))
      await waitFor(() => expect(result.current.topicsFetching).toBe(false))

      let newsWrite!: Promise<void>
      act(() => {
        newsWrite = result.current.handleTopicToggle("news.published")(unusedEvent, false)
      })
      await waitFor(() => expect(mockUpdatePushTopics).toHaveBeenCalledTimes(1))

      act(() => {
        setIdentity("8")
      })
      await waitFor(() => expect(mockGetExistingPushSubscription).toHaveBeenLastCalledWith("8"))

      await act(async () => {
        firstWrite.reject(new Error("patch failed"))
        await newsWrite
      })

      expect(mockLogError).toHaveBeenCalledWith("Failed to update topics", expect.any(Error))
      expect(onNotify).not.toHaveBeenCalled()
      expect(result.current.pushBusy).toBe(false)
    })

    it("passes an undefined owner to ensurePushSubscription when no account is confirmed", async () => {
      setIdentity(null)
      installNotification("granted")
      mockResolveServiceWorkerRegistration.mockResolvedValueOnce({} as ServiceWorkerRegistration)
      mockEnsurePushSubscription.mockResolvedValueOnce(null)
      const { result } = renderHook(() => usePushPreferences(), { wrapper })
      await waitFor(() => expect(result.current.pushInitializing).toBe(false))

      await act(async () => {
        await result.current.enableNotifications()
      })

      expect(mockEnsurePushSubscription).toHaveBeenCalledOnce()
      expect(mockEnsurePushSubscription).toHaveBeenCalledWith(
        expect.objectContaining({ owner: undefined })
      )
    })

    it("does not send a topic update when the account changes while cancelling queries", async () => {
      setIdentity("7")
      const subscription = createSubscription("https://push.example/account-7")
      const cancelRequest = deferred<void>()
      const client = new QueryClient({
        defaultOptions: {
          queries: { retry: false, gcTime: 0 },
          mutations: { retry: false },
        },
      })
      const localWrapper = ({ children }: { children: ReactNode }) =>
        createElement(QueryClientProvider, { client }, children)
      mockGetExistingPushSubscription.mockImplementation(async (userId: unknown) =>
        userId === "7" ? subscription : null
      )
      mockFetchPushTopics.mockResolvedValue(serverTopics(false))
      const onNotify = vi.fn()
      const { result } = renderHook(() => usePushPreferences({ onNotify }), {
        wrapper: localWrapper,
      })
      await waitFor(() => expect(result.current.topicsReady).toBe(true))
      await waitFor(() => expect(result.current.notificationsEnabled).toBe(true))
      await waitFor(() => expect(result.current.pushInitializing).toBe(false))
      await waitFor(() => expect(result.current.topicsFetching).toBe(false))

      const cancelSpy = vi.spyOn(client, "cancelQueries").mockReturnValueOnce(cancelRequest.promise)
      try {
        let newsWrite!: Promise<void>
        act(() => {
          newsWrite = result.current.handleTopicToggle("news.published")(unusedEvent, false)
        })
        await waitFor(() => expect(cancelSpy).toHaveBeenCalledOnce())

        act(() => {
          setIdentity("8")
        })
        await waitFor(() => expect(mockGetExistingPushSubscription).toHaveBeenLastCalledWith("8"))

        await act(async () => {
          cancelRequest.resolve(undefined)
          await newsWrite
        })

        expect(mockUpdatePushTopics).not.toHaveBeenCalled()
        expect(onNotify).not.toHaveBeenCalled()
      } finally {
        cancelSpy.mockRestore()
      }
    })

    it("resets enable state on account change and ignores the previous account's onRetry and finally", async () => {
      setIdentity("7")
      installNotification("granted")
      const account7Sub = deferred<PushSubscription>()
      const account8Sub = deferred<PushSubscription>()
      mockResolveServiceWorkerRegistration.mockResolvedValue({} as ServiceWorkerRegistration)
      mockEnsurePushSubscription
        .mockReturnValueOnce(account7Sub.promise)
        .mockReturnValueOnce(account8Sub.promise)
      const onNotify = vi.fn()
      const { result } = await renderReady({ onNotify })
      await waitFor(() => expect(result.current.pushInitializing).toBe(false))

      let enable7!: Promise<void>
      act(() => {
        enable7 = result.current.enableNotifications()
      })
      await waitFor(() => expect(mockEnsurePushSubscription).toHaveBeenCalledTimes(1))
      await waitFor(() => expect(result.current.pushConnectStatus).toBe("connecting"))
      const account7OnRetry = (
        mockEnsurePushSubscription.mock.calls[0]?.[0] as { connect: { onRetry: () => void } }
      ).connect.onRetry

      act(() => {
        setIdentity("8")
      })
      expect(result.current.notificationsEnabled).toBe(false)
      expect(result.current.pushBusy).toBe(false)
      expect(result.current.pushConnectStatus).toBe("idle")
      await waitFor(() => expect(mockGetExistingPushSubscription).toHaveBeenLastCalledWith("8"))
      await waitFor(() => expect(result.current.pushInitializing).toBe(false))

      let enable8!: Promise<void>
      act(() => {
        enable8 = result.current.enableNotifications()
      })
      await waitFor(() => expect(mockEnsurePushSubscription).toHaveBeenCalledTimes(2))
      await waitFor(() => expect(result.current.pushConnectStatus).toBe("connecting"))

      act(() => {
        account7OnRetry()
      })
      expect(result.current.pushConnectStatus).toBe("connecting")

      await act(async () => {
        account7Sub.resolve(createSubscription("https://push.example/account-7"))
        await enable7
      })
      expect(result.current.notificationsEnabled).toBe(true)
      expect(result.current.pushBusy).toBe(true)
      expect(result.current.pushConnectStatus).toBe("connecting")

      await act(async () => {
        account8Sub.resolve(createSubscription("https://push.example/account-8"))
        await enable8
      })
      expect(result.current.pushBusy).toBe(false)
      expect(result.current.pushConnectStatus).toBe("idle")
    })

    it("resets disable state on account change and ignores the previous account's finally", async () => {
      setIdentity("7")
      installNotification("granted")
      const account7Sub = createSubscription("https://push.example/account-7")
      const registration7 = deferred<ServiceWorkerRegistration>()
      const account8Sub = deferred<PushSubscription>()
      mockGetExistingPushSubscription.mockImplementation(async (userId: unknown) =>
        userId === "7" ? account7Sub : null
      )
      mockResolveServiceWorkerRegistration
        .mockReturnValueOnce(registration7.promise)
        .mockResolvedValueOnce({} as ServiceWorkerRegistration)
      mockEnsurePushSubscription.mockReturnValueOnce(account8Sub.promise)
      const { result } = await renderReady()
      await waitFor(() => expect(result.current.notificationsEnabled).toBe(true))
      await waitFor(() => expect(result.current.pushInitializing).toBe(false))

      let disable7!: Promise<void>
      act(() => {
        disable7 = result.current.disableNotifications()
      })
      await waitFor(() => expect(mockResolveServiceWorkerRegistration).toHaveBeenCalledTimes(1))
      expect(result.current.notificationsEnabled).toBe(false)
      expect(result.current.pushBusy).toBe(true)

      act(() => {
        setIdentity("8")
      })
      expect(result.current.notificationsEnabled).toBe(false)
      expect(result.current.pushBusy).toBe(false)
      await waitFor(() => expect(mockGetExistingPushSubscription).toHaveBeenLastCalledWith("8"))
      await waitFor(() => expect(result.current.pushInitializing).toBe(false))

      let enable8!: Promise<void>
      act(() => {
        enable8 = result.current.enableNotifications()
      })
      await waitFor(() => expect(mockEnsurePushSubscription).toHaveBeenCalledTimes(1))
      expect(result.current.notificationsEnabled).toBe(true)
      expect(result.current.pushBusy).toBe(true)

      await act(async () => {
        registration7.resolve({
          pushManager: { getSubscription: vi.fn(async () => account7Sub) },
        } as unknown as ServiceWorkerRegistration)
        await disable7
      })
      expect(result.current.notificationsEnabled).toBe(true)
      expect(result.current.pushBusy).toBe(true)

      await act(async () => {
        account8Sub.resolve(createSubscription("https://push.example/account-8"))
        await enable8
      })
      expect(result.current.pushBusy).toBe(false)
    })

    it("resets topic write state on account change, decouples the write tail, and ignores stale finally", async () => {
      setIdentity("7")
      const account7Sub = createSubscription("https://push.example/account-7")
      const account8Sub = createSubscription("https://push.example/account-8")
      const account7Write = deferred<undefined>()
      const account8Write = deferred<undefined>()
      mockGetExistingPushSubscription.mockImplementation(async (userId: unknown) =>
        userId === "8" ? account8Sub : account7Sub
      )
      mockFetchPushTopics.mockImplementation(async () =>
        getConfirmedUserId(useAuthStore.getState()) === "8"
          ? serverTopics(true, ["system.release"])
          : serverTopics(true, ["news.published", "events.published"])
      )
      mockUpdatePushTopics
        .mockReturnValueOnce(account7Write.promise)
        .mockReturnValueOnce(account8Write.promise)
      const client = new QueryClient({
        defaultOptions: {
          queries: { retry: false, gcTime: 0 },
          mutations: { retry: false },
        },
      })
      const invalidateSpy = vi.spyOn(client, "invalidateQueries")
      const localWrapper = ({ children }: { children: ReactNode }) =>
        createElement(QueryClientProvider, { client }, children)
      try {
        const { result } = renderHook(() => usePushPreferences(), { wrapper: localWrapper })
        await waitFor(() =>
          expect(result.current.topicState).toEqual(
            topicStateOf(["news.published", "events.published"])
          )
        )
        await waitFor(() => expect(result.current.notificationsEnabled).toBe(true))
        await waitFor(() => expect(result.current.pushInitializing).toBe(false))
        await waitFor(() => expect(result.current.topicsFetching).toBe(false))

        let write7!: Promise<void>
        act(() => {
          write7 = result.current.handleTopicToggle("news.published")(unusedEvent, false)
        })
        await waitFor(() => expect(mockUpdatePushTopics).toHaveBeenCalledTimes(1))
        expect(result.current.pushBusy).toBe(true)

        act(() => {
          setIdentity("8")
        })
        expect(result.current.pushBusy).toBe(false)
        await waitFor(() =>
          expect(result.current.topicState).toEqual(topicStateOf(["system.release"]))
        )
        await waitFor(() => expect(result.current.topicsReady).toBe(true))
        await waitFor(() => expect(result.current.notificationsEnabled).toBe(true))
        await waitFor(() => expect(result.current.pushInitializing).toBe(false))
        await waitFor(() => expect(result.current.topicsFetching).toBe(false))
        invalidateSpy.mockClear()

        let write8!: Promise<void>
        act(() => {
          write8 = result.current.handleTopicToggle("system.release")(unusedEvent, false)
        })
        await waitFor(() => expect(mockUpdatePushTopics).toHaveBeenCalledTimes(2))
        expect(mockUpdatePushTopics).toHaveBeenLastCalledWith([])
        expect(result.current.pushBusy).toBe(true)

        await act(async () => {
          account7Write.resolve(undefined)
          await write7
        })
        expect(result.current.pushBusy).toBe(true)
        expect(invalidateSpy).not.toHaveBeenCalled()

        await act(async () => {
          account8Write.resolve(undefined)
          await write8
        })
        expect(result.current.pushBusy).toBe(false)
        expect(invalidateSpy).toHaveBeenCalledOnce()
      } finally {
        invalidateSpy.mockRestore()
      }
    })

    it("ignores enable completion after the same account rotates its browser session", async () => {
      let unmountHook: (() => void) | undefined
      try {
        setIdentity("7")
        installNotification("granted")
        const subscriptionRequest = deferred<PushSubscription>()
        mockResolveServiceWorkerRegistration.mockResolvedValueOnce({} as ServiceWorkerRegistration)
        mockEnsurePushSubscription.mockReturnValueOnce(subscriptionRequest.promise)
        const onNotify = vi.fn()
        const { result, unmount } = await renderReady({ onNotify })
        unmountHook = unmount
        await waitFor(() => expect(result.current.pushInitializing).toBe(false))

        let enabling!: Promise<void>
        act(() => {
          enabling = result.current.enableNotifications()
        })
        await waitFor(() => expect(mockEnsurePushSubscription).toHaveBeenCalledOnce())

        await act(async () => {
          rotateBrowserSession()
          await Promise.resolve()
        })
        expect(getConfirmedUserId(useAuthStore.getState())).toBe("7")

        await act(async () => {
          subscriptionRequest.resolve(createSubscription("https://push.example/account-7"))
          await enabling
        })

        expect(mockSetPushConsent).not.toHaveBeenCalledWith(true)
        expect(mockUpdatePushTopics).not.toHaveBeenCalled()
        expect(onNotify).not.toHaveBeenCalled()
      } finally {
        unmountHook?.()
        localStorage.clear()
        acceptBrowserSessionGeneration()
      }
    })

    it("ignores disable completion after the same account rotates its browser session", async () => {
      let unmountHook: (() => void) | undefined
      try {
        setIdentity("7")
        const unsubscribe = vi.fn(async () => true)
        const subscription = createSubscription("https://push.example/account-7", unsubscribe)
        const registrationRequest = deferred<ServiceWorkerRegistration>()
        mockGetExistingPushSubscription.mockResolvedValue(subscription)
        mockResolveServiceWorkerRegistration.mockReturnValueOnce(registrationRequest.promise)
        const onNotify = vi.fn()
        const { result, unmount } = await renderReady({ onNotify })
        unmountHook = unmount
        await waitFor(() => expect(result.current.notificationsEnabled).toBe(true))
        await waitFor(() => expect(result.current.pushInitializing).toBe(false))

        let disabling!: Promise<void>
        act(() => {
          disabling = result.current.disableNotifications()
        })
        await waitFor(() => expect(mockResolveServiceWorkerRegistration).toHaveBeenCalledOnce())

        await act(async () => {
          rotateBrowserSession()
          await Promise.resolve()
        })
        expect(getConfirmedUserId(useAuthStore.getState())).toBe("7")

        await act(async () => {
          registrationRequest.resolve({
            pushManager: { getSubscription: vi.fn(async () => subscription) },
          } as unknown as ServiceWorkerRegistration)
          await disabling
        })

        expect(unsubscribe).not.toHaveBeenCalled()
        expect(mockDeleteSubscription).not.toHaveBeenCalled()
        expect(mockSetPushConsent).not.toHaveBeenCalledWith(false, { explicit: true })
        expect(onNotify).not.toHaveBeenCalled()
      } finally {
        unmountHook?.()
        localStorage.clear()
        acceptBrowserSessionGeneration()
      }
    })

    it("ignores queued topic updates after the same account rotates its browser session", async () => {
      let unmountHook: (() => void) | undefined
      try {
        setIdentity("7")
        const subscription = createSubscription("https://push.example/account-7")
        const firstWrite = deferred<undefined>()
        mockGetExistingPushSubscription.mockResolvedValue(subscription)
        mockUpdatePushTopics.mockReturnValueOnce(firstWrite.promise)
        const onNotify = vi.fn()
        const { result, unmount } = await renderReady({ onNotify })
        unmountHook = unmount
        await waitFor(() => expect(result.current.notificationsEnabled).toBe(true))
        await waitFor(() => expect(result.current.pushInitializing).toBe(false))
        await waitFor(() => expect(result.current.topicsFetching).toBe(false))

        let newsWrite!: Promise<void>
        let eventsWrite!: Promise<void>
        act(() => {
          newsWrite = result.current.handleTopicToggle("news.published")(unusedEvent, false)
        })
        await waitFor(() => expect(mockUpdatePushTopics).toHaveBeenCalledTimes(1))

        act(() => {
          eventsWrite = result.current.handleTopicToggle("events.published")(unusedEvent, false)
        })

        await act(async () => {
          rotateBrowserSession()
          await Promise.resolve()
        })
        expect(getConfirmedUserId(useAuthStore.getState())).toBe("7")

        await act(async () => {
          firstWrite.resolve(undefined)
          await newsWrite
          await eventsWrite
        })

        expect(mockUpdatePushTopics).toHaveBeenCalledTimes(1)
        expect(onNotify).not.toHaveBeenCalled()
        expect(result.current.topicState).toEqual(topicStateOf(ALL_TOPICS))
      } finally {
        unmountHook?.()
        localStorage.clear()
        acceptBrowserSessionGeneration()
      }
    })

    it("ignores a stale enableNotifications callback invoked after switching accounts", async () => {
      setIdentity("7")
      const permissionRequest = deferred<NotificationPermission>()
      const notification = {
        permission: "default" as NotificationPermission,
        requestPermission: vi.fn(() => permissionRequest.promise),
      }
      vi.stubGlobal("Notification", notification)
      const onNotify = vi.fn()
      try {
        const { result } = await renderReady({ onNotify })
        await waitFor(() => expect(result.current.pushInitializing).toBe(false))
        const staleEnable = result.current.enableNotifications

        act(() => {
          setIdentity("8")
        })
        await waitFor(() => expect(mockGetExistingPushSubscription).toHaveBeenLastCalledWith("8"))
        await waitFor(() => expect(result.current.pushInitializing).toBe(false))

        let enabling!: Promise<void>
        act(() => {
          enabling = staleEnable()
        })
        expect(result.current.pushBusy).toBe(false)
        expect(result.current.notificationsEnabled).toBe(false)
        expect(notification.requestPermission).not.toHaveBeenCalled()
        expect(mockSetPushConsent).not.toHaveBeenCalled()
        expect(onNotify).not.toHaveBeenCalled()

        await act(async () => {
          permissionRequest.resolve("default")
          await enabling
        })
      } finally {
        vi.unstubAllGlobals()
      }
    })

    it("ignores a stale disableNotifications callback invoked after switching accounts when push is unsupported", async () => {
      setIdentity("7")
      const onNotify = vi.fn()
      const { result } = await renderReady({ onNotify })
      await waitFor(() => expect(result.current.pushInitializing).toBe(false))
      const staleDisable = result.current.disableNotifications

      act(() => {
        setIdentity("8")
      })
      await waitFor(() => expect(mockGetExistingPushSubscription).toHaveBeenLastCalledWith("8"))
      await waitFor(() => expect(result.current.pushInitializing).toBe(false))

      mockIsPushSupported.mockReturnValue(false)
      await act(async () => {
        await staleDisable()
      })

      expect(result.current.pushBusy).toBe(false)
      expect(mockSetPushConsent).not.toHaveBeenCalled()
      expect(onNotify).not.toHaveBeenCalled()
    })

    it("ignores a stale handleTopicToggle callback invoked after switching accounts", async () => {
      setIdentity("7")
      mockFetchPushTopics.mockResolvedValue(serverTopics(true, ["news.published"]))
      const onNotify = vi.fn()
      const { result } = renderHook(() => usePushPreferences({ onNotify }), { wrapper })
      await waitFor(() => expect(result.current.topicsReady).toBe(true))
      await waitFor(() => expect(result.current.pushInitializing).toBe(false))
      const staleToggle = result.current.handleTopicToggle("news.published")

      act(() => {
        setIdentity("8")
      })
      await waitFor(() => expect(mockGetExistingPushSubscription).toHaveBeenLastCalledWith("8"))
      await waitFor(() => expect(result.current.topicsReady).toBe(true))
      await waitFor(() => expect(result.current.pushInitializing).toBe(false))

      await act(async () => {
        await staleToggle(unusedEvent, false)
      })

      expect(result.current.topicState["news.published"]).toBe(true)
      expect(result.current.pushBusy).toBe(false)
      expect(mockUpdatePushTopics).not.toHaveBeenCalled()
      expect(mockSetPushConsent).not.toHaveBeenCalled()
      expect(onNotify).not.toHaveBeenCalled()
    })

    it("ignores a topic response after the same account rotates its browser session", async () => {
      let unmountHook: (() => void) | undefined
      try {
        setIdentity("7")
        const topicsRequest = deferred<PushTopicsResponse>()
        mockFetchPushTopics.mockReturnValueOnce(topicsRequest.promise)
        const { result, unmount } = renderHook(() => usePushPreferences(), { wrapper })
        unmountHook = unmount
        await waitFor(() => expect(mockFetchPushTopics).toHaveBeenCalledTimes(1))

        await act(async () => {
          rotateBrowserSession()
          await Promise.resolve()
        })
        expect(getConfirmedUserId(useAuthStore.getState())).toBe("7")

        await act(async () => {
          topicsRequest.resolve(serverTopics(true, ["system.release"]))
          await topicsRequest.promise
          await Promise.resolve()
        })

        expect(mockSetPersistedTopics).not.toHaveBeenCalled()
        await waitFor(() => expect(result.current.pushInitializing).toBe(false))
      } finally {
        unmountHook?.()
        localStorage.clear()
        acceptBrowserSessionGeneration()
      }
    })

    it("detects server eviction when a second observer fetches topics after the first observer binds", async () => {
      installNotification("granted")
      const client = new QueryClient({
        defaultOptions: {
          queries: { retry: false, gcTime: 0 },
          mutations: { retry: false },
        },
      })
      const sharedWrapper = ({ children }: { children: ReactNode }) =>
        createElement(QueryClientProvider, { client }, children)
      const initialTopics = deferred<PushTopicsResponse>()
      const postBindTopics = deferred<PushTopicsResponse>()
      const evictedTopics = deferred<PushTopicsResponse>()
      let calls = 0
      mockFetchPushTopics.mockImplementation(() => {
        calls += 1
        if (calls === 1) return initialTopics.promise
        if (calls === 2) return postBindTopics.promise
        return evictedTopics.promise
      })
      mockGetExistingPushSubscription.mockResolvedValue(null)
      mockResolveServiceWorkerRegistration.mockResolvedValue({} as ServiceWorkerRegistration)
      mockEnsurePushSubscription.mockResolvedValue(createSubscription(THIS_BROWSER))

      const observer1 = renderHook(() => usePushPreferences(), { wrapper: sharedWrapper })
      const observer2 = renderHook(() => usePushPreferences(), { wrapper: sharedWrapper })
      await waitFor(() => expect(calls).toBe(1))
      await act(async () => {
        initialTopics.resolve(serverTopics(false))
        await initialTopics.promise
      })
      await waitFor(() => expect(observer1.result.current.topicsFetching).toBe(false))
      await waitFor(() => expect(observer2.result.current.topicsFetching).toBe(false))
      await waitFor(() => expect(observer1.result.current.pushInitializing).toBe(false))
      await waitFor(() => expect(observer2.result.current.pushInitializing).toBe(false))

      await act(async () => {
        await observer1.result.current.enableNotifications()
      })
      await waitFor(() => expect(observer1.result.current.notificationsEnabled).toBe(true))
      await waitFor(() => expect(calls).toBe(2))

      let observer2Fetch!: Promise<unknown>
      act(() => {
        observer2Fetch = observer2.result.current.refetchTopics({ cancelRefetch: true })
      })
      await waitFor(() => expect(calls).toBe(3))

      await act(async () => {
        evictedTopics.resolve({
          ...serverTopics(false),
          device_fingerprints: ["000000000000"],
        })
        await observer2Fetch
      })

      await waitFor(() => expect(observer1.result.current.topicsFetching).toBe(false))
      await waitFor(() => expect(observer1.result.current.notificationsEnabled).toBe(false))
    })

    it("does not let a prior user's bind sequence suppress eviction detection after switching accounts", async () => {
      setIdentity("7")
      installNotification("granted")
      const client = new QueryClient({
        defaultOptions: {
          queries: { retry: false, gcTime: 0 },
          mutations: { retry: false },
        },
      })
      const sharedWrapper = ({ children }: { children: ReactNode }) =>
        createElement(QueryClientProvider, { client }, children)
      const initialTopics = deferred<PushTopicsResponse>()
      const postBindTopics7 = deferred<PushTopicsResponse>()
      const initialTopics8 = deferred<PushTopicsResponse>()
      const evictedTopics8 = deferred<PushTopicsResponse>()
      let calls = 0
      mockFetchPushTopics.mockImplementation(() => {
        calls += 1
        if (calls === 1) return initialTopics.promise
        if (calls === 2) return postBindTopics7.promise
        if (calls === 3) return initialTopics8.promise
        return evictedTopics8.promise
      })
      mockGetExistingPushSubscription.mockImplementation(async (userId: unknown) =>
        userId === "8" ? createSubscription(THIS_BROWSER) : null
      )
      mockResolveServiceWorkerRegistration.mockResolvedValue({} as ServiceWorkerRegistration)
      mockEnsurePushSubscription.mockResolvedValue(createSubscription(THIS_BROWSER))

      const observer1 = renderHook(() => usePushPreferences(), { wrapper: sharedWrapper })
      const observer2 = renderHook(() => usePushPreferences(), { wrapper: sharedWrapper })
      await waitFor(() => expect(calls).toBe(1))
      await act(async () => {
        initialTopics.resolve(serverTopics(false))
        await initialTopics.promise
      })
      await waitFor(() => expect(observer1.result.current.topicsFetching).toBe(false))
      await waitFor(() => expect(observer2.result.current.topicsFetching).toBe(false))
      await waitFor(() => expect(observer1.result.current.pushInitializing).toBe(false))
      await waitFor(() => expect(observer2.result.current.pushInitializing).toBe(false))

      await act(async () => {
        await observer1.result.current.enableNotifications()
      })
      await waitFor(() => expect(calls).toBe(2))

      client.setQueryData(["notifications", "push-topics", "8"], serverTopics(false))
      act(() => {
        setIdentity("8")
      })
      await waitFor(() =>
        expect(
          mockGetExistingPushSubscription.mock.calls.filter(([id]) => id === "8")
        ).toHaveLength(2)
      )
      await waitFor(() => expect(observer1.result.current.notificationsEnabled).toBe(true))
      await waitFor(() => expect(observer1.result.current.pushInitializing).toBe(false))
      await waitFor(() => expect(observer2.result.current.pushInitializing).toBe(false))
      await waitFor(() => expect(calls).toBe(3))

      let observer2Fetch!: Promise<unknown>
      act(() => {
        observer2Fetch = observer2.result.current.refetchTopics({ cancelRefetch: true })
      })
      await waitFor(() => expect(calls).toBe(4))

      await act(async () => {
        evictedTopics8.resolve({
          ...serverTopics(false),
          device_fingerprints: ["000000000000"],
        })
        await observer2Fetch
      })

      await waitFor(() => expect(observer1.result.current.topicsFetching).toBe(false))
      await waitFor(() => expect(observer1.result.current.notificationsEnabled).toBe(false))
    })

    it("does not let a prior user's completed bind sequence falsely trigger eviction on a new account subscription", async () => {
      setIdentity("7")
      installNotification("granted")
      const client = new QueryClient({
        defaultOptions: {
          queries: { retry: false, gcTime: 0 },
          mutations: { retry: false },
        },
      })
      const sharedWrapper = ({ children }: { children: ReactNode }) =>
        createElement(QueryClientProvider, { client }, children)
      const preBindTopics8 = deferred<PushTopicsResponse>()
      let calls = 0
      mockFetchPushTopics.mockImplementation(() => {
        calls += 1
        if (calls <= 2) return Promise.resolve(serverTopics(false))
        return preBindTopics8.promise
      })
      mockGetExistingPushSubscription.mockResolvedValue(null)
      mockResolveServiceWorkerRegistration.mockResolvedValue({} as ServiceWorkerRegistration)
      mockEnsurePushSubscription.mockResolvedValue(createSubscription(THIS_BROWSER))

      const { result } = renderHook(() => usePushPreferences(), { wrapper: sharedWrapper })
      await waitFor(() => expect(calls).toBe(1))
      await waitFor(() => expect(result.current.topicsFetching).toBe(false))
      await waitFor(() => expect(result.current.pushInitializing).toBe(false))

      await act(async () => {
        await result.current.enableNotifications()
      })
      await waitFor(() => expect(calls).toBe(2))
      await waitFor(() => expect(result.current.topicsFetching).toBe(false))

      act(() => {
        setIdentity("8")
      })
      await waitFor(() => expect(mockGetExistingPushSubscription).toHaveBeenLastCalledWith("8"))
      await waitFor(() => expect(calls).toBe(3))
      await waitFor(() => expect(result.current.pushInitializing).toBe(false))

      await act(async () => {
        await result.current.enableNotifications()
      })
      expect(result.current.notificationsEnabled).toBe(true)

      const digest = vi.spyOn(crypto.subtle, "digest")
      try {
        await act(async () => {
          preBindTopics8.resolve({ ...serverTopics(false), device_fingerprints: [] })
          await preBindTopics8.promise
        })
        await waitFor(() => expect(result.current.topicsFetching).toBe(false))

        expect(digest).not.toHaveBeenCalled()
        expect(result.current.notificationsEnabled).toBe(true)
      } finally {
        digest.mockRestore()
      }
    })

    it("does not let a prior session's bind sequence suppress eviction detection after rotating the browser session", async () => {
      let unmountObserver1: (() => void) | undefined
      let unmountObserver2: (() => void) | undefined
      try {
        setIdentity("7")
        installNotification("granted")
        const client = new QueryClient({
          defaultOptions: {
            queries: { retry: false, gcTime: 0 },
            mutations: { retry: false },
          },
        })
        const sharedWrapper = ({ children }: { children: ReactNode }) =>
          createElement(QueryClientProvider, { client }, children)
        const initialTopics = deferred<PushTopicsResponse>()
        const postBindTopics = deferred<PushTopicsResponse>()
        const evictedTopics = deferred<PushTopicsResponse>()
        let calls = 0
        mockFetchPushTopics.mockImplementation(() => {
          calls += 1
          if (calls === 1) return initialTopics.promise
          if (calls === 2) return postBindTopics.promise
          return evictedTopics.promise
        })
        let owned = false
        mockGetExistingPushSubscription.mockImplementation(async () =>
          owned ? createSubscription(THIS_BROWSER) : null
        )
        mockResolveServiceWorkerRegistration.mockResolvedValue({} as ServiceWorkerRegistration)
        mockEnsurePushSubscription.mockResolvedValue(createSubscription(THIS_BROWSER))

        const observer1 = renderHook(() => usePushPreferences(), { wrapper: sharedWrapper })
        const observer2 = renderHook(() => usePushPreferences(), { wrapper: sharedWrapper })
        unmountObserver1 = observer1.unmount
        unmountObserver2 = observer2.unmount
        await waitFor(() => expect(calls).toBe(1))
        await act(async () => {
          initialTopics.resolve(serverTopics(false))
          await initialTopics.promise
        })
        await waitFor(() => expect(observer1.result.current.topicsFetching).toBe(false))
        await waitFor(() => expect(observer2.result.current.topicsFetching).toBe(false))
        await waitFor(() => expect(observer1.result.current.pushInitializing).toBe(false))
        await waitFor(() => expect(observer2.result.current.pushInitializing).toBe(false))

        await act(async () => {
          await observer1.result.current.enableNotifications()
        })
        await waitFor(() => expect(calls).toBe(2))

        owned = true
        mockGetExistingPushSubscription.mockClear()
        await act(async () => {
          rotateBrowserSession()
          await Promise.resolve()
        })
        await waitFor(() => expect(mockGetExistingPushSubscription).toHaveBeenCalledTimes(2))
        await waitFor(() => expect(observer1.result.current.notificationsEnabled).toBe(true))
        await waitFor(() => expect(observer1.result.current.pushInitializing).toBe(false))
        await waitFor(() => expect(observer2.result.current.pushInitializing).toBe(false))

        let observer2Fetch!: Promise<unknown>
        act(() => {
          observer2Fetch = observer2.result.current.refetchTopics({ cancelRefetch: true })
        })
        await waitFor(() => expect(calls).toBe(3))

        await act(async () => {
          evictedTopics.resolve({
            ...serverTopics(false),
            device_fingerprints: ["000000000000"],
          })
          await observer2Fetch
        })

        await waitFor(() => expect(observer1.result.current.topicsFetching).toBe(false))
        await waitFor(() => expect(observer1.result.current.notificationsEnabled).toBe(false))
      } finally {
        unmountObserver1?.()
        unmountObserver2?.()
        localStorage.clear()
        acceptBrowserSessionGeneration()
      }
    })

    it("does not let a prior session generation's bind sequence suppress eviction when epoch is unchanged", async () => {
      let unmountObserver1: (() => void) | undefined
      let unmountObserver2: (() => void) | undefined
      try {
        setIdentity("7")
        installNotification("granted")
        const client = new QueryClient({
          defaultOptions: {
            queries: { retry: false, gcTime: 0 },
            mutations: { retry: false },
          },
        })
        const sharedWrapper = ({ children }: { children: ReactNode }) =>
          createElement(QueryClientProvider, { client }, children)
        const initialTopics = deferred<PushTopicsResponse>()
        const postBindTopics = deferred<PushTopicsResponse>()
        const evictedTopics = deferred<PushTopicsResponse>()
        let calls = 0
        mockFetchPushTopics.mockImplementation(() => {
          calls += 1
          if (calls === 1) return initialTopics.promise
          if (calls === 2) return postBindTopics.promise
          return evictedTopics.promise
        })
        let owned = false
        mockGetExistingPushSubscription.mockImplementation(async () =>
          owned ? createSubscription(THIS_BROWSER) : null
        )
        mockResolveServiceWorkerRegistration.mockResolvedValue({} as ServiceWorkerRegistration)
        mockEnsurePushSubscription.mockResolvedValue(createSubscription(THIS_BROWSER))

        const observer1 = renderHook(() => usePushPreferences(), { wrapper: sharedWrapper })
        const observer2 = renderHook(() => usePushPreferences(), { wrapper: sharedWrapper })
        unmountObserver1 = observer1.unmount
        unmountObserver2 = observer2.unmount
        await waitFor(() => expect(calls).toBe(1))
        await act(async () => {
          initialTopics.resolve(serverTopics(false))
          await initialTopics.promise
        })
        await waitFor(() => expect(observer1.result.current.topicsFetching).toBe(false))
        await waitFor(() => expect(observer1.result.current.pushInitializing).toBe(false))
        await waitFor(() => expect(observer2.result.current.pushInitializing).toBe(false))

        await act(async () => {
          await observer1.result.current.enableNotifications()
        })
        await waitFor(() => expect(calls).toBe(2))

        owned = true
        mockGetExistingPushSubscription.mockClear()
        await act(async () => {
          localStorage.setItem(
            "ecosystem.session.generation.v1",
            JSON.stringify({ nonce: "next-generation-nonce", hash: null })
          )
          acceptBrowserSessionGeneration()
          await Promise.resolve()
        })
        await waitFor(() => expect(mockGetExistingPushSubscription).toHaveBeenCalledTimes(2))
        await waitFor(() => expect(observer1.result.current.notificationsEnabled).toBe(true))
        await waitFor(() => expect(observer1.result.current.pushInitializing).toBe(false))
        await waitFor(() => expect(observer2.result.current.pushInitializing).toBe(false))

        // Return to the original empty-storage scope so stale map entries would suppress eviction.
        mockGetExistingPushSubscription.mockClear()
        await act(async () => {
          localStorage.removeItem("ecosystem.session.generation.v1")
          acceptBrowserSessionGeneration()
          await Promise.resolve()
        })
        await waitFor(() => expect(mockGetExistingPushSubscription).toHaveBeenCalledTimes(2))
        await waitFor(() => expect(observer1.result.current.pushInitializing).toBe(false))
        await waitFor(() => expect(observer2.result.current.pushInitializing).toBe(false))

        let observer2Fetch!: Promise<unknown>
        act(() => {
          observer2Fetch = observer2.result.current.refetchTopics({ cancelRefetch: true })
        })
        await waitFor(() => expect(calls).toBe(3))

        await act(async () => {
          evictedTopics.resolve({
            ...serverTopics(false),
            device_fingerprints: ["000000000000"],
          })
          await observer2Fetch
        })

        await waitFor(() => expect(observer1.result.current.topicsFetching).toBe(false))
        await waitFor(() => expect(observer1.result.current.notificationsEnabled).toBe(false))
      } finally {
        unmountObserver1?.()
        unmountObserver2?.()
        localStorage.clear()
        acceptBrowserSessionGeneration()
      }
    })
  })
})
