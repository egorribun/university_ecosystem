import type { ReactNode } from "react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act, cleanup, render, screen, waitFor } from "@testing-library/react"
import { HttpResponse, http } from "msw"
import { I18nextProvider } from "react-i18next"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { AppShellProvider } from "@/contexts/AppShellContext"
import { CampusTimezoneProvider } from "@/contexts/CampusTimezoneContext"
import { LanguageProvider } from "@/contexts/LanguageContext"
import type { DashboardLesson } from "@/hooks/useDashboardSchedule"
import { createDashboardStoriesQueryKey, type DashboardStory } from "@/hooks/useDashboardStories"
import i18n from "@/i18n/config"
import { useAuthStore } from "@/stores/useAuthStore"
import { testUser } from "@/tests/mocks/handlers"
import { server } from "@/tests/mocks/server"

const FIXED_TIME = new Date("2026-10-05T10:30:00.000Z")

const state = vi.hoisted(() => ({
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

vi.mock("@/components/ui/SEO", () => ({
  SEO: () => null,
}))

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
  default: () => false,
}))

vi.mock("@/hooks/useDashboardNews", () => ({
  useDashboardNews: () => ({ isPending: false, isLoading: false }),
}))

vi.mock("@/hooks/useDashboardEvents", () => ({
  useDashboardEvents: () => ({ isPending: false, isLoading: false }),
}))

vi.mock("@/components/dashboard/DashboardHero", () => ({
  DashboardHero: ({ storiesSlot }: { storiesSlot?: ReactNode }) => (
    <section aria-label="Dashboard hero">{storiesSlot}</section>
  ),
}))

vi.mock("@/components/dashboard/NewsCard", () => ({
  NewsCard: () => <article />,
}))

vi.mock("@/components/dashboard/EventsCard", () => ({
  EventsCard: () => <article />,
}))

vi.mock("@/components/dashboard/DashboardSkeleton", () => ({
  DashboardSkeleton: () => null,
}))

vi.mock("@/components/error/WidgetErrorBoundary", () => ({
  WidgetErrorBoundary: ({ children }: { children?: ReactNode }) => <>{children}</>,
}))

import { ScheduleCard } from "@/components/dashboard/ScheduleCard"
import Dashboard from "@/pages/Dashboard"

const studentUser = {
  ...testUser,
  role: "student" as const,
  group_id: "group-1",
}

const mondayLesson: DashboardLesson = {
  id: "lesson-1",
  subject: "Algorithms",
  teacher: "Dr. Ada",
  room: "A-101",
  lesson_type: "lecture",
  weekday: "monday",
  start_time: "13:00",
  end_time: "14:30",
  parity: "both",
}

const cachedStory: DashboardStory = {
  id: "uuid-story-1",
  title: "Campus welcome",
  short_text: "Welcome back to campus",
  cover_url: null,
  cover_url_optimized: null,
  cta_url: null,
  published_at: "2026-10-05T09:00:00.000Z",
  expires_at: "2026-10-06T09:00:00.000Z",
  is_active: true,
  created_at: "2026-10-05T09:00:00.000Z",
}

function createQueryClient() {
  return new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
      },
    },
  })
}

function renderWithProviders(queryClient: QueryClient, node: ReactNode) {
  return render(
    <QueryClientProvider client={queryClient}>
      <I18nextProvider i18n={i18n}>
        <LanguageProvider>
          <CampusTimezoneProvider timeZone="Europe/Moscow">
            <AppShellProvider>{node}</AppShellProvider>
          </CampusTimezoneProvider>
        </LanguageProvider>
      </I18nextProvider>
    </QueryClientProvider>
  )
}

function createDeferredResponseFactory(resolvers: Array<(response: Response) => void>) {
  return () =>
    new Promise<Response>((resolve) => {
      resolvers.push(resolve)
    })
}

describe("Dashboard placeholder loading states", () => {
  let queryClient: QueryClient
  let deferredResolvers: Array<(response: Response) => void>
  let previousAuthState: ReturnType<typeof useAuthStore.getState>

  beforeEach(() => {
    state.role = "student"
    state.groupId = "group-1"
    window.sessionStorage.setItem("dash-cascade-done", "1")
    window.localStorage.setItem("ue:language", "en")
    window.__UE_SELECTED_LANG__ = "en"
    previousAuthState = useAuthStore.getState()
    useAuthStore.setState({ user: studentUser, loading: false })
    queryClient = createQueryClient()
    deferredResolvers = []
  })

  afterEach(async () => {
    cleanup()
    await queryClient.cancelQueries()
    for (const resolve of deferredResolvers.splice(0)) {
      resolve(HttpResponse.json([]))
    }
    queryClient.clear()
    server.resetHandlers()
    useAuthStore.setState({
      user: previousAuthState.user,
      loading: previousAuthState.loading,
      pendingMfa: previousAuthState.pendingMfa,
      authOperation: previousAuthState.authOperation,
    })
    Reflect.deleteProperty(window, "__UE_SELECTED_LANG__")
    window.sessionStorage.clear()
  })

  it("shows skeletons and hides empty states while initial schedule and stories requests are unanswered", async () => {
    let scheduleRequests = 0
    let storiesRequests = 0
    const pendingResponse = createDeferredResponseFactory(deferredResolvers)

    server.use(
      http.get("*/schedule/group-1", () => {
        scheduleRequests += 1
        return pendingResponse()
      }),
      http.get("*/stories", () => {
        storiesRequests += 1
        return pendingResponse()
      })
    )

    const { container } = renderWithProviders(queryClient, <Dashboard />)

    await waitFor(() => {
      expect(scheduleRequests).toBe(1)
      expect(storiesRequests).toBe(1)
    })

    const scheduleWrapper = container.querySelector<HTMLElement>(".vt-dash-schedule")
    expect(scheduleWrapper).not.toBeNull()
    expect(scheduleWrapper).toHaveAttribute("aria-busy", "true")
    expect(
      scheduleWrapper?.querySelector('.skeleton-morph-skeleton[data-loaded="false"]')
    ).not.toBeNull()
    expect(screen.queryByText("No classes scheduled today")).not.toBeInTheDocument()

    const storiesRegion = container.querySelector<HTMLElement>("[data-fade]")
    expect(storiesRegion).not.toBeNull()
    expect(storiesRegion).toHaveAttribute("aria-busy", "true")
    expect(storiesRegion?.querySelectorAll('[aria-busy="true"][aria-hidden="true"]')).toHaveLength(
      8
    )
    expect(screen.queryByText("No stories to show yet")).not.toBeInTheDocument()
  })

  it("shows skeleton rows in standalone ScheduleCard while its initial request is unanswered", async () => {
    let scheduleRequests = 0
    const pendingResponse = createDeferredResponseFactory(deferredResolvers)

    server.use(
      http.get("*/schedule/group-1", () => {
        scheduleRequests += 1
        return pendingResponse()
      })
    )

    const { container } = renderWithProviders(
      queryClient,
      <ScheduleCard userRole="student" userGroupId="group-1" time={FIXED_TIME} />
    )

    await waitFor(() => {
      expect(scheduleRequests).toBe(1)
    })

    const card = container.querySelector<HTMLElement>("[data-refetching]")
    expect(card).not.toBeNull()
    expect(card).toHaveAttribute("aria-busy", "true")
    expect(card?.querySelector('[role="presentation"]')).not.toBeNull()
    expect(screen.queryByText("No classes scheduled today")).not.toBeInTheDocument()
  })

  it("clears previous group lessons and keeps cached stories visible when switching groups while the next schedule request hangs", async () => {
    let nextGroupRequests = 0
    const pendingResponse = createDeferredResponseFactory(deferredResolvers)

    server.use(
      http.get("*/schedule/group-1", () => HttpResponse.json([mondayLesson])),
      http.get("*/schedule/group-2", () => {
        nextGroupRequests += 1
        return pendingResponse()
      }),
      http.get("*/stories", () => pendingResponse())
    )

    queryClient.setQueryData(["dashboard", "schedule", "student", "group-1", "en"], [mondayLesson])
    queryClient.setQueryData(createDashboardStoriesQueryKey("en"), [cachedStory])

    const view = renderWithProviders(queryClient, <Dashboard />)

    expect(screen.getByText("Algorithms")).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Story: Campus welcome" })).toBeInTheDocument()

    state.groupId = "group-2"
    act(() => {
      useAuthStore.setState({
        user: { ...studentUser, group_id: "group-2" },
        loading: false,
      })
    })
    view.rerender(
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

    await waitFor(() => {
      expect(nextGroupRequests).toBe(1)
    })

    const scheduleWrapper = view.container.querySelector<HTMLElement>(".vt-dash-schedule")
    expect(scheduleWrapper).toHaveAttribute("aria-busy", "true")
    expect(screen.queryByText("Algorithms")).not.toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Story: Campus welcome" })).toBeInTheDocument()
    expect(screen.queryByText("No classes scheduled today")).not.toBeInTheDocument()
  })

  it("does not show a loading skeleton for a non-student ScheduleCard", () => {
    const { container } = renderWithProviders(
      queryClient,
      <ScheduleCard userRole="teacher" userGroupId="group-1" time={FIXED_TIME} />
    )

    const card = container.querySelector<HTMLElement>("[data-refetching]")
    expect(card).not.toBeNull()
    expect(card).toHaveAttribute("aria-busy", "false")
    expect(card?.querySelector('[role="presentation"]')).toBeNull()
    expect(screen.getByText("Your lessons are in the full schedule")).toBeInTheDocument()
    expect(screen.queryByText("No classes scheduled today")).not.toBeInTheDocument()
  })

  it("does not hold the Dashboard schedule card in loading state for a teacher", async () => {
    let storiesRequests = 0
    state.role = "teacher"
    state.groupId = null

    server.use(
      http.get("*/stories", () => {
        storiesRequests += 1
        return HttpResponse.json([])
      })
    )

    const { container } = renderWithProviders(queryClient, <Dashboard />)

    await waitFor(() => {
      expect(storiesRequests).toBe(1)
    })
    expect(await screen.findByText("No stories to show yet")).toBeInTheDocument()

    const scheduleWrapper = container.querySelector<HTMLElement>(".vt-dash-schedule")
    expect(scheduleWrapper).not.toBeNull()
    expect(scheduleWrapper).toHaveAttribute("aria-busy", "false")
    expect(
      scheduleWrapper?.querySelector('.skeleton-morph-skeleton[data-loaded="false"]')
    ).toBeNull()
    expect(screen.getByText("Your lessons are in the full schedule")).toBeInTheDocument()
  })
})
