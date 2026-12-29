/**
 * Sign-in and sign-out while the push code, which is fetched on demand, cannot
 * be fetched (offline, or its file is gone after a new release). Everything but
 * the network and the browser is real. The mock also guards the start bundle: a
 * static import of the push code anywhere under `useAuthApi` fails this file.
 */
import type { ReactNode } from "react"
import { act, renderHook, waitFor } from "@testing-library/react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { acceptBrowserSessionGeneration } from "@/stores/sessionEpoch"
import { useAuthStore } from "@/stores/useAuthStore"
import { useAuthApi } from "./useAuthApi"

const mocks = vi.hoisted(() => ({
  post: vi.fn(),
  logWarning: vi.fn(),
}))

vi.mock("@/push/subscribe", () => {
  throw new TypeError("Failed to fetch dynamically imported module")
})
vi.mock("@/api/client", () => ({ default: { post: mocks.post } }))
vi.mock("@/app/logger", () => ({ logWarning: mocks.logWarning, logError: vi.fn() }))
vi.mock("@/hooks/useDashboardEvents", () => ({ prefetchDashboardEvents: vi.fn() }))
vi.mock("@/hooks/useDashboardNews", () => ({ prefetchDashboardNews: vi.fn() }))
vi.mock("@/hooks/useDashboardStories", () => ({ prefetchDashboardStories: vi.fn() }))

const ENDPOINT = "https://push.example.com/this-browser"
const account = { id: "u-1", email: "a@b.dev", full_name: "A", role: "student" }

function installBrowser(events: string[]) {
  const subscription = {
    endpoint: ENDPOINT,
    unsubscribe: vi.fn(async () => {
      events.push("revoke")
      return true
    }),
  }
  const registration = { pushManager: { getSubscription: async () => subscription } }
  vi.stubGlobal("navigator", { serviceWorker: { getRegistration: async () => registration } })
  return subscription
}

function renderApi(user: typeof account | null) {
  const wires = {
    setUser: vi.fn((next: unknown) =>
      useAuthStore.setState({ user: next as never, loading: false })
    ),
    handleUnauthorized: vi.fn(),
  }
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })
  const rendered = renderHook(
    () =>
      useAuthApi(
        user as never,
        wires.setUser,
        vi.fn(),
        wires.handleUnauthorized,
        vi.fn(),
        false,
        vi.fn(),
        vi.fn()
      ),
    {
      wrapper: ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      ),
    }
  )
  return { ...rendered, ...wires }
}

beforeEach(() => {
  localStorage.clear()
  acceptBrowserSessionGeneration()
  mocks.post.mockReset()
  mocks.logWarning.mockReset()
  useAuthStore.setState({ user: null, loading: false })
})

afterEach(() => {
  vi.unstubAllGlobals()
  useAuthStore.setState({ user: null, loading: true })
  localStorage.clear()
})

describe("while the push code cannot be fetched", () => {
  it("signs in, and takes this browser away from the account that enabled push", async () => {
    const events: string[] = []
    const subscription = installBrowser(events)
    localStorage.setItem("push:last_owner", JSON.stringify("another-account"))
    mocks.post.mockResolvedValue({ status: 200, data: { user: account } })
    const { result, setUser } = renderApi(null)

    await act(async () => {
      await expect(result.current.login("a@b.dev", "pw")).resolves.toBe("signed-in")
    })

    expect(setUser).toHaveBeenCalledWith(account)
    await waitFor(() => expect(subscription.unsubscribe).toHaveBeenCalledOnce())
    expect(localStorage.getItem("push:last_owner")).toBeNull()
    expect(mocks.logWarning).toHaveBeenCalledWith(
      "Push code could not be loaded after sign-in",
      expect.any(Error)
    )
  })

  it.each([
    ["the server takes the unbind", false, ["/push/unsubscribe", "/auth/logout"], "u-1"],
    ["the unbind fails", true, ["/push/unsubscribe", "revoke", "/auth/logout"], null],
  ])("signs out, detaching this browser first: %s", async (_case, fails, order, owner) => {
    const events: string[] = []
    installBrowser(events)
    localStorage.setItem("push:last_owner", JSON.stringify("u-1"))
    localStorage.setItem("push:last_payload", JSON.stringify({ endpoint: ENDPOINT }))
    localStorage.setItem("push-notification-consent", JSON.stringify("granted"))
    mocks.post.mockImplementation(async (url: string) => {
      events.push(url)
      if (fails && url === "/push/unsubscribe") throw new Error("offline")
      return { status: 200, data: {} }
    })
    const { result, handleUnauthorized } = renderApi(account)

    await act(async () => {
      await expect(result.current.logout()).resolves.toBe(true)
    })

    expect(events).toEqual(order)
    expect(handleUnauthorized).toHaveBeenCalledOnce()
    expect(localStorage.getItem("push:last_owner")).toBe(owner && JSON.stringify(owner))
    expect(localStorage.getItem("push:last_payload")).toBeNull()
    expect(localStorage.getItem("push-notification-consent")).toBeNull()
  })
})
