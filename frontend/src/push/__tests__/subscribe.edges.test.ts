import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.unmock("@/push/subscribe")

import {
  deleteSubscription,
  fetchSessionUserId,
  getVapidPublicKey,
  saveSubscription,
} from "@/api/notifications"
import type { PushSubscriptionResponse } from "@/types/notifications"
import type { User } from "@/types/User"
import { registerServiceWorker } from "../register-sw"

vi.mock("@/api/notifications", () => ({
  deleteSubscription: vi.fn(),
  fetchSessionUserId: vi.fn(),
  getVapidPublicKey: vi.fn(),
  saveSubscription: vi.fn(),
}))

vi.mock("../register-sw", () => ({
  registerServiceWorker: vi.fn(),
}))

const KEY = "dGVzdC1rZXk"

type MockSWContainer = {
  getRegistration: ReturnType<typeof vi.fn>
  ready: Promise<ServiceWorkerRegistration | null>
  addEventListener: ReturnType<typeof vi.fn>
}

describe("subscribe edge cases", () => {
  let mockSWContainer: MockSWContainer
  let mod: typeof import("../subscribe")
  let authStore: typeof import("@/stores/useAuthStore").useAuthStore

  const makeSubscription = (endpoint: string) => {
    const applicationServerKey = mod.urlBase64ToUint8Array(KEY).buffer
    const json: PushSubscriptionJSON = {
      endpoint,
      keys: { p256dh: "p256dh-sample", auth: "auth-sample" },
    }
    return {
      endpoint,
      expirationTime: null,
      options: { applicationServerKey },
      unsubscribe: vi.fn().mockResolvedValue(true),
      toJSON: () => json,
    }
  }

  const makeRegistration = (
    subscription: ReturnType<typeof makeSubscription> | null,
    active: ServiceWorker | null = null
  ) => {
    const getSubscription = vi.fn().mockResolvedValue(subscription)
    const subscribe = vi.fn().mockResolvedValue(subscription)
    const registration = {
      active,
      pushManager: { getSubscription, subscribe },
    } as unknown as ServiceWorkerRegistration
    return { registration, getSubscription, subscribe }
  }

  beforeEach(async () => {
    localStorage.clear()
    vi.resetModules()
    vi.useFakeTimers()
    vi.clearAllMocks()
    vi.mocked(registerServiceWorker).mockReset().mockResolvedValue(null)
    vi.mocked(fetchSessionUserId).mockReset().mockResolvedValue("owner-a")
    vi.mocked(getVapidPublicKey).mockReset()
    vi.mocked(saveSubscription)
      .mockReset()
      .mockResolvedValue({} as unknown as PushSubscriptionResponse)
    vi.mocked(deleteSubscription).mockReset().mockResolvedValue(undefined)

    mockSWContainer = {
      getRegistration: vi.fn().mockResolvedValue(null),
      ready: Promise.resolve(null),
      addEventListener: vi.fn(),
    }

    vi.stubGlobal("navigator", { serviceWorker: mockSWContainer })
    vi.stubGlobal("PushManager", class {})
    vi.stubGlobal("Notification", {
      permission: "default",
      requestPermission: vi.fn().mockResolvedValue("granted"),
    })

    mod = await import("../subscribe")
    authStore = (await import("@/stores/useAuthStore")).useAuthStore
    authStore.setState({ user: { id: "owner-a" } as unknown as User, loading: false })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
    vi.useRealTimers()
    localStorage.clear()
  })

  it("reuses a matching unexpired subscription when options are omitted", async () => {
    vi.stubEnv("VITE_VAPID_PUBLIC_KEY", KEY)
    vi.stubGlobal("Notification", { permission: "granted" })
    const existing = makeSubscription("https://push.example.com/existing-default")
    const { registration, subscribe } = makeRegistration(existing)
    mockSWContainer.getRegistration.mockResolvedValue(registration)

    await expect(mod.ensurePushSubscription()).resolves.toBe(existing)

    expect(existing.unsubscribe).not.toHaveBeenCalled()
    expect(subscribe).not.toHaveBeenCalled()
    expect(saveSubscription).toHaveBeenCalledExactlyOnceWith(existing.toJSON(), undefined)
  })
})
