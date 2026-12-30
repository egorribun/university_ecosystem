import type { ReactNode } from "react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { cleanup, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { HttpResponse, http } from "msw"
import { I18nextProvider } from "react-i18next"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { AppShellProvider } from "@/contexts/AppShellContext"
import { CampusTimezoneProvider } from "@/contexts/CampusTimezoneContext"
import { LanguageProvider } from "@/contexts/LanguageContext"
import i18n from "@/i18n/config"
import { useAuthStore } from "@/stores/useAuthStore"
import { testUser } from "@/tests/mocks/handlers"
import { server } from "@/tests/mocks/server"

const FIXED_TIME = new Date("2026-10-05T10:30:00.000Z")

const state = vi.hoisted(() => ({
  wide: false,
  role: "student" as "student" | "teacher",
  groupId: "group-1" as string | null,
}))

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)

vi.mock("@tanstack/react-router", () => ({
  Link: ({
    children,
    to,
    ...props
  }: { children?: ReactNode; to?: string } & Record<string, unknown>) => (
    <a href={to ?? "#"} {...props}>
      {children}
    </a>
  ),
  useNavigate: () => vi.fn(),
  useRouter: () => ({ preloadRoute: vi.fn(() => Promise.resolve(undefined)) }),
}))

vi.mock("@/components/ui/SEO", () => ({ SEO: () => null }))
vi.mock("@/components/layout/PageLayout", () => ({
  PageLayout: ({ children }: { children?: ReactNode }) => <main>{children}</main>,
}))
vi.mock("@/contexts/AuthContext", () => ({
  useAuth: () => ({ user: { role: state.role, group_id: state.groupId }, loading: false }),
}))
vi.mock("@/hooks/useClock", () => ({
  useClock: () => ({
    hh: "10",
    mm: "30",
    dateStr: "Monday",
    time: FIXED_TIME,
    isReady: true,
  }),
}))
vi.mock("@/hooks/useMediaQuery", () => ({
  default: (query: string) => state.wide && query.includes("min-width"),
}))
vi.mock("@/hooks/useDashboardNews", () => ({
  useDashboardNews: () => ({ isPending: false, isLoading: false, isError: false }),
}))
vi.mock("@/hooks/useDashboardEvents", () => ({
  useDashboardEvents: () => ({ isPending: false, isLoading: false, isError: false }),
}))
vi.mock("@/components/dashboard/DashboardHero", () => ({
  DashboardHero: ({ storiesSlot }: { storiesSlot?: ReactNode }) => (
    <section aria-label="Dashboard hero">{storiesSlot}</section>
  ),
}))
vi.mock("@/components/dashboard/NewsCard", () => ({ NewsCard: () => <article /> }))
vi.mock("@/components/dashboard/EventsCard", () => ({ EventsCard: () => <article /> }))
vi.mock("@/components/dashboard/DashboardSkeleton", () => ({ DashboardSkeleton: () => null }))
vi.mock("@/components/error/WidgetErrorBoundary", () => ({
  WidgetErrorBoundary: ({ children }: { children?: ReactNode }) => <>{children}</>,
}))

import Dashboard from "@/pages/Dashboard"

function createQueryClient() {
  return new QueryClient({
    defaultOptions: { queries: { retry: false, networkMode: "offlineFirst" } },
  })
}

function renderDashboard(queryClient: QueryClient) {
  return render(
    <QueryClientProvider client={queryClient}>
      <I18nextProvider i18n={i18n}>
        <LanguageProvider>
          <CampusTimezoneProvider timeZone="Europe/Moscow">
            <AppShellProvider>
              <Dashboard />
            </AppShellProvider>
          </CampusTimezoneProvider>
        </LanguageProvider>
      </I18nextProvider>
    </QueryClientProvider>
  )
}

describe("Dashboard edges", () => {
  let queryClient: QueryClient
  let previousAuthState: ReturnType<typeof useAuthStore.getState>

  beforeEach(async () => {
    await i18n.changeLanguage("en")
    state.wide = false
    state.role = "teacher"
    state.groupId = null
    window.sessionStorage.setItem("dash-cascade-done", "1")
    window.localStorage.setItem("ue:language", "en")
    window.__UE_SELECTED_LANG__ = "en"
    previousAuthState = useAuthStore.getState()
    useAuthStore.setState({
      user: { ...testUser, role: "teacher", group_id: null },
      loading: false,
    })
    queryClient = createQueryClient()
  })

  afterEach(async () => {
    cleanup()
    await queryClient.cancelQueries()
    queryClient.clear()
    server.resetHandlers()
    vi.restoreAllMocks()
    useAuthStore.setState({
      user: previousAuthState.user,
      loading: previousAuthState.loading,
      pendingMfa: previousAuthState.pendingMfa,
      authOperation: previousAuthState.authOperation,
    })
    Reflect.deleteProperty(window, "__UE_SELECTED_LANG__")
    window.localStorage.removeItem("ue:language")
    window.sessionStorage.clear()
  })

  it.each([
    { label: "a teacher with a group", role: "teacher" as const, groupId: "group-1" },
    { label: "a student without a group", role: "student" as const, groupId: null },
  ])(
    "does not hold the Dashboard schedule card in loading state for $label",
    async ({ role, groupId }) => {
      let storiesRequests = 0
      state.role = role
      state.groupId = groupId
      useAuthStore.setState({
        user: { ...testUser, role, group_id: groupId },
        loading: false,
      })

      server.use(
        http.get("*/stories", () => {
          storiesRequests += 1
          return HttpResponse.json([])
        })
      )

      renderDashboard(queryClient)

      await waitFor(() => {
        expect(storiesRequests).toBe(1)
      })
      expect(await screen.findByText("No stories to show yet")).toBeInTheDocument()

      const scheduleEmpty = screen.getByText("Your lessons are in the full schedule")
      expect(scheduleEmpty).toBeInTheDocument()
      const scheduleRegion = scheduleEmpty.closest("[aria-busy]")
      expect(scheduleRegion).toHaveAttribute("aria-busy", "false")
    }
  )

  it("renders stories error state and retries when stories are placed below the hero", async () => {
    const user = userEvent.setup()
    let storiesRequests = 0
    server.use(
      http.get("*/stories", () => {
        storiesRequests += 1
        return HttpResponse.json({ detail: "boom" }, { status: 500 })
      })
    )

    renderDashboard(queryClient)

    const hero = screen.getByRole("region", { name: "Dashboard hero" })
    expect(within(hero).queryByRole("alert")).not.toBeInTheDocument()
    expect(await screen.findByRole("alert")).toHaveTextContent("Something went wrong")
    expect(storiesRequests).toBe(1)
    await user.click(screen.getByRole("button", { name: "Try again" }))
    await waitFor(() => expect(storiesRequests).toBe(2))
  })

  it("shows no connection instead of an error alert when offline with no cached stories", async () => {
    const user = userEvent.setup()
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false)
    let storiesRequests = 0
    server.use(
      http.get("*/stories", () => {
        storiesRequests += 1
        return HttpResponse.json({ detail: "boom" }, { status: 500 })
      })
    )

    renderDashboard(queryClient)

    expect(await screen.findByText("No connection")).toBeInTheDocument()
    await waitFor(() => expect(storiesRequests).toBe(1))
    await waitFor(() => expect(queryClient.isFetching()).toBe(0))
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: "Try again" }))
    await waitFor(() => expect(storiesRequests).toBe(2))
  })
})
