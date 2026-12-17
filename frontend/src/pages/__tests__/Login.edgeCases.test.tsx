import { act, screen } from "@testing-library/react"
import { QueryClient } from "@tanstack/react-query"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import Login from "../Login"
import i18n from "@/i18n/config"
import { acceptBrowserSessionGeneration } from "@/stores/sessionEpoch"
import { useAuthStore } from "@/stores/useAuthStore"
import { useLogoutNoticeStore } from "@/stores/logoutNoticeStore"
import { useRegistrationNoticeStore } from "@/stores/registrationNoticeStore"
import { createTestQueryClient, renderWithRouter } from "@/tests/helpers/renderWithRouter"
import { testUser } from "@/tests/mocks/handlers"

vi.mock("@/hooks/useDashboardStories", () => ({
  prefetchDashboardStories: vi.fn().mockResolvedValue(undefined),
}))
vi.mock("@/hooks/useDashboardNews", () => ({
  prefetchDashboardNews: vi.fn().mockResolvedValue(undefined),
}))
vi.mock("@/hooks/useDashboardEvents", () => ({
  prefetchDashboardEvents: vi.fn().mockResolvedValue(undefined),
}))
vi.mock("@/api/hooks/events", () => ({
  EVENTS_PAGE_SIZE: 10,
  prefetchEventsListQuery: vi.fn().mockResolvedValue(undefined),
}))

const clients: QueryClient[] = []

async function renderLoginPage(initialPath = "/login") {
  const client = createTestQueryClient()
  clients.push(client)
  return renderWithRouter({
    ui: Login,
    path: "/login",
    initialPath,
    extraRoutes: [{ path: "/dashboard", Component: () => <div>Dashboard home</div> }],
    queryClient: client,
    authProvider: false,
  })
}

describe("Login edge cases", () => {
  beforeEach(() => {
    localStorage.clear()
    acceptBrowserSessionGeneration()
    localStorage.setItem("ue:language", "en")
    useAuthStore.setState({
      user: null,
      loading: false,
      pendingMfa: null,
      authOperation: false,
    })
    useLogoutNoticeStore.getState().clear()
    useLogoutNoticeStore.getState().clearOfflineChangesDiscarded()
    useRegistrationNoticeStore.setState({ email: null })
  })

  afterEach(() => {
    localStorage.clear()
    clients.splice(0).forEach((client) => client.clear())
    act(() => {
      useAuthStore.setState({
        user: null,
        loading: true,
        pendingMfa: null,
        authOperation: false,
      })
      useLogoutNoticeStore.getState().clear()
      useLogoutNoticeStore.getState().clearOfflineChangesDiscarded()
      useRegistrationNoticeStore.setState({ email: null })
    })
  })

  it("clears a pending server-unconfirmed logout notice once an authenticated user arrives", async () => {
    useLogoutNoticeStore.setState({ notice: "server-unconfirmed", failed: true })
    useAuthStore.setState({ user: testUser, loading: false })

    await renderLoginPage()

    expect(await screen.findByText("Dashboard home")).toBeInTheDocument()
    expect(useLogoutNoticeStore.getState().notice).toBeNull()
    expect(useLogoutNoticeStore.getState().failed).toBe(false)
  })

  it("replaces the login history entry when redirecting an authenticated user", async () => {
    useAuthStore.setState({ user: testUser, loading: false })

    const { router } = await renderLoginPage("/login")

    expect(await screen.findByText("Dashboard home")).toBeInTheDocument()
    expect(router.state.location.pathname).toBe("/dashboard")
    expect(router.history.length).toBe(1)
    expect(router.history.canGoBack()).toBe(false)
  })

  it("separates the existing-account hint from the reset link with a space", async () => {
    useRegistrationNoticeStore.setState({ email: "new.student@example.com" })

    await renderLoginPage()

    const notice = screen.getByRole("status")
    const expectedSentence = `${i18n.t("auth:login.registeredExisting")} ${i18n.t("auth:login.registeredReset")}`
    expect(notice).toHaveTextContent(expectedSentence)

    const resetLink = screen.getByRole("link", { name: i18n.t("auth:login.registeredReset") })
    expect(resetLink.closest("p")?.textContent).toBe(expectedSentence)
  })

  it.each(["https://evil.example/phish", "//evil.example/phish"])(
    "ignores unsafe external redirect %s and sends authenticated users to /dashboard",
    async (unsafeTarget) => {
      useAuthStore.setState({ user: testUser, loading: false })

      const { router } = await renderLoginPage(
        `/login?redirect=${encodeURIComponent(unsafeTarget)}`
      )

      expect(await screen.findByText("Dashboard home")).toBeInTheDocument()
      expect(router.state.location.pathname).toBe("/dashboard")
      expect(router.state.location.href).toBe("/dashboard")
    }
  )
})
