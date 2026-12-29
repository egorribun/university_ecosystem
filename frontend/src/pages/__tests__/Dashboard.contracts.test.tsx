import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { cleanup, render, screen, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import type { ReactNode } from "react"
import { I18nextProvider } from "react-i18next"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import i18n from "@/i18n/config"
import { AppShellProvider } from "@/contexts/AppShellContext"

const state = vi.hoisted(() => ({
  role: "student" as "student" | "teacher",
  groupId: "group-1" as string | null,
  wide: false,
  schedule: {
    data: [] as unknown[] | undefined,
    isLoading: false,
    isPlaceholderData: false,
    isError: false,
    refetch: vi.fn(),
  },
  stories: {
    data: [] as unknown[] | undefined,
    isLoading: false,
    isPlaceholderData: false,
    isError: false,
    refetch: vi.fn(),
  },
}))

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)
vi.mock("@tanstack/react-router", () => ({
  Link: ({ children }: { children?: ReactNode }) => <a href="/">{children}</a>,
  useNavigate: () => vi.fn(),
}))
vi.mock("@/components/ui/SEO", () => ({ SEO: () => null }))
vi.mock("@/components/layout/PageLayout", () => ({
  PageLayout: ({ children }: { children?: ReactNode }) => <main>{children}</main>,
}))
vi.mock("@/contexts/AuthContext", () => ({
  useAuth: () => ({ user: { role: state.role, group_id: state.groupId }, loading: false }),
}))
vi.mock("@/contexts/LanguageContext", () => ({
  getLocaleForLanguage: () => "en-US",
  useLanguage: () => ({ language: "en" }),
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
  default: (query: string) => state.wide && query.includes("min-width"),
}))
vi.mock("@/hooks/useDashboardSchedule", () => ({
  useDashboardSchedule: () => state.schedule,
}))
vi.mock("@/hooks/useDashboardNews", () => ({
  useDashboardNews: () => ({ isPending: false, isError: false }),
}))
vi.mock("@/hooks/useDashboardEvents", () => ({
  useDashboardEvents: () => ({ isPending: false, isError: false }),
}))
vi.mock("@/hooks/useDashboardStories", () => ({
  useDashboardStories: () => state.stories,
}))
vi.mock("@/components/dashboard/DashboardHero", () => ({
  DashboardHero: ({ storiesSlot }: { storiesSlot?: ReactNode }) => (
    <section aria-label="Dashboard hero">{storiesSlot}</section>
  ),
}))
vi.mock("@/components/dashboard/ScheduleCard", () => ({ ScheduleCard: () => <article /> }))
vi.mock("@/components/dashboard/NewsCard", () => ({ NewsCard: () => <article /> }))
vi.mock("@/components/dashboard/EventsCard", () => ({ EventsCard: () => <article /> }))
vi.mock("@/components/dashboard/DashboardSkeleton", () => ({ DashboardSkeleton: () => null }))
vi.mock("@/components/error/WidgetErrorBoundary", () => ({
  WidgetErrorBoundary: ({ children }: { children?: ReactNode }) => <>{children}</>,
}))

import Dashboard from "@/pages/Dashboard"

function renderDashboard() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={queryClient}>
      <I18nextProvider i18n={i18n}>
        <AppShellProvider>
          <Dashboard />
        </AppShellProvider>
      </I18nextProvider>
    </QueryClientProvider>
  )
}

beforeEach(async () => {
  await i18n.changeLanguage("en")
  window.sessionStorage.setItem("dash-cascade-done", "1")
  state.role = "student"
  state.groupId = "group-1"
  state.wide = false
  state.schedule = {
    data: [],
    isLoading: false,
    isPlaceholderData: false,
    isError: false,
    refetch: vi.fn(),
  }
  state.stories = {
    data: [],
    isLoading: false,
    isPlaceholderData: false,
    isError: false,
    refetch: vi.fn(),
  }
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  window.sessionStorage.clear()
})

describe("Dashboard contracts", () => {
  it("keeps the schedule card busy when an online student has empty placeholder data", () => {
    state.schedule = {
      data: [],
      isLoading: false,
      isPlaceholderData: true,
      isError: false,
      refetch: vi.fn(),
    }
    const { container } = renderDashboard()

    const scheduleWrapper = container.querySelector<HTMLElement>(".vt-dash-schedule")
    expect(scheduleWrapper).toHaveAttribute("aria-busy", "true")
  })

  it("does not mark a teacher schedule card busy for empty placeholder data", () => {
    state.role = "teacher"
    state.groupId = null
    state.schedule = {
      data: [],
      isLoading: false,
      isPlaceholderData: true,
      isError: false,
      refetch: vi.fn(),
    }
    const { container } = renderDashboard()

    const scheduleWrapper = container.querySelector<HTMLElement>(".vt-dash-schedule")
    expect(scheduleWrapper).toHaveAttribute("aria-busy", "false")
  })

  it("marks stories offline when an empty placeholder list is returned offline", () => {
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false)
    state.stories = {
      data: [],
      isLoading: false,
      isPlaceholderData: true,
      isError: false,
      refetch: vi.fn(),
    }
    const { container } = renderDashboard()

    const storiesRegion = container.querySelector<HTMLElement>("[data-fade]")!
    expect(storiesRegion).toHaveAttribute("aria-busy", "false")
    expect(within(storiesRegion).getByText("No connection")).toBeInTheDocument()
    expect(within(storiesRegion).queryByText("No stories to show yet")).not.toBeInTheDocument()
  })

  it("keeps stories busy while online placeholder data is empty", () => {
    state.stories = {
      data: [],
      isLoading: false,
      isPlaceholderData: true,
      isError: false,
      refetch: vi.fn(),
    }
    const { container } = renderDashboard()

    const storiesRegion = container.querySelector<HTMLElement>("[data-fade]")!
    expect(storiesRegion).toHaveAttribute("aria-busy", "true")
    expect(within(storiesRegion).queryByText("No stories to show yet")).not.toBeInTheDocument()
  })

  it("renders stories error state and retries when stories are placed inside the hero", async () => {
    const user = userEvent.setup()
    state.wide = true
    const refetchStories = vi.fn()
    state.stories = {
      data: undefined,
      isLoading: false,
      isPlaceholderData: false,
      isError: true,
      refetch: refetchStories,
    }
    renderDashboard()

    const hero = screen.getByRole("region", { name: "Dashboard hero" })
    expect(within(hero).getByRole("alert")).toHaveTextContent("Something went wrong")
    await user.click(within(hero).getByRole("button", { name: "Try again" }))
    expect(refetchStories).toHaveBeenCalledOnce()
  })
})
