import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from "@testing-library/react"
import { Activity, createElement, useLayoutEffect, useState, type PropsWithChildren } from "react"
import { flushSync } from "react-dom"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { acceptBrowserSessionGeneration } from "@/stores/sessionEpoch"
import { useAuthStore } from "@/stores/useAuthStore"
import type { PushTopicsResponse } from "@/types/notifications"
import type { User } from "@/types/User"

const ALL_TOPICS = [
  "news.published",
  "schedule.changed",
  "events.published",
  "chat.message.created",
  "system.release",
] as const

function serverTopics(hasPreferences: boolean, topics: string[] = []): PushTopicsResponse {
  return {
    allowed: [...ALL_TOPICS],
    topics,
    has_preferences: hasPreferences,
    updated_at: null,
  }
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function never<T>(): Promise<T> {
  return new Promise<T>(() => {})
}

function createMockSubscription(
  endpoint: string,
  unsubscribe: () => Promise<boolean> = async () => true
): PushSubscription {
  return {
    endpoint,
    expirationTime: null,
    options: {
      applicationServerKey: null,
      userVisibleOnly: true,
    },
    getKey: () => null,
    toJSON: () => ({ endpoint }),
    unsubscribe,
  }
}

function createMockRegistration(
  getSubscription: () => Promise<PushSubscription | null> = async () => null
): ServiceWorkerRegistration {
  const pushManager: PushManager = {
    getSubscription,
    permissionState: async () => "granted",
    subscribe: async () => createMockSubscription("https://push.example.invalid/subscribed"),
  }
  const registration: ServiceWorkerRegistration = Object.assign(new EventTarget(), {
    active: null,
    cookies: {
      getSubscriptions: async () => [],
      subscribe: async () => undefined,
      unsubscribe: async () => undefined,
    },
    installing: null,
    navigationPreload: {
      disable: async () => undefined,
      enable: async () => undefined,
      getState: async () => ({ enabled: false, headerValue: "" }),
      setHeaderValue: async () => undefined,
    },
    onupdatefound: null,
    pushManager,
    scope: "https://app.example.invalid/",
    sync: {
      getTags: async () => [],
      register: async () => undefined,
    },
    updateViaCache: "imports" as ServiceWorkerUpdateViaCache,
    waiting: null,
    getNotifications: async () => [],
    showNotification: async () => undefined,
    unregister: async () => true,
    update: async () => registration,
  })
  return registration
}

type MockPermissionStatus = PermissionStatus & {
  setState: (next: PermissionState) => void
}

function createMockPermissionStatus(
  initial: PermissionState,
  options?: { failRemove?: boolean }
): MockPermissionStatus {
  let current = initial
  const target = new EventTarget()
  if (options?.failRemove) {
    target.removeEventListener = () => {
      throw new Error("listener removal unavailable")
    }
  }
  const status = Object.assign(target, {
    name: "notifications",
    onchange: null,
    setState(next: PermissionState) {
      current = next
    },
  })
  Object.defineProperty(status, "state", {
    configurable: true,
    get: () => current,
  })
  return status as MockPermissionStatus
}

const mockDeleteSubscription = vi.fn<(endpoint: string) => Promise<void>>(async () => undefined)
const mockFetchPushTopics = vi.fn<() => Promise<PushTopicsResponse>>(async () =>
  serverTopics(false)
)
const mockUpdatePushTopics = vi.fn<(endpoint: string, topics: string[]) => Promise<void>>(
  async () => undefined
)

vi.mock("@/api/notifications", () => ({
  deleteSubscription: (endpoint: string) => mockDeleteSubscription(endpoint),
  fetchPushTopics: () => mockFetchPushTopics(),
  updatePushTopics: (endpoint: string, topics: string[]) => mockUpdatePushTopics(endpoint, topics),
}))

const mockLogError = vi.fn<(...args: unknown[]) => void>(() => undefined)
const mockLogWarning = vi.fn<(...args: unknown[]) => void>(() => undefined)

vi.mock("@/app/logger", () => ({
  logError: (...args: unknown[]) => mockLogError(...args),
  logWarning: (...args: unknown[]) => mockLogWarning(...args),
}))

const mockIsPushSupported = vi.fn<() => boolean>(() => true)
const mockResolveServiceWorkerRegistration = vi.fn<() => Promise<ServiceWorkerRegistration | null>>(
  async () => null
)
const mockEnsurePushSubscription = vi.fn<
  (opts?: {
    registration?: ServiceWorkerRegistration
    requestPermission?: boolean
  }) => Promise<PushSubscription | null>
>(async () => null)
const mockSetPushConsent = vi.fn<(value: boolean) => void>(() => undefined)
const mockGetPersistedTopics = vi.fn<(opts?: { userId?: string | null }) => string[] | undefined>(
  () => undefined
)
const mockGetOwnedPushSubscription = vi.fn<
  (userId: string | null) => Promise<PushSubscription | null>
>(async () => null)
const mockSetPersistedTopics = vi.fn<
  (topics: string[] | null, opts?: { userId?: string | null }) => void
>(() => undefined)

vi.mock("@/push/subscribe", () => ({
  isPushSupported: () => mockIsPushSupported(),
  resolveServiceWorkerRegistration: () => mockResolveServiceWorkerRegistration(),
  ensurePushSubscription: (opts?: {
    registration?: ServiceWorkerRegistration
    requestPermission?: boolean
  }) => mockEnsurePushSubscription(opts),
  setPushConsent: (value: boolean) => mockSetPushConsent(value),
  getPersistedTopics: (opts?: { userId?: string | null }) => mockGetPersistedTopics(opts),
  getOwnedPushSubscription: (userId: string | null) => mockGetOwnedPushSubscription(userId),
  setPersistedTopics: (topics: string[] | null, opts?: { userId?: string | null }) =>
    mockSetPersistedTopics(topics, opts),
}))

const mockIsSafariIOS = vi.fn<() => boolean>(() => false)
vi.mock("@/utils/browser", () => ({
  isSafariIOS: () => mockIsSafariIOS(),
}))

const defaultT = (key: string, opts?: Record<string, unknown>) =>
  opts && "label" in opts ? `${key}:${String(opts.label)}` : key

const defaultTranslation = {
  t: defaultT,
  i18n: { language: "en", changeLanguage: () => Promise.resolve() },
}

let activeTranslation = defaultTranslation

vi.mock("react-i18next", () => ({
  useTranslation: () => activeTranslation,
}))

import {
  usePushPreferences,
  type NotificationToast,
  type NotificationTopicKey,
} from "../usePushPreferences"

type PushPrefsResult = ReturnType<typeof usePushPreferences>

function setConfirmedUser(id: string | null) {
  const user: User | null =
    id === null
      ? null
      : {
          id,
          email: `${id}@example.invalid`,
          is_active: true,
        }
  useAuthStore.setState({ user, loading: false })
}

function createQueryClient() {
  return new QueryClient({
    defaultOptions: {
      queries: { gcTime: Infinity },
    },
  })
}

function createWrapper(client: QueryClient) {
  return function QueryWrapper({ children }: PropsWithChildren) {
    return createElement(QueryClientProvider, { client }, children)
  }
}

function installNotification(
  permission: NotificationPermission,
  requestPermission?: () => Promise<NotificationPermission>
) {
  const mockNotification = {
    permission,
    requestPermission: vi.fn(requestPermission ?? (async () => permission)),
  }
  vi.stubGlobal("Notification", mockNotification)
  return mockNotification
}

function TopicToggleHarness({
  topic,
  onState,
  onWrite,
}: {
  topic: NotificationTopicKey
  onState: (state: PushPrefsResult) => void
  onWrite?: (write: Promise<void>) => void
}) {
  const prefs = usePushPreferences()
  useLayoutEffect(() => {
    onState(prefs)
  }, [onState, prefs])
  return (
    <input
      type="checkbox"
      aria-label={topic}
      checked={prefs.topicState[topic]}
      onChange={(event) => {
        const pending = prefs.handleTopicToggle(topic)(event, event.target.checked)
        onWrite?.(pending)
      }}
    />
  )
}

function PermissionProbe({ onState }: { onState: (state: PushPrefsResult) => void }) {
  const prefs = usePushPreferences()
  useLayoutEffect(() => {
    onState(prefs)
  }, [onState, prefs])
  return <output aria-label="permission">{prefs.notificationPermission}</output>
}

type ToastCommit = {
  text: string
  severity: NotificationToast["severity"]
  switchChecked: boolean
}

function PushToastHarness({
  onToastCommit,
  onState,
}: {
  onToastCommit: (commit: ToastCommit) => void
  onState: (state: PushPrefsResult) => void
}) {
  const [toastText, setToastText] = useState("")
  const prefs = usePushPreferences({
    onNotify: (toast) => {
      flushSync(() => {
        setToastText(toast.text)
      })
      const toggle = screen.getByRole("switch", { name: "Push notifications" })
      onToastCommit({
        text: toast.text,
        severity: toast.severity,
        switchChecked: toggle.getAttribute("aria-checked") === "true",
      })
    },
  })
  useLayoutEffect(() => {
    onState(prefs)
  }, [onState, prefs])
  return (
    <div>
      <button
        type="button"
        role="switch"
        aria-label="Push notifications"
        aria-checked={prefs.notificationsEnabled}
      >
        Push notifications
      </button>
      <output>{toastText}</output>
    </div>
  )
}

function renderPushToastHarness(client: QueryClient) {
  let latest: PushPrefsResult | undefined
  const commits: ToastCommit[] = []
  render(
    <QueryClientProvider client={client}>
      <PushToastHarness
        onState={(state) => {
          latest = state
        }}
        onToastCommit={(commit) => {
          commits.push(commit)
        }}
      />
    </QueryClientProvider>
  )
  const getLatest = (): PushPrefsResult => {
    if (!latest) {
      throw new Error("PushToastHarness did not commit hook state")
    }
    return latest
  }
  const toggle = screen.getByRole("switch", { name: "Push notifications" })
  return { getLatest, commits, toggle }
}

describe("usePushPreferences behavioral contracts", () => {
  let originalPermissions: PropertyDescriptor | undefined

  beforeEach(() => {
    vi.clearAllMocks()
    localStorage.clear()
    acceptBrowserSessionGeneration()
    originalPermissions = Object.getOwnPropertyDescriptor(navigator, "permissions")
    Reflect.deleteProperty(navigator, "permissions")
    activeTranslation = defaultTranslation
    mockIsPushSupported.mockReturnValue(true)
    mockResolveServiceWorkerRegistration.mockResolvedValue(null)
    mockEnsurePushSubscription.mockResolvedValue(null)
    mockGetPersistedTopics.mockReturnValue(undefined)
    mockGetOwnedPushSubscription.mockResolvedValue(null)
    mockIsSafariIOS.mockReturnValue(false)
    mockFetchPushTopics.mockReturnValue(never())
    mockUpdatePushTopics.mockResolvedValue(undefined)
    mockDeleteSubscription.mockResolvedValue(undefined)
    setConfirmedUser("user-7")
    installNotification("default")
  })

  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
    if (originalPermissions) {
      Object.defineProperty(navigator, "permissions", originalPermissions)
    } else {
      Reflect.deleteProperty(navigator, "permissions")
    }
    localStorage.clear()
    acceptBrowserSessionGeneration()
  })

  it("preserves local topic state when a stale server answer arrives during an in-flight write", async () => {
    const client = createQueryClient()
    const sub = createMockSubscription("https://push.example.invalid/in-flight")
    mockFetchPushTopics
      .mockResolvedValueOnce(serverTopics(true, ["news.published", "events.published"]))
      .mockResolvedValue(serverTopics(true, ["events.published"]))
    mockGetOwnedPushSubscription.mockResolvedValue(sub)
    const pendingWrite = deferred<void>()
    mockUpdatePushTopics.mockReturnValueOnce(pendingWrite.promise)

    let latest: PushPrefsResult | undefined
    let writePromise: Promise<void> | undefined
    render(
      <QueryClientProvider client={client}>
        <TopicToggleHarness
          topic="news.published"
          onState={(state) => {
            latest = state
          }}
          onWrite={(write) => {
            writePromise = write
          }}
        />
      </QueryClientProvider>
    )

    await waitFor(() => {
      expect(latest?.topicsReady).toBe(true)
      expect(latest?.notificationsEnabled).toBe(true)
    })

    const checkbox = screen.getByRole("checkbox", { name: "news.published" })
    expect(checkbox).toBeChecked()
    expect(latest?.topicState["schedule.changed"]).toBe(false)

    fireEvent.click(checkbox)
    await waitFor(() => expect(mockUpdatePushTopics).toHaveBeenCalledOnce())
    expect(checkbox).not.toBeChecked()

    act(() => {
      client.setQueryData(
        ["notifications", "push-topics", "user-7"],
        serverTopics(true, [...ALL_TOPICS])
      )
    })

    expect(checkbox).not.toBeChecked()
    expect(latest?.topicState["news.published"]).toBe(false)
    expect(latest?.topicState["schedule.changed"]).toBe(false)

    await act(async () => {
      pendingWrite.resolve(undefined)
      await writePromise
    })
    await waitFor(() => expect(mockFetchPushTopics).toHaveBeenCalledTimes(2))
    client.clear()
  })

  it("invalidates notification queries on the replacement QueryClient after provider swap", async () => {
    installNotification("granted")
    mockResolveServiceWorkerRegistration.mockResolvedValue(createMockRegistration())
    mockEnsurePushSubscription.mockResolvedValue(
      createMockSubscription("https://push.example.invalid/swap")
    )

    const clientA = createQueryClient()
    const clientB = createQueryClient()
    clientA.setQueryData(["users", "me"], { id: "user-7" })
    clientB.setQueryData(["users", "me"], { id: "user-7" })
    clientB.setQueryData(["notifications", "list"], [])

    let latest: PushPrefsResult | undefined
    function Probe() {
      const prefs = usePushPreferences()
      useLayoutEffect(() => {
        latest = prefs
      }, [prefs])
      return null
    }

    const rendered = render(
      <QueryClientProvider client={clientA}>
        <Probe />
      </QueryClientProvider>
    )

    await waitFor(() => expect(latest?.pushInitializing).toBe(false))

    rendered.rerender(
      <QueryClientProvider client={clientB}>
        <Probe />
      </QueryClientProvider>
    )

    await act(async () => {
      await latest?.enableNotifications()
    })

    expect(clientB.getQueryState(["users", "me"])?.isInvalidated).toBe(true)
    expect(clientB.getQueryState(["notifications", "list"])?.isInvalidated).toBe(true)
    expect(clientA.getQueryState(["users", "me"])?.isInvalidated).toBe(false)

    clientA.clear()
    clientB.clear()
  })

  it("recomputes permissionText when notificationPermission or translation function changes", async () => {
    const client = createQueryClient()
    const notification = installNotification("default", async () => {
      notification.permission = "granted"
      return "granted"
    })
    mockResolveServiceWorkerRegistration.mockResolvedValue(createMockRegistration())
    mockEnsurePushSubscription.mockResolvedValue(
      createMockSubscription("https://push.example.invalid/perm")
    )

    const { result, rerender } = renderHook(() => usePushPreferences(), {
      wrapper: createWrapper(client),
    })

    expect(result.current.permissionText).toBe("notifications:permission.default")
    await waitFor(() => expect(result.current.pushInitializing).toBe(false))

    await act(async () => {
      await result.current.enableNotifications()
    })

    expect(result.current.permissionText).toBe("notifications:permission.granted")

    activeTranslation = {
      ...defaultTranslation,
      t: (key: string) => `localized:${key}`,
    }
    rerender()

    expect(result.current.permissionText).toBe("localized:notifications:permission.granted")
    await waitFor(() => expect(result.current.pushInitializing).toBe(false))
    client.clear()
  })

  it("joins selected topic labels with a comma and space and omits empty labels", async () => {
    const client = createQueryClient()
    mockFetchPushTopics.mockResolvedValue(
      serverTopics(true, ["news.published", "events.published"])
    )

    const { result, rerender } = renderHook(() => usePushPreferences(), {
      wrapper: createWrapper(client),
    })

    await waitFor(() => expect(result.current.topicsReady).toBe(true))
    expect(result.current.selectedTopicsDescription).toBe(
      "notifications:topics.newsPublished, notifications:topics.eventsPublished"
    )

    activeTranslation = {
      ...defaultTranslation,
      t: (key: string) => (key === "notifications:topics.newsPublished" ? "" : "Events"),
    }
    rerender()

    expect(result.current.selectedTopicsDescription).toBe("Events")
    await waitFor(() => expect(result.current.pushInitializing).toBe(false))
    client.clear()
  })

  it("shows optimistic enabled state while enableNotifications is pending", async () => {
    const client = createQueryClient()
    installNotification("granted")
    const pendingReg = deferred<ServiceWorkerRegistration | null>()
    mockResolveServiceWorkerRegistration.mockReturnValueOnce(pendingReg.promise)

    const { result } = renderHook(() => usePushPreferences(), {
      wrapper: createWrapper(client),
    })
    await waitFor(() => expect(result.current.pushInitializing).toBe(false))
    expect(result.current.notificationsEnabled).toBe(false)

    let enabling!: Promise<void>
    act(() => {
      enabling = result.current.enableNotifications()
    })

    expect(result.current.notificationsEnabled).toBe(true)
    expect(result.current.pushBusy).toBe(true)

    await act(async () => {
      pendingReg.resolve(null)
      await enabling
    })
    expect(result.current.notificationsEnabled).toBe(false)
    expect(result.current.pushBusy).toBe(false)
    client.clear()
  })

  it("skips Notification.requestPermission when permission is already granted", async () => {
    const client = createQueryClient()
    const notification = installNotification("granted", async () => "denied")
    mockResolveServiceWorkerRegistration.mockResolvedValue(createMockRegistration())
    mockEnsurePushSubscription.mockResolvedValue(
      createMockSubscription("https://push.example.invalid/already-granted")
    )
    const onNotify = vi.fn()

    const { result } = renderHook(() => usePushPreferences({ onNotify }), {
      wrapper: createWrapper(client),
    })
    await waitFor(() => expect(result.current.pushInitializing).toBe(false))

    await act(async () => {
      await result.current.enableNotifications()
    })

    expect(notification.requestPermission).not.toHaveBeenCalled()
    expect(result.current.notificationsEnabled).toBe(true)
    expect(onNotify).toHaveBeenCalledWith({
      text: "notifications:messages.enabled",
      severity: "success",
    })
    client.clear()
  })

  it("updates notificationPermission when the user denies the permission prompt", async () => {
    const client = createQueryClient()
    installNotification("default", async () => "denied")

    const { result } = renderHook(() => usePushPreferences(), {
      wrapper: createWrapper(client),
    })
    await waitFor(() => expect(result.current.pushInitializing).toBe(false))
    expect(result.current.notificationPermission).toBe("default")

    await act(async () => {
      await result.current.enableNotifications()
    })

    expect(result.current.notificationPermission).toBe("denied")
    expect(result.current.permissionText).toBe("notifications:permission.denied")
    client.clear()
  })

  it("clears a prior pushSubscription when re-enabling yields no subscription", async () => {
    const client = createQueryClient()
    const existing = createMockSubscription("https://push.example.invalid/existing")
    installNotification("granted")
    mockGetOwnedPushSubscription.mockResolvedValue(existing)
    mockResolveServiceWorkerRegistration.mockResolvedValue(createMockRegistration())
    mockEnsurePushSubscription.mockResolvedValue(null)

    const { result } = renderHook(() => usePushPreferences(), {
      wrapper: createWrapper(client),
    })
    await waitFor(() => expect(result.current.pushSubscription).toBe(existing))

    await act(async () => {
      await result.current.enableNotifications()
    })

    expect(result.current.pushSubscription).toBeNull()
    expect(result.current.notificationsEnabled).toBe(false)
    client.clear()
  })

  it("stores the returned subscription when permission changed away from granted mid-subscribe", async () => {
    const client = createQueryClient()
    const notification = installNotification("granted")
    const created = createMockSubscription("https://push.example.invalid/revoked-midway")
    mockResolveServiceWorkerRegistration.mockResolvedValue(createMockRegistration())
    mockEnsurePushSubscription.mockImplementation(async () => {
      notification.permission = "denied"
      return created
    })

    const { result } = renderHook(() => usePushPreferences(), {
      wrapper: createWrapper(client),
    })
    await waitFor(() => expect(result.current.pushInitializing).toBe(false))

    await act(async () => {
      await result.current.enableNotifications()
    })

    expect(result.current.pushSubscription).toBe(created)
    expect(result.current.notificationPermission).toBe("denied")
    client.clear()
  })

  it("clears optimistic enabled state on enable success so another unsubscribed account shows disabled", async () => {
    const client = createQueryClient()
    installNotification("granted")
    mockResolveServiceWorkerRegistration.mockResolvedValue(createMockRegistration())
    const sub = createMockSubscription("https://push.example.invalid/user-7")
    mockEnsurePushSubscription.mockResolvedValue(sub)
    mockGetOwnedPushSubscription.mockResolvedValue(null)

    const { result } = renderHook(() => usePushPreferences(), {
      wrapper: createWrapper(client),
    })
    await waitFor(() => expect(result.current.pushInitializing).toBe(false))

    await act(async () => {
      await result.current.enableNotifications()
    })
    expect(result.current.notificationsEnabled).toBe(true)

    act(() => {
      setConfirmedUser("user-8")
    })

    await waitFor(() => {
      expect(result.current.pushInitializing).toBe(false)
      expect(result.current.pushSubscription).toBeNull()
    })
    expect(result.current.notificationsEnabled).toBe(false)
    client.clear()
  })

  it("shows optimistic disabled and busy states while disableNotifications is pending, then resets busy", async () => {
    const client = createQueryClient()
    const sub = createMockSubscription("https://push.example.invalid/active")
    mockGetOwnedPushSubscription.mockResolvedValue(sub)
    const pendingReg = deferred<ServiceWorkerRegistration | null>()
    mockResolveServiceWorkerRegistration.mockReturnValueOnce(pendingReg.promise)

    const { result } = renderHook(() => usePushPreferences(), {
      wrapper: createWrapper(client),
    })
    await waitFor(() => expect(result.current.notificationsEnabled).toBe(true))

    let disabling!: Promise<void>
    act(() => {
      disabling = result.current.disableNotifications()
    })

    expect(result.current.notificationsEnabled).toBe(false)
    expect(result.current.pushBusy).toBe(true)

    await act(async () => {
      pendingReg.resolve(createMockRegistration(async () => sub))
      await disabling
    })

    expect(result.current.pushBusy).toBe(false)
    expect(result.current.notificationsEnabled).toBe(false)
    client.clear()
  })

  it("clears an active subscription when disabling after push becomes unsupported", async () => {
    const client = createQueryClient()
    const sub = createMockSubscription("https://push.example.invalid/before-unsupported")
    mockGetOwnedPushSubscription.mockResolvedValue(sub)

    const { result } = renderHook(() => usePushPreferences(), {
      wrapper: createWrapper(client),
    })
    await waitFor(() => expect(result.current.pushSubscription).toBe(sub))

    mockIsPushSupported.mockReturnValue(false)
    await act(async () => {
      await result.current.disableNotifications()
    })

    expect(result.current.pushSubscription).toBeNull()
    expect(result.current.notificationsEnabled).toBe(false)
    client.clear()
  })

  it("clears optimistic disabled override after an unsupported disable so a later detected subscription shows enabled", async () => {
    const client = createQueryClient()
    mockIsPushSupported.mockReturnValue(false)

    const { result } = renderHook(() => usePushPreferences(), {
      wrapper: createWrapper(client),
    })
    await waitFor(() => expect(result.current.pushSupported).toBe(false))

    await act(async () => {
      await result.current.disableNotifications()
    })

    const nextSub = createMockSubscription("https://push.example.invalid/user-8")
    mockIsPushSupported.mockReturnValue(true)
    mockGetOwnedPushSubscription.mockResolvedValue(nextSub)

    act(() => {
      setConfirmedUser("user-8")
    })

    await waitFor(() => expect(result.current.pushSubscription).toBe(nextSub))
    expect(result.current.notificationsEnabled).toBe(true)
    client.clear()
  })

  it("clears a prior pushSubscription when the service worker reports no active subscription on disable", async () => {
    const client = createQueryClient()
    const sub = createMockSubscription("https://push.example.invalid/stale-local")
    mockGetOwnedPushSubscription.mockResolvedValue(sub)
    mockResolveServiceWorkerRegistration.mockResolvedValue(createMockRegistration(async () => null))

    const { result } = renderHook(() => usePushPreferences(), {
      wrapper: createWrapper(client),
    })
    await waitFor(() => expect(result.current.pushSubscription).toBe(sub))

    await act(async () => {
      await result.current.disableNotifications()
    })

    expect(result.current.pushSubscription).toBeNull()
    expect(result.current.notificationsEnabled).toBe(false)
    client.clear()
  })

  it("reverts optimistic disabled state and clears busy when disableNotifications throws", async () => {
    const client = createQueryClient()
    const sub = createMockSubscription("https://push.example.invalid/still-active")
    mockGetOwnedPushSubscription.mockResolvedValue(sub)
    mockResolveServiceWorkerRegistration.mockRejectedValue(new Error("sw failure"))

    const { result } = renderHook(() => usePushPreferences(), {
      wrapper: createWrapper(client),
    })
    await waitFor(() => expect(result.current.notificationsEnabled).toBe(true))

    await act(async () => {
      await result.current.disableNotifications()
    })

    expect(result.current.notificationsEnabled).toBe(true)
    expect(result.current.pushBusy).toBe(false)
    client.clear()
  })

  it("delivers disableNotifications toast through the latest onNotify callback after rerender", async () => {
    const client = createQueryClient()
    const first = vi.fn()
    const latest = vi.fn()
    mockResolveServiceWorkerRegistration.mockResolvedValue(null)

    const { result, rerender } = renderHook(
      ({ onNotify }: { onNotify: typeof first }) => usePushPreferences({ onNotify }),
      {
        wrapper: createWrapper(client),
        initialProps: { onNotify: first },
      }
    )
    await waitFor(() => expect(result.current.pushInitializing).toBe(false))

    rerender({ onNotify: latest })
    await act(async () => {
      await result.current.disableNotifications()
    })

    expect(latest).toHaveBeenCalledWith({
      text: "notifications:messages.workerUnavailable",
      severity: "warning",
    })
    expect(first).not.toHaveBeenCalled()
    client.clear()
  })

  it("cancels only push-topics queries on topic toggle without aborting unrelated queries", async () => {
    const client = createQueryClient()
    const sub = createMockSubscription("https://push.example.invalid/cancel-scope")
    mockFetchPushTopics.mockResolvedValue(serverTopics(true, [...ALL_TOPICS]))
    mockGetOwnedPushSubscription.mockResolvedValue(sub)

    let unrelatedSignal: AbortSignal | undefined
    const pendingUnrelated = deferred<string>()
    const unrelatedFetch = client.fetchQuery({
      queryKey: ["schedule", "today"],
      queryFn: ({ signal }) => {
        unrelatedSignal = signal
        return pendingUnrelated.promise
      },
    })

    let latest: PushPrefsResult | undefined
    let writePromise: Promise<void> | undefined
    render(
      <QueryClientProvider client={client}>
        <TopicToggleHarness
          topic="news.published"
          onState={(state) => {
            latest = state
          }}
          onWrite={(write) => {
            writePromise = write
          }}
        />
      </QueryClientProvider>
    )

    await waitFor(() => {
      expect(latest?.topicsReady).toBe(true)
      expect(latest?.notificationsEnabled).toBe(true)
    })

    fireEvent.click(screen.getByRole("checkbox", { name: "news.published" }))
    await act(async () => {
      await writePromise
    })

    expect(unrelatedSignal?.aborted).toBe(false)
    pendingUnrelated.resolve("schedule-ready")
    await expect(unrelatedFetch).resolves.toBe("schedule-ready")
    client.clear()
  })

  it("mounts without throwing when navigator is unavailable", async () => {
    const client = createQueryClient()
    vi.stubGlobal("navigator", undefined)
    expect(typeof navigator).toBe("undefined")

    const { result } = renderHook(() => usePushPreferences(), {
      wrapper: createWrapper(client),
    })

    await waitFor(() => expect(result.current.pushInitializing).toBe(false))
    expect(result.current.notificationPermission).toBe("default")
    client.clear()
  })

  it("reacts to real change events on PermissionStatus", async () => {
    const client = createQueryClient()
    const status = createMockPermissionStatus("granted")
    Object.defineProperty(navigator, "permissions", {
      configurable: true,
      value: { query: vi.fn(async () => status) },
    })

    const { result } = renderHook(() => usePushPreferences(), {
      wrapper: createWrapper(client),
    })

    await waitFor(() => expect(result.current.notificationPermission).toBe("granted"))

    status.setState("denied")
    act(() => {
      status.dispatchEvent(new Event("change"))
    })

    expect(result.current.notificationPermission).toBe("denied")
    client.clear()
  })

  it("handles prompt permission status and keeps listening when Notification global is absent", async () => {
    const client = createQueryClient()
    vi.stubGlobal("Notification", undefined)
    const status = createMockPermissionStatus("prompt")
    const pendingQuery = deferred<PermissionStatus>()
    Object.defineProperty(navigator, "permissions", {
      configurable: true,
      value: { query: vi.fn(() => pendingQuery.promise) },
    })

    const { result } = renderHook(() => usePushPreferences(), {
      wrapper: createWrapper(client),
    })

    await act(async () => {
      pendingQuery.resolve(status)
    })
    expect(result.current.notificationPermission).toBe("default")

    status.setState("granted")
    act(() => {
      status.dispatchEvent(new Event("change"))
    })

    expect(result.current.notificationPermission).toBe("granted")
    client.clear()
  })

  it("ignores stale permission change events from a prior effect after Activity hide and reveal", async () => {
    const client = createQueryClient()
    const firstStatus = createMockPermissionStatus("denied", { failRemove: true })
    const secondStatus = createMockPermissionStatus("granted")
    const query = vi
      .fn<() => Promise<PermissionStatus>>()
      .mockResolvedValueOnce(firstStatus)
      .mockResolvedValueOnce(secondStatus)
    Object.defineProperty(navigator, "permissions", {
      configurable: true,
      value: { query },
    })

    let latest: PushPrefsResult | undefined
    const rendered = render(
      <QueryClientProvider client={client}>
        <Activity mode="visible">
          <PermissionProbe
            onState={(state) => {
              latest = state
            }}
          />
        </Activity>
      </QueryClientProvider>
    )

    await waitFor(() => expect(latest?.notificationPermission).toBe("denied"))

    rendered.rerender(
      <QueryClientProvider client={client}>
        <Activity mode="hidden">
          <PermissionProbe
            onState={(state) => {
              latest = state
            }}
          />
        </Activity>
      </QueryClientProvider>
    )

    rendered.rerender(
      <QueryClientProvider client={client}>
        <Activity mode="visible">
          <PermissionProbe
            onState={(state) => {
              latest = state
            }}
          />
        </Activity>
      </QueryClientProvider>
    )

    await waitFor(() => expect(latest?.notificationPermission).toBe("granted"))

    firstStatus.setState("denied")
    act(() => {
      firstStatus.dispatchEvent(new Event("change"))
    })

    expect(latest?.notificationPermission).toBe("granted")
    client.clear()
  })

  it("clears prior subscription and skips ownership lookup when push becomes unsupported on account switch", async () => {
    const client = createQueryClient()
    const user7Sub = createMockSubscription("https://push.example.invalid/user-7")
    const unexpectedSub = createMockSubscription("https://push.example.invalid/unexpected")
    mockGetOwnedPushSubscription.mockResolvedValueOnce(user7Sub)

    const { result } = renderHook(() => usePushPreferences(), {
      wrapper: createWrapper(client),
    })

    await waitFor(() => expect(result.current.pushSubscription).toBe(user7Sub))
    await waitFor(() => expect(result.current.pushInitializing).toBe(false))

    mockIsPushSupported.mockReturnValue(false)
    mockGetOwnedPushSubscription.mockClear()
    mockGetOwnedPushSubscription.mockResolvedValue(unexpectedSub)

    act(() => {
      setConfirmedUser("user-8")
    })

    await waitFor(() => expect(result.current.pushSupported).toBe(false))
    expect(result.current.pushSubscription).toBeNull()
    expect(result.current.notificationsEnabled).toBe(false)
    expect(mockGetOwnedPushSubscription).not.toHaveBeenCalled()
    client.clear()
  })

  it("sets pushInitializing true while subscription detection is pending after an account switch", async () => {
    const client = createQueryClient()
    mockGetOwnedPushSubscription.mockResolvedValueOnce(null)

    const { result } = renderHook(() => usePushPreferences(), {
      wrapper: createWrapper(client),
    })
    await waitFor(() => expect(result.current.pushInitializing).toBe(false))

    const pendingUser8 = deferred<PushSubscription | null>()
    mockGetOwnedPushSubscription.mockReturnValueOnce(pendingUser8.promise)

    act(() => {
      setConfirmedUser("user-8")
    })

    expect(result.current.pushInitializing).toBe(true)

    await act(async () => {
      pendingUser8.resolve(null)
      await pendingUser8.promise
    })
    expect(result.current.pushInitializing).toBe(false)
    client.clear()
  })

  it("ignores a late subscription resolution from a previous account after switching accounts", async () => {
    const client = createQueryClient()
    const pendingUser7 = deferred<PushSubscription | null>()
    mockGetOwnedPushSubscription
      .mockReturnValueOnce(pendingUser7.promise)
      .mockResolvedValueOnce(null)

    const { result } = renderHook(() => usePushPreferences(), {
      wrapper: createWrapper(client),
    })

    act(() => {
      setConfirmedUser("user-8")
    })

    await waitFor(() => expect(result.current.pushInitializing).toBe(false))
    expect(result.current.pushSubscription).toBeNull()

    await act(async () => {
      pendingUser7.resolve(createMockSubscription("https://push.example.invalid/stale-user-7"))
      await pendingUser7.promise
    })

    expect(result.current.pushSubscription).toBeNull()
    expect(result.current.notificationsEnabled).toBe(false)
    client.clear()
  })

  it("keeps pushInitializing true when a previous account detection finishes while the active account is still detecting", async () => {
    const client = createQueryClient()
    const pendingUser7 = deferred<PushSubscription | null>()
    const pendingUser8 = deferred<PushSubscription | null>()
    mockGetOwnedPushSubscription
      .mockReturnValueOnce(pendingUser7.promise)
      .mockReturnValueOnce(pendingUser8.promise)

    const { result } = renderHook(() => usePushPreferences(), {
      wrapper: createWrapper(client),
    })

    act(() => {
      setConfirmedUser("user-8")
    })

    await act(async () => {
      pendingUser7.resolve(null)
      await pendingUser7.promise
    })

    expect(result.current.pushInitializing).toBe(true)

    await act(async () => {
      pendingUser8.resolve(null)
      await pendingUser8.promise
    })

    expect(result.current.pushInitializing).toBe(false)
    client.clear()
  })

  it("reverts the optimistic enabled switch before the denied-permission toast commits", async () => {
    const client = createQueryClient()
    const pendingPermission = deferred<NotificationPermission>()
    installNotification("default", () => pendingPermission.promise)

    const { getLatest, commits, toggle } = renderPushToastHarness(client)
    await waitFor(() => expect(getLatest().pushInitializing).toBe(false))
    expect(toggle).toHaveAttribute("aria-checked", "false")

    let enabling!: Promise<void>
    act(() => {
      enabling = getLatest().enableNotifications()
    })
    expect(toggle).toHaveAttribute("aria-checked", "true")

    await act(async () => {
      pendingPermission.resolve("denied")
      await enabling
    })

    expect(commits).toEqual([
      {
        text: "notifications:messages.enableInSettings",
        severity: "info",
        switchChecked: false,
      },
    ])
    expect(screen.getByRole("status")).toHaveTextContent("notifications:messages.enableInSettings")
    client.clear()
  })

  it("reverts the optimistic enabled switch before the workerNotReady toast commits", async () => {
    const client = createQueryClient()
    installNotification("granted")
    const pendingReg = deferred<ServiceWorkerRegistration | null>()
    mockResolveServiceWorkerRegistration.mockReturnValueOnce(pendingReg.promise)

    const { getLatest, commits, toggle } = renderPushToastHarness(client)
    await waitFor(() => expect(getLatest().pushInitializing).toBe(false))

    let enabling!: Promise<void>
    act(() => {
      enabling = getLatest().enableNotifications()
    })
    expect(toggle).toHaveAttribute("aria-checked", "true")

    await act(async () => {
      pendingReg.resolve(null)
      await enabling
    })

    expect(commits).toEqual([
      {
        text: "notifications:messages.workerNotReady",
        severity: "info",
        switchChecked: false,
      },
    ])
    client.clear()
  })

  it("reverts the optimistic enabled switch before the subscriptionFailed toast commits", async () => {
    const client = createQueryClient()
    installNotification("granted")
    mockResolveServiceWorkerRegistration.mockResolvedValue(createMockRegistration())
    const pendingSub = deferred<PushSubscription | null>()
    mockEnsurePushSubscription.mockReturnValueOnce(pendingSub.promise)

    const { getLatest, commits, toggle } = renderPushToastHarness(client)
    await waitFor(() => expect(getLatest().pushInitializing).toBe(false))

    let enabling!: Promise<void>
    act(() => {
      enabling = getLatest().enableNotifications()
    })
    expect(toggle).toHaveAttribute("aria-checked", "true")

    await act(async () => {
      pendingSub.resolve(null)
      await enabling
    })

    expect(commits).toEqual([
      {
        text: "notifications:messages.subscriptionFailed",
        severity: "error",
        switchChecked: false,
      },
    ])
    client.clear()
  })

  it("reverts the optimistic enabled switch before the revoked-permission toast commits", async () => {
    const client = createQueryClient()
    const notification = installNotification("granted")
    mockResolveServiceWorkerRegistration.mockResolvedValue(createMockRegistration())
    const pendingSub = deferred<PushSubscription | null>()
    const created = createMockSubscription("https://push.example.invalid/revoked-before-toast")
    mockEnsurePushSubscription.mockReturnValueOnce(pendingSub.promise)

    const { getLatest, commits, toggle } = renderPushToastHarness(client)
    await waitFor(() => expect(getLatest().pushInitializing).toBe(false))

    let enabling!: Promise<void>
    act(() => {
      enabling = getLatest().enableNotifications()
    })
    expect(toggle).toHaveAttribute("aria-checked", "true")

    await act(async () => {
      notification.permission = "denied"
      pendingSub.resolve(created)
      await enabling
    })

    expect(commits).toEqual([
      {
        text: "notifications:messages.enableInSettings",
        severity: "info",
        switchChecked: false,
      },
    ])
    expect(getLatest().pushSubscription).toBe(created)
    client.clear()
  })

  it("reverts the optimistic enabled switch before the enableFailed error toast commits", async () => {
    const client = createQueryClient()
    installNotification("granted")
    const pendingReg = deferred<ServiceWorkerRegistration | null>()
    mockResolveServiceWorkerRegistration.mockReturnValueOnce(pendingReg.promise)

    const { getLatest, commits, toggle } = renderPushToastHarness(client)
    await waitFor(() => expect(getLatest().pushInitializing).toBe(false))

    let enabling!: Promise<void>
    act(() => {
      enabling = getLatest().enableNotifications()
    })
    expect(toggle).toHaveAttribute("aria-checked", "true")

    await act(async () => {
      pendingReg.reject(new Error("service worker crashed"))
      await enabling
    })

    expect(commits).toEqual([
      {
        text: "notifications:messages.enableFailed",
        severity: "error",
        switchChecked: false,
      },
    ])
    client.clear()
  })

  it("reverts the optimistic disabled switch before the workerUnavailable warning toast commits", async () => {
    const client = createQueryClient()
    const sub = createMockSubscription("https://push.example.invalid/active-before-worker-missing")
    mockGetOwnedPushSubscription.mockResolvedValue(sub)
    const pendingReg = deferred<ServiceWorkerRegistration | null>()
    mockResolveServiceWorkerRegistration.mockReturnValueOnce(pendingReg.promise)

    const { getLatest, commits, toggle } = renderPushToastHarness(client)
    await waitFor(() => expect(toggle).toHaveAttribute("aria-checked", "true"))

    let disabling!: Promise<void>
    act(() => {
      disabling = getLatest().disableNotifications()
    })
    expect(toggle).toHaveAttribute("aria-checked", "false")

    await act(async () => {
      pendingReg.resolve(null)
      await disabling
    })

    expect(commits).toEqual([
      {
        text: "notifications:messages.workerUnavailable",
        severity: "warning",
        switchChecked: true,
      },
    ])
    client.clear()
  })
})
