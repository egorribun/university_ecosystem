import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.unmock("@/push/subscribe")

import {
  deleteSubscription,
  fetchSessionUserId,
  getVapidPublicKey,
  saveSubscription,
} from "@/api/notifications"
import { PUSH_SUBSCRIPTION_CHANGED_MESSAGE_TYPE } from "@/constants/serviceWorkerMessages"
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

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

async function flushMicrotasks() {
  for (let index = 0; index < 50; index += 1) await Promise.resolve()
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

  it("routes subscription-change notices from an auto-registered worker to sync", async () => {
    vi.stubEnv("PROD", true)
    vi.stubEnv("VITE_VAPID_PUBLIC_KEY", KEY)
    vi.stubGlobal("Notification", { permission: "granted" })
    localStorage.setItem("push:last_owner", JSON.stringify("owner-a"))
    mod.setPushConsent(true)

    const activeWorker = {} as ServiceWorker
    const rotated = makeSubscription("https://push.example.com/rotated-after-reregister")
    const { registration: fresh } = makeRegistration(rotated, activeWorker)
    const staleRegistration = { active: null } as unknown as ServiceWorkerRegistration
    mockSWContainer.ready = Promise.resolve(staleRegistration)
    vi.mocked(registerServiceWorker).mockResolvedValue(fresh)

    await expect(mod.resolveServiceWorkerRegistration()).resolves.toBe(fresh)

    const messageCalls = mockSWContainer.addEventListener.mock.calls.filter(
      (call: unknown[]) => call[0] === "message"
    )
    expect(messageCalls).toHaveLength(1)
    const listener = messageCalls[0]?.[1] as ((event: MessageEvent) => void) | undefined
    expect(listener).toBeTypeOf("function")
    listener?.({
      source: activeWorker,
      data: { type: PUSH_SUBSCRIPTION_CHANGED_MESSAGE_TYPE },
    } as unknown as MessageEvent)
    await flushMicrotasks()

    expect(fetchSessionUserId).toHaveBeenCalledOnce()
    expect(saveSubscription).toHaveBeenCalledExactlyOnceWith(rotated.toJSON(), undefined)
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

  it("keeps a matching subscription when droppedEndpoint names another endpoint", async () => {
    vi.stubGlobal("Notification", { permission: "granted" })
    const current = makeSubscription("https://push.example.com/current")
    const { registration, subscribe } = makeRegistration(current)

    await expect(
      mod.ensurePushSubscription({
        registration,
        vapidPublicKey: KEY,
        droppedEndpoint: "https://push.example.com/previous",
      })
    ).resolves.toBe(current)

    expect(current.unsubscribe).not.toHaveBeenCalled()
    expect(subscribe).not.toHaveBeenCalled()
    expect(saveSubscription).toHaveBeenCalledExactlyOnceWith(current.toJSON(), undefined)
  })

  it("joins an in-flight implicit sync when subscriptionChange is explicitly false", async () => {
    vi.stubGlobal("Notification", { permission: "granted" })
    const subscription = makeSubscription("https://push.example.com/shared-sync")
    const { registration, getSubscription } = makeRegistration(subscription)
    const lookup = deferred<ReturnType<typeof makeSubscription> | null>()
    getSubscription.mockReturnValueOnce(lookup.promise)

    const first = mod.ensurePushSubscription({ registration, vapidPublicKey: KEY })
    const second = mod.ensurePushSubscription({
      registration,
      vapidPublicKey: KEY,
      subscriptionChange: false,
    })
    lookup.resolve(subscription)

    await expect(first).resolves.toBe(subscription)
    await expect(second).resolves.toBe(subscription)
    expect(getSubscription).toHaveBeenCalledOnce()
    expect(saveSubscription).toHaveBeenCalledOnce()
  })

  it("forgets remembered payload on sign-in without consent when denied", async () => {
    vi.stubGlobal("Notification", { permission: "denied" })
    const subscription = makeSubscription("https://push.example.com/stale-signin")
    const { registration, getSubscription } = makeRegistration(subscription)
    localStorage.setItem("push:last_owner", JSON.stringify("owner-a"))
    localStorage.setItem("push:last_payload", JSON.stringify(subscription.toJSON()))

    await expect(
      mod.syncPushForConfirmedIdentity({ registration, expectedUserId: "owner-a" })
    ).resolves.toBeNull()

    expect(localStorage.getItem("push:last_payload")).toBeNull()
    await expect(mod.getOwnedPushSubscription("owner-a", registration)).resolves.toBeNull()
    expect(getSubscription).not.toHaveBeenCalled()
    expect(saveSubscription).not.toHaveBeenCalled()
  })
})
