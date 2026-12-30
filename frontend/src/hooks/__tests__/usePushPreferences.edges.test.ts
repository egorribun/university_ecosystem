import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act, cleanup, renderHook, waitFor } from "@testing-library/react"
import { AxiosError } from "axios"
import { createElement, type ChangeEvent, type PropsWithChildren } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { acceptBrowserSessionGeneration } from "@/stores/sessionEpoch"
import { useAuthStore } from "@/stores/useAuthStore"
import { deferred } from "@/tests/helpers/testHarness"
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

function never<T>(): Promise<T> {
  return new Promise<T>(() => {})
}

function offline() {
  return new AxiosError("Network Error", "ERR_NETWORK")
}

function answered(status: number) {
  return Object.assign(new AxiosError("Request failed"), { response: { status } })
}

function createMockSubscription(endpoint: string): PushSubscription {
  return {
    endpoint,
    expirationTime: null,
    options: {
      applicationServerKey: null,
      userVisibleOnly: true,
    },
    getKey: () => null,
    toJSON: () => ({ endpoint }),
    unsubscribe: async () => true,
  }
}

const mockDeleteSubscription = vi.fn<(endpoint: string) => Promise<void>>(async () => undefined)
const mockFetchPushTopics = vi.fn<() => Promise<PushTopicsResponse>>(async () =>
  serverTopics(false)
)
const mockUpdatePushTopics = vi.fn<(topics: string[]) => Promise<void>>(async () => undefined)

vi.mock("@/api/notifications", () => ({
  deleteSubscription: (endpoint: string) => mockDeleteSubscription(endpoint),
  fetchPushTopics: () => mockFetchPushTopics(),
  updatePushTopics: (topics: string[]) => mockUpdatePushTopics(topics),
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
const mockEnsurePushSubscription = vi.fn<() => Promise<PushSubscription | null>>(async () => null)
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
  ensurePushSubscription: () => mockEnsurePushSubscription(),
  setPushConsent: (value: boolean) => mockSetPushConsent(value),
  getPersistedTopics: (opts?: { userId?: string | null }) => mockGetPersistedTopics(opts),
  getOwnedPushSubscription: (userId: string | null) => mockGetOwnedPushSubscription(userId),
  setPersistedTopics: (topics: string[] | null, opts?: { userId?: string | null }) =>
    mockSetPersistedTopics(topics, opts),
}))

const stableT = (key: string) => key
const stableTranslation = {
  t: stableT,
  i18n: { language: "en", changeLanguage: () => Promise.resolve() },
}

vi.mock("react-i18next", () => ({
  useTranslation: () => stableTranslation,
}))

import { usePushPreferences } from "../usePushPreferences"

function setConfirmedUser(id: string) {
  const user: User = {
    id,
    email: `${id}@example.invalid`,
    is_active: true,
  }
  useAuthStore.setState({ user, loading: false })
}

function createQueryClient(options?: { retry: number; retryDelay: number }) {
  return new QueryClient({
    defaultOptions: {
      queries: options
        ? { retry: options.retry, retryDelay: options.retryDelay, gcTime: Infinity }
        : { retry: false, gcTime: Infinity },
    },
  })
}

function createWrapper(client: QueryClient) {
  return function QueryWrapper({ children }: PropsWithChildren) {
    return createElement(QueryClientProvider, { client }, children)
  }
}

describe("usePushPreferences edge contracts", () => {
  let originalPermissions: PropertyDescriptor | undefined

  beforeEach(() => {
    vi.resetAllMocks()
    localStorage.clear()
    acceptBrowserSessionGeneration()
    originalPermissions = Object.getOwnPropertyDescriptor(navigator, "permissions")
    Reflect.deleteProperty(navigator, "permissions")
    mockIsPushSupported.mockReturnValue(true)
    mockResolveServiceWorkerRegistration.mockResolvedValue(null)
    mockEnsurePushSubscription.mockResolvedValue(null)
    mockGetPersistedTopics.mockReturnValue(undefined)
    mockGetOwnedPushSubscription.mockResolvedValue(null)
    mockFetchPushTopics.mockReturnValue(never())
    mockUpdatePushTopics.mockResolvedValue(undefined)
    mockDeleteSubscription.mockResolvedValue(undefined)
    setConfirmedUser("user-7")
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

  it("keeps push on when a leading digest byte requires hex zero-padding", async () => {
    const client = createQueryClient()
    const bytes = new Uint8Array(32)
    bytes.set([0x05, 0x0a, 0x0f, 0x10, 0xab, 0xcd, 0xef])
    const digest = vi.spyOn(crypto.subtle, "digest").mockResolvedValue(bytes.buffer)
    mockGetOwnedPushSubscription.mockResolvedValue(
      createMockSubscription("https://push.example.invalid/padded")
    )
    mockFetchPushTopics.mockResolvedValue({
      ...serverTopics(false),
      device_fingerprints: ["050a0f10abcd"],
    })
    try {
      const { result } = renderHook(() => usePushPreferences(), {
        wrapper: createWrapper(client),
      })

      await waitFor(() => expect(digest).toHaveBeenCalled())
      await act(async () => {
        await Promise.all(digest.mock.results.map((call) => call.value))
        await Promise.resolve()
        await Promise.resolve()
      })
      await waitFor(() => expect(result.current.pushInitializing).toBe(false))

      expect(result.current.notificationsEnabled).toBe(true)
    } finally {
      digest.mockRestore()
      client.clear()
    }
  })

  it("reports topicsError for a non-Axios error even when cached topics exist", async () => {
    const client = createQueryClient()
    client.setQueryData(
      ["notifications", "push-topics", "user-7"],
      serverTopics(true, ["news.published"])
    )
    mockFetchPushTopics.mockRejectedValue(new Error("unexpected failure"))

    const { result } = renderHook(() => usePushPreferences(), {
      wrapper: createWrapper(client),
    })

    await waitFor(() => expect(mockFetchPushTopics).toHaveBeenCalled())
    await waitFor(() => expect(result.current.topicsFetching).toBe(false))
    await waitFor(() => expect(result.current.pushInitializing).toBe(false))

    expect(result.current.topicsError).toBe(true)
    expect(result.current.topicsReady).toBe(false)
    client.clear()
  })

  it("reports topicsError for HTTP 505 even when cached topics exist", async () => {
    const client = createQueryClient()
    client.setQueryData(
      ["notifications", "push-topics", "user-7"],
      serverTopics(true, ["news.published"])
    )
    mockFetchPushTopics.mockRejectedValue(answered(505))

    const { result } = renderHook(() => usePushPreferences(), {
      wrapper: createWrapper(client),
    })

    await waitFor(() => expect(mockFetchPushTopics).toHaveBeenCalled())
    await waitFor(() => expect(result.current.topicsFetching).toBe(false))
    await waitFor(() => expect(result.current.pushInitializing).toBe(false))

    expect(result.current.topicsError).toBe(true)
    expect(result.current.topicsReady).toBe(false)
    client.clear()
  })

  it("prefers the latest retry failureReason and falls back to error when null", async () => {
    const client = createQueryClient({ retry: 1, retryDelay: 0 })
    client.setQueryData(
      ["notifications", "push-topics", "user-7"],
      serverTopics(true, ["news.published"])
    )
    mockFetchPushTopics.mockRejectedValueOnce(offline()).mockRejectedValueOnce(offline())

    const { result, unmount } = renderHook(() => usePushPreferences(), {
      wrapper: createWrapper(client),
    })

    try {
      await waitFor(() => expect(mockFetchPushTopics).toHaveBeenCalledTimes(2))
      await waitFor(() => expect(result.current.topicsFetching).toBe(false))
      expect(result.current.topicsError).toBe(false)
      expect(result.current.topicsReady).toBe(true)

      const retryAttempt1 = deferred<PushTopicsResponse>()
      const retryAttempt2 = deferred<PushTopicsResponse>()
      mockFetchPushTopics
        .mockReturnValueOnce(retryAttempt1.promise)
        .mockReturnValueOnce(retryAttempt2.promise)

      let refetchPromise!: Promise<unknown>
      act(() => {
        refetchPromise = result.current.refetchTopics()
      })
      await waitFor(() => expect(mockFetchPushTopics).toHaveBeenCalledTimes(3))
      await waitFor(() => expect(result.current.topicsFetching).toBe(true))
      expect(result.current.topicsError).toBe(false)
      expect(result.current.topicsReady).toBe(true)

      act(() => {
        retryAttempt1.reject(answered(500))
      })
      await waitFor(() => expect(mockFetchPushTopics).toHaveBeenCalledTimes(4))
      expect(result.current.topicsFetching).toBe(true)
      expect(result.current.topicsError).toBe(true)
      expect(result.current.topicsReady).toBe(false)

      await act(async () => {
        retryAttempt2.reject(answered(500))
        await refetchPromise
      })
      unmount()
    } finally {
      client.clear()
    }
  })

  it("checks persisted topics for the confirmed user when offline without cache", async () => {
    const client = createQueryClient()
    mockGetPersistedTopics.mockImplementation((opts) =>
      opts?.userId === "user-7" ? ["news.published"] : undefined
    )
    mockFetchPushTopics.mockRejectedValue(offline())

    const { result } = renderHook(() => usePushPreferences(), {
      wrapper: createWrapper(client),
    })

    await waitFor(() => expect(mockFetchPushTopics).toHaveBeenCalled())
    await waitFor(() => expect(result.current.topicsFetching).toBe(false))
    await waitFor(() => expect(result.current.pushInitializing).toBe(false))

    expect(result.current.topicsError).toBe(false)
    expect(result.current.topicsReady).toBe(false)
    client.clear()
  })

  it("reuses an in-flight topics fetch for the device check", async () => {
    const client = createQueryClient()
    const pendingTopics = deferred<PushTopicsResponse>()
    client.setQueryData(["notifications", "push-topics", "user-7"], serverTopics(false))
    mockGetOwnedPushSubscription.mockResolvedValue(
      createMockSubscription("https://push.example.invalid/reuse-fetch")
    )
    mockFetchPushTopics
      .mockReturnValueOnce(pendingTopics.promise)
      .mockResolvedValue({ ...serverTopics(false), device_fingerprints: [] })

    const { result } = renderHook(() => usePushPreferences(), {
      wrapper: createWrapper(client),
    })

    await waitFor(() => expect(mockFetchPushTopics).toHaveBeenCalledOnce())
    await waitFor(() => expect(result.current.pushInitializing).toBe(false))
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })

    await act(async () => {
      pendingTopics.resolve({ ...serverTopics(false), device_fingerprints: [] })
      await pendingTopics.promise
    })

    await waitFor(() => expect(result.current.notificationsEnabled).toBe(false))
    expect(mockFetchPushTopics).toHaveBeenCalledOnce()
    client.clear()
  })

  it("ignores a non-matching cached device list when the device check fails", async () => {
    const client = createQueryClient()
    const digest = vi.spyOn(crypto.subtle, "digest")
    client.setQueryData(
      ["notifications", "push-topics", "user-7"],
      { ...serverTopics(false), device_fingerprints: ["000000000000"] },
      { updatedAt: Date.now() + 60_000 }
    )
    mockGetOwnedPushSubscription.mockResolvedValue(
      createMockSubscription("https://push.example.invalid/error-guard")
    )
    mockFetchPushTopics.mockRejectedValue(offline())

    try {
      const { result } = renderHook(() => usePushPreferences(), {
        wrapper: createWrapper(client),
      })

      await waitFor(() => expect(mockFetchPushTopics).toHaveBeenCalled())
      await waitFor(() => expect(result.current.pushInitializing).toBe(false))
      await waitFor(() => expect(result.current.topicsFetching).toBe(false))
      await act(async () => {
        await Promise.resolve()
        await Promise.resolve()
        await Promise.resolve()
      })

      expect(digest).not.toHaveBeenCalled()
      expect(result.current.notificationsEnabled).toBe(true)
    } finally {
      digest.mockRestore()
      client.clear()
    }
  })

  it("rolls back a failed topic toggle to the server subset rather than defaults", async () => {
    const client = createQueryClient()
    const saveDeferred = deferred<void>()
    mockFetchPushTopics.mockResolvedValueOnce(serverTopics(true, ["news.published"]))
    mockUpdatePushTopics.mockReturnValueOnce(saveDeferred.promise)

    try {
      const { result } = renderHook(() => usePushPreferences(), {
        wrapper: createWrapper(client),
      })

      await waitFor(() => {
        expect(result.current.topicsReady).toBe(true)
        expect(result.current.topicsFetching).toBe(false)
        expect(result.current.topicState["events.published"]).toBe(false)
      })

      let togglePromise!: Promise<void>
      act(() => {
        togglePromise = result.current.handleTopicToggle("events.published")(
          {} as ChangeEvent<HTMLInputElement>,
          true
        )
      })

      await waitFor(() => {
        expect(result.current.pushBusy).toBe(true)
        expect(result.current.topicState["events.published"]).toBe(true)
        expect(mockUpdatePushTopics).toHaveBeenCalledOnce()
      })

      await act(async () => {
        saveDeferred.reject(new Error("save failed"))
        await togglePromise
      })

      await waitFor(() => expect(result.current.pushBusy).toBe(false))
      expect(result.current.topicState).toEqual({
        "news.published": true,
        "schedule.changed": false,
        "events.published": false,
        "chat.message.created": false,
        "system.release": false,
      })
    } finally {
      client.clear()
    }
  })

  it("does not check replacement while a push action is busy", async () => {
    const client = createQueryClient()
    const digest = vi.spyOn(crypto.subtle, "digest").mockResolvedValue(new ArrayBuffer(32))
    const topicsDeferred = deferred<PushTopicsResponse>()
    const swDeferred = deferred<ServiceWorkerRegistration | null>()
    vi.stubGlobal("Notification", { permission: "granted", requestPermission: vi.fn() })
    mockGetOwnedPushSubscription.mockResolvedValue(
      createMockSubscription("https://push.example.invalid/busy-check")
    )
    mockFetchPushTopics.mockReturnValueOnce(topicsDeferred.promise)
    mockResolveServiceWorkerRegistration.mockReturnValueOnce(swDeferred.promise)

    try {
      const { result } = renderHook(() => usePushPreferences(), {
        wrapper: createWrapper(client),
      })

      await waitFor(() => {
        expect(result.current.pushInitializing).toBe(false)
        expect(result.current.notificationsEnabled).toBe(true)
      })

      let enablePromise!: Promise<void>
      act(() => {
        enablePromise = result.current.enableNotifications()
      })
      await waitFor(() => expect(result.current.pushBusy).toBe(true))

      await act(async () => {
        topicsDeferred.resolve({ ...serverTopics(false), device_fingerprints: ["000000000000"] })
        await topicsDeferred.promise
      })
      await waitFor(() => expect(result.current.topicsFetching).toBe(false))
      await act(async () => {
        await Promise.resolve()
        await Promise.resolve()
      })

      expect(digest).not.toHaveBeenCalled()

      await act(async () => {
        swDeferred.resolve(null)
        await enablePromise
      })
    } finally {
      digest.mockRestore()
      client.clear()
    }
  })

  it("does not warn when an endpoint digest fails after unmount", async () => {
    const client = createQueryClient()
    const digestDeferred = deferred<ArrayBuffer>()
    const digest = vi.spyOn(crypto.subtle, "digest").mockReturnValue(digestDeferred.promise)
    mockGetOwnedPushSubscription.mockResolvedValue(
      createMockSubscription("https://push.example.invalid/unmount-digest")
    )
    mockFetchPushTopics.mockResolvedValue({
      ...serverTopics(false),
      device_fingerprints: ["000000000000"],
    })

    try {
      const { unmount } = renderHook(() => usePushPreferences(), {
        wrapper: createWrapper(client),
      })

      await waitFor(() => expect(digest).toHaveBeenCalled())
      unmount()

      await act(async () => {
        digestDeferred.reject(new Error("digest failed after unmount"))
        await digestDeferred.promise.catch(() => undefined)
        await Promise.resolve()
        await Promise.resolve()
        await Promise.resolve()
      })

      expect(mockLogWarning).not.toHaveBeenCalled()
    } finally {
      digest.mockRestore()
      client.clear()
    }
  })

  it("keeps a newly enabled subscription when a stale digest settles first", async () => {
    const client = createQueryClient()
    const digestDeferred = deferred<ArrayBuffer>()
    const digest = vi.spyOn(crypto.subtle, "digest").mockReturnValue(digestDeferred.promise)
    const oldSub = createMockSubscription("https://push.example.invalid/old")
    const newSub = createMockSubscription("https://push.example.invalid/new")
    vi.stubGlobal("Notification", { permission: "granted", requestPermission: vi.fn() })
    mockGetOwnedPushSubscription.mockResolvedValue(oldSub)
    mockFetchPushTopics.mockResolvedValue({
      ...serverTopics(false),
      device_fingerprints: ["ffffffffffff"],
    })
    mockResolveServiceWorkerRegistration.mockResolvedValue({
      scope: "https://push.example.invalid/",
    } as ServiceWorkerRegistration)
    mockEnsurePushSubscription.mockResolvedValue(newSub)

    try {
      const { result } = renderHook(() => usePushPreferences(), {
        wrapper: createWrapper(client),
      })

      await waitFor(() => expect(digest).toHaveBeenCalled())
      mockFetchPushTopics.mockReturnValue(never())

      await act(async () => {
        const enabling = result.current.enableNotifications()
        await enabling
        digestDeferred.resolve(new ArrayBuffer(32))
        await digestDeferred.promise
        await Promise.resolve()
        await Promise.resolve()
        await Promise.resolve()
      })

      expect(mockEnsurePushSubscription).toHaveBeenCalledOnce()
      expect(result.current.notificationsEnabled).toBe(true)
    } finally {
      digest.mockRestore()
      client.clear()
    }
  })
})
