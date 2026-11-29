import { afterEach, expect, it, vi } from "vitest"
import { useLayoutEffect } from "react"
import { useAuthBootstrapPending } from "@/contexts/AuthBootstrapContext"
import { AxiosHeaders, type AxiosResponse, type InternalAxiosRequestConfig } from "axios"
import { act, fireEvent, render, waitFor } from "@testing-library/react"
import { QueryClientProvider } from "@tanstack/react-query"
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router"
import { LazyMotion, domAnimation } from "framer-motion"
import { AuthProvider } from "@/contexts/AuthContext"
import { AppShellProvider } from "@/contexts/AppShellContext"
import { LanguageProvider } from "@/contexts/LanguageContext"
import { PublicLayout } from "@/routes/_public"
import { createTestQueryClient } from "@/tests/helpers/renderWithRouter"
import { testUser } from "@/tests/mocks/handlers"
import { acceptBrowserSessionGeneration } from "@/stores/sessionEpoch"
import { useAuthStore } from "@/stores/useAuthStore"
import ForgotPassword from "@/pages/ForgotPassword"
import client from "@/api/client"

const originalAdapter = client.defaults.adapter
const originalFetch = globalThis.fetch
let dispatchedInLayout = false
function CommitProbe() {
  const pending = useAuthBootstrapPending()
  const user = useAuthStore((state) => state.user)
  useLayoutEffect(() => {
    const button = document.getElementById("forgot-submit-btn") as HTMLButtonElement | null
    if (!pending && !user && button && !button.disabled && !dispatchedInLayout) {
      const form = button.closest("form")
      if (form) {
        dispatchedInLayout = true
        form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }))
      }
    }
  }, [pending, user])
  return null
}
afterEach(() => {
  client.defaults.adapter = originalAdapter
  globalThis.fetch = originalFetch
  localStorage.clear()
  vi.unstubAllEnvs()
  dispatchedInLayout = false
})

it("redirects an authenticated owner without submitting the text entered while bootstrap was pending", async () => {
  vi.stubEnv("MODE", "production")
  localStorage.clear()
  localStorage.setItem(
    "ecosystem.session.generation.v1",
    JSON.stringify({ nonce: "synthetic-owner", hash: null })
  )
  acceptBrowserSessionGeneration()
  useAuthStore.setState({ user: null, loading: true, pendingMfa: null, authOperation: false })
  globalThis.fetch = vi.fn(async () => ({ ok: true }) as Response) as typeof fetch
  let profileRequests = 0
  let postRequests = 0
  let releaseProfile: () => void = () => {
    throw new Error("not started")
  }
  client.defaults.adapter = vi.fn((config: InternalAxiosRequestConfig) => {
    const result = (data: unknown) => ({
      config,
      status: 200,
      statusText: "OK",
      headers: new AxiosHeaders(),
      data,
    })
    if (config.method === "get" && config.url === "/users/me") {
      profileRequests += 1
      return new Promise<AxiosResponse>((resolve) => {
        releaseProfile = () => resolve(result(testUser))
      })
    }
    if (config.method === "get" && config.url === "/auth/session/signing-key") {
      return Promise.resolve(result({ signing_key: "synthetic-test-key" }))
    }
    if (config.method === "post" && config.url === "/password/forgot") {
      postRequests += 1
      return Promise.resolve(result({}))
    }
    throw new Error("unexpected adapter request")
  })
  const root = createRootRoute({ component: () => <Outlet /> })
  const publicRoute = createRoute({
    getParentRoute: () => root,
    id: "_public",
    component: PublicLayout,
  })
  const forgot = createRoute({
    getParentRoute: () => publicRoute,
    path: "/forgot-password",
    component: ForgotPassword,
  })
  const dashboard = createRoute({
    getParentRoute: () => root,
    path: "/dashboard",
    component: () => <p>Dashboard</p>,
  })
  const queryClient = createTestQueryClient()
  const router = createRouter({
    routeTree: root.addChildren([publicRoute.addChildren([forgot]), dashboard]),
    history: createMemoryHistory({ initialEntries: ["/forgot-password"] }),
    context: { auth: { isAuth: false, user: null, loading: false }, queryClient },
  })
  await router.load()
  const view = render(
    <QueryClientProvider client={queryClient}>
      <LanguageProvider>
        <LazyMotion features={domAnimation}>
          <AppShellProvider>
            <AuthProvider>
              <CommitProbe />
              <RouterProvider router={router as never} />
            </AuthProvider>
          </AppShellProvider>
        </LazyMotion>
      </LanguageProvider>
    </QueryClientProvider>
  )
  await waitFor(() => expect(profileRequests).toBe(1), { timeout: 3000 })
  const input = document.getElementById("forgot-email-input") as HTMLInputElement
  const button = document.getElementById("forgot-submit-btn") as HTMLButtonElement
  await act(async () => {
    fireEvent.change(input, { target: { value: "fixture@example.com" } })
    await Promise.resolve()
    await Promise.resolve()
  })
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
  })
  expect(button.disabled).toBe(true)
  const form = input.closest("form")
  if (!form) throw new Error("missing form")
  await act(async () => {
    fireEvent.submit(form)
    await Promise.resolve()
  })
  try {
    await act(async () => {
      releaseProfile()
    })
    await waitFor(() => expect(router.state.location.pathname).toBe("/dashboard"), {
      timeout: 3000,
    })
    expect(dispatchedInLayout).toBe(true)
    expect(postRequests).toBe(0)
    expect(globalThis.fetch).not.toHaveBeenCalled()
  } finally {
    view.unmount()
  }
})
