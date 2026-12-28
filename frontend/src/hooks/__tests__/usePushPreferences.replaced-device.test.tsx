import { act, renderHook, waitFor } from "@testing-library/react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { createElement, type ReactNode } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"
import * as gen from "@/api/generated"
import { urlBase64ToUint8Array } from "@/push/subscribe"
import { useAuthStore } from "@/stores/useAuthStore"
import { usePushPreferences } from "../usePushPreferences"

// Only the HTTP calls and the browser are faked: the API module, the
// subscription code and the hook are the real ones.
vi.unmock("@/push/subscribe")
vi.mock("@/api/generated", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/api/generated")>()),
  getPushTopicsApiV1PushTopicsGet: vi.fn(),
  subscribeApiV1PushSubscribePost: vi.fn(),
}))

const VAPID_KEY = "aWRlbnRpdHk"
const OLD = "https://push.example.com/replaced"
const NEW = "https://push.example.com/renewed"

function installBrowser() {
  let current: ReturnType<typeof subscription> | null = null
  const subscription = (endpoint: string) => ({
    endpoint,
    expirationTime: null,
    options: { applicationServerKey: urlBase64ToUint8Array(VAPID_KEY).buffer },
    toJSON: () => ({ endpoint, keys: { p256dh: "p256dh-key", auth: "auth-key" } }),
    unsubscribe: vi.fn(async () => {
      current = null
      return true
    }),
  })
  const old = subscription(OLD)
  current = old
  const registration = {
    pushManager: {
      getSubscription: vi.fn(async () => current),
      subscribe: vi.fn(async () => (current = subscription(NEW))),
    },
  }
  vi.stubGlobal("navigator", {
    userAgent: "vitest",
    serviceWorker: {
      getRegistration: vi.fn(async () => registration),
      ready: Promise.resolve(registration),
      addEventListener: vi.fn(),
    },
  })
  vi.stubGlobal("PushManager", class {})
  vi.stubGlobal("Notification", {
    permission: "granted",
    requestPermission: vi.fn(async () => "granted"),
  })
  vi.stubEnv("VITE_VAPID_PUBLIC_KEY", VAPID_KEY)
  return old
}

function wrapper({ children }: { children: ReactNode }) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  })
  return createElement(QueryClientProvider, { client }, children)
}

describe("a device that the server no longer has", () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
    localStorage.clear()
  })

  it("shows push as off and gets a new subscription when switched on", async () => {
    const old = installBrowser()
    useAuthStore.setState({ user: { id: "owner-a" } as never, loading: false })
    localStorage.setItem("push:last_owner", JSON.stringify("owner-a"))
    localStorage.setItem("push:last_payload", JSON.stringify(old.toJSON()))

    let listDevices: (fingerprints: string[]) => void = () => {}
    const answer = new Promise((resolve) => {
      listDevices = (device_fingerprints) =>
        resolve({ data: { allowed: ["news.published"], device_fingerprints } })
    })
    vi.mocked(gen.getPushTopicsApiV1PushTopicsGet).mockReturnValue(answer as never)
    vi.mocked(gen.subscribeApiV1PushSubscribePost).mockResolvedValue({
      data: {
        id: "11111111-1111-4111-8111-111111111111",
        endpoint: NEW,
        topics: [],
      },
    } as never)

    const { result } = renderHook(() => usePushPreferences(), { wrapper })
    await waitFor(() => expect(result.current.notificationsEnabled).toBe(true))

    await act(async () => listDevices([]))
    await waitFor(() => expect(result.current.notificationsEnabled).toBe(false))

    await act(async () => {
      await result.current.enableNotifications()
    })

    expect(old.unsubscribe).toHaveBeenCalledOnce()
    expect(vi.mocked(gen.subscribeApiV1PushSubscribePost).mock.calls[0]?.[0]?.body).toMatchObject({
      endpoint: NEW,
    })
    expect(result.current.notificationsEnabled).toBe(true)
  })
})
