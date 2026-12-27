import type { ReactNode } from "react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { HttpResponse, http } from "msw"
import { I18nextProvider } from "react-i18next"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { AppShellProvider } from "@/contexts/AppShellContext"
import { CampusTimezoneProvider } from "@/contexts/CampusTimezoneContext"
import { LanguageProvider } from "@/contexts/LanguageContext"
import {
  createDashboardStoriesQueryKey,
  dashboardStoriesQueryKey,
} from "@/hooks/useDashboardStories"
import i18n from "@/i18n/config"
import { testUser } from "@/tests/mocks/handlers"
import { server } from "@/tests/mocks/server"

const state = vi.hoisted(() => ({
  storiesInHero: false,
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
  useAuth: () => ({ user: { role: "student", group_id: "group-1" }, loading: false }),
}))

vi.mock("@/hooks/useClock", () => ({
  useClock: () => ({
    hh: "10",
    mm: "30",
    dateStr: "Monday",
    time: new Date("2026-10-05T10:30:00.000Z"),
    isReady: true,
  }),
}))

vi.mock("@/hooks/useMediaQuery", () => ({
  default: (query: string) => {
    if (query.includes("prefers-reduced-motion")) return false
    if (query.includes("min-width")) return state.storiesInHero
    return false
  },
}))

vi.mock("@/hooks/useDashboardSchedule", () => ({
  useDashboardSchedule: () => ({ isLoading: false }),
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

vi.mock("@/components/dashboard/ScheduleCard", () => ({
  ScheduleCard: () => <article />,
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

import { StoryList } from "@/components/stories/StoryList"
import Dashboard from "@/pages/Dashboard"

const validStory = {
  id: "uuid-story-1",
  title: "Campus welcome",
  title_en: "Campus welcome",
  short_text: "Welcome back to campus",
  short_text_en: "Welcome back to campus",
  cover_url: null,
  cover_url_optimized: null,
  cta_url: null,
  published_at: "2026-10-05T09:00:00.000Z",
  expires_at: "2026-10-06T09:00:00.000Z",
  is_active: true,
  created_by: testUser.id,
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

describe("DashboardStories error and retry", () => {
  let queryClient: QueryClient

  beforeEach(() => {
    state.storiesInHero = false
    window.sessionStorage.setItem("dash-cascade-done", "1")
    window.localStorage.setItem("ue:language", "en")
    window.__UE_SELECTED_LANG__ = "en"
    queryClient = createQueryClient()
  })

  afterEach(() => {
    queryClient.clear()
    server.resetHandlers()
    Reflect.deleteProperty(window, "__UE_SELECTED_LANG__")
    window.sessionStorage.clear()
  })

  it.each([true, false])(
    "shows an error alert with retry instead of empty state when stories fail (storiesInHero=%s)",
    async (storiesInHero) => {
      state.storiesInHero = storiesInHero
      let requestCount = 0

      server.use(
        http.get("*/stories", () => {
          requestCount += 1
          if (requestCount === 1) {
            return HttpResponse.json({ detail: "Stories unavailable" }, { status: 500 })
          }
          return HttpResponse.json([validStory])
        })
      )

      const user = userEvent.setup()
      renderDashboard(queryClient)

      await waitFor(() => {
        expect(requestCount).toBe(1)
        expect(queryClient.getQueryState(createDashboardStoriesQueryKey("en"))?.fetchStatus).toBe(
          "idle"
        )
      })

      const alert = screen.getByRole("alert")
      expect(alert).toHaveTextContent("Something went wrong")
      expect(screen.queryByText("No stories to show yet")).not.toBeInTheDocument()

      await user.click(screen.getByRole("button", { name: "Try again" }))

      await waitFor(() => {
        expect(requestCount).toBe(2)
      })
      expect(
        await screen.findByRole("button", { name: "Story: Campus welcome" })
      ).toBeInTheDocument()
      expect(screen.queryByRole("alert")).not.toBeInTheDocument()
    }
  )

  it("keeps cached stories visible when a later refetch fails", async () => {
    let requestCount = 0

    server.use(
      http.get("*/stories", () => {
        requestCount += 1
        return HttpResponse.json([validStory])
      })
    )

    renderDashboard(queryClient)

    expect(await screen.findByRole("button", { name: "Story: Campus welcome" })).toBeInTheDocument()
    expect(requestCount).toBe(1)

    server.use(
      http.get("*/stories", () => {
        requestCount += 1
        return HttpResponse.json({ detail: "Stories unavailable" }, { status: 500 })
      })
    )

    await act(async () => {
      await queryClient.refetchQueries({ queryKey: dashboardStoriesQueryKey })
    })

    await waitFor(() => {
      expect(requestCount).toBe(2)
    })
    expect(screen.getByRole("button", { name: "Story: Campus welcome" })).toBeInTheDocument()
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
  })

  it("renders the error alert without a retry button when StoryList has no onRetry handler", () => {
    render(
      <I18nextProvider i18n={i18n}>
        <StoryList stories={[]} loading={false} isError onOpenStory={vi.fn()} />
      </I18nextProvider>
    )

    expect(screen.getByRole("alert")).toHaveTextContent("Something went wrong")
    expect(screen.queryByRole("button", { name: "Try again" })).not.toBeInTheDocument()
    expect(screen.queryByText("No stories to show yet")).not.toBeInTheDocument()
  })

  it("keeps cached stories visible in StoryList even when isError is true", () => {
    render(
      <I18nextProvider i18n={i18n}>
        <StoryList
          stories={[validStory]}
          loading={false}
          isError
          onRetry={vi.fn()}
          onOpenStory={vi.fn()}
        />
      </I18nextProvider>
    )

    expect(screen.getByRole("button", { name: "Story: Campus welcome" })).toBeInTheDocument()
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
  })
})
