import { Suspense, type ReactNode } from "react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { createLazyI18n, SUSPENDING_LAZY_I18N } from "@/tests/__tests__/lazyI18n.helper"
import { http, HttpResponse } from "msw"
import { I18nextProvider } from "react-i18next"
import { render, screen, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import enCommon from "@/i18n/locales/en/common.json"
import enDashboard from "@/i18n/locales/en/dashboard.json"
import enNavigation from "@/i18n/locales/en/navigation.json"
import { server } from "@/tests/mocks/server"

type DashboardScheduleModule = typeof import("@/hooks/useDashboardSchedule")

type DashboardUser = {
  role?: "student" | "teacher" | "admin" | null
  group_id?: string | null
}

const state = vi.hoisted(() => ({
  authLoading: false,
  user: { role: "student", group_id: "group-1" } as DashboardUser | null,
  language: "en" as "en" | "ru",
  storiesInHero: true,
  prefersReducedMotion: false,
  clockReady: true,
  useRealScheduleQuery: false,
  scheduleQuery: { isLoading: false },
  newsQuery: { isPending: false, isLoading: false },
  eventsQuery: { isPending: false, isLoading: false },
  storiesData: [] as Array<{ id: string; title: string; cta_url: string | null }>,
  storiesLoading: false,
}))

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)

vi.mock("@/components/layout/PageLayout", () => ({
  PageLayout: ({ children }: { children?: ReactNode }) => <main>{children}</main>,
}))

vi.mock("@/contexts/AuthContext", () => ({
  useAuth: () => ({ user: state.user, loading: state.authLoading }),
}))

vi.mock("@/contexts/LanguageContext", () => ({
  getLocaleForLanguage: (language: string) => (language === "ru" ? "ru-RU" : "en-US"),
  useLanguage: () => ({ language: state.language }),
}))

vi.mock("@/hooks/useClock", () => ({
  useClock: () => ({
    hh: "10",
    mm: "30",
    dateStr: "Monday",
    time: new Date("2026-10-05T10:30:00.000Z"),
    isReady: state.clockReady,
  }),
}))

vi.mock("@/hooks/useMediaQuery", () => ({
  default: (query: string) => {
    if (query.includes("prefers-reduced-motion")) return state.prefersReducedMotion
    if (query.includes("min-width")) return state.storiesInHero
    return false
  },
}))

vi.mock("@/hooks/useDashboardSchedule", async (importOriginal) => {
  const actual = await importOriginal<DashboardScheduleModule>()
  return {
    ...actual,
    useDashboardSchedule: (...args: Parameters<typeof actual.useDashboardSchedule>) => {
      if (state.useRealScheduleQuery) {
        return actual.useDashboardSchedule(...args)
      }
      return state.scheduleQuery
    },
  }
})

vi.mock("@/hooks/useDashboardNews", () => ({
  useDashboardNews: () => state.newsQuery,
}))

vi.mock("@/hooks/useDashboardEvents", () => ({
  useDashboardEvents: () => state.eventsQuery,
}))

vi.mock("@/hooks/useDashboardStories", () => ({
  useDashboardStories: () => ({
    data: state.storiesData,
    isLoading: state.storiesLoading,
  }),
}))

vi.mock("@/components/dashboard/DashboardHero", () => ({
  DashboardHero: ({ storiesSlot }: { storiesSlot?: ReactNode }) => (
    <section aria-label="Dashboard hero">{storiesSlot}</section>
  ),
}))

vi.mock("@/components/stories", () => ({
  DashboardStories: () => <section aria-label="Dashboard stories">Stories</section>,
}))

vi.mock("@/components/dashboard/ScheduleCard", () => ({
  ScheduleCard: () => (
    <article>
      <h2>Schedule content</h2>
    </article>
  ),
}))

vi.mock("@/components/dashboard/NewsCard", () => ({
  NewsCard: () => (
    <article>
      <h2>News content</h2>
    </article>
  ),
}))

vi.mock("@/components/dashboard/EventsCard", () => ({
  EventsCard: () => (
    <article>
      <h2>Events content</h2>
    </article>
  ),
}))

vi.mock("@/components/dashboard/DashboardSkeleton", () => ({
  DashboardSkeleton: () => <div role="status">Loading dashboard</div>,
}))

vi.mock("@/components/error/WidgetErrorBoundary", () => ({
  WidgetErrorBoundary: ({ children, widgetName }: { children: ReactNode; widgetName: string }) => (
    <section aria-label={widgetName}>{children}</section>
  ),
}))

import Dashboard from "../Dashboard"

const originalMatchMediaDescriptor = Object.getOwnPropertyDescriptor(window, "matchMedia")

beforeEach(() => {
  state.authLoading = false
  state.user = { role: "student", group_id: "group-1" }
  state.language = "en"
  state.storiesInHero = true
  state.prefersReducedMotion = false
  state.clockReady = true
  state.useRealScheduleQuery = false
  state.scheduleQuery = { isLoading: false }
  state.newsQuery = { isPending: false, isLoading: false }
  state.eventsQuery = { isPending: false, isLoading: false }
  state.storiesData = []
  state.storiesLoading = false
  window.sessionStorage.clear()
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  if (originalMatchMediaDescriptor) {
    Object.defineProperty(window, "matchMedia", originalMatchMediaDescriptor)
  }
  window.sessionStorage.clear()
})

describe("Dashboard page", () => {
  it("renders skeleton rows while cards are loading and removes them once loaded", () => {
    window.sessionStorage.setItem("dash-cascade-done", "1")
    state.scheduleQuery = { isLoading: true }
    state.newsQuery = { isPending: true, isLoading: true }
    state.eventsQuery = { isPending: true, isLoading: true }

    const loadingView = render(<Dashboard />)

    const loadingSchedule = screen.getByRole("region", { name: "ScheduleCard" })
    const loadingNews = screen.getByRole("region", { name: "NewsCard" })
    const loadingEvents = screen.getByRole("region", { name: "EventsCard" })

    // Each card renders repeated row placeholders beyond its header/filter skeleton blocks.
    expect(loadingSchedule.querySelectorAll('[aria-busy="true"]').length).toBeGreaterThan(1)
    expect(loadingNews.querySelectorAll('[aria-busy="true"]').length).toBeGreaterThan(1)
    expect(loadingEvents.querySelectorAll('[aria-busy="true"]').length).toBeGreaterThan(3)
    expect(screen.queryByRole("heading", { name: "Schedule content" })).not.toBeInTheDocument()
    expect(screen.queryByRole("heading", { name: "News content" })).not.toBeInTheDocument()
    expect(screen.queryByRole("heading", { name: "Events content" })).not.toBeInTheDocument()
    loadingView.unmount()

    state.scheduleQuery = { isLoading: false }
    state.newsQuery = { isPending: false, isLoading: false }
    state.eventsQuery = { isPending: false, isLoading: false }

    render(<Dashboard />)

    expect(screen.getByRole("heading", { name: "Schedule content" })).toBeInTheDocument()
    expect(screen.getByRole("heading", { name: "News content" })).toBeInTheDocument()
    expect(screen.getByRole("heading", { name: "Events content" })).toBeInTheDocument()
    expect(screen.getByRole("region", { name: "ScheduleCard" }).parentElement).toHaveAttribute(
      "aria-busy",
      "false"
    )
    expect(screen.getByRole("region", { name: "NewsCard" }).parentElement).toHaveAttribute(
      "aria-busy",
      "false"
    )
    expect(screen.getByRole("region", { name: "EventsCard" }).parentElement).toHaveAttribute(
      "aria-busy",
      "false"
    )
  })

  it("loads the dashboard namespace without requesting unknown namespaces and publishes the localized page title in document.title", async () => {
    window.sessionStorage.setItem("dash-cascade-done", "1")
    const failedNamespaces: string[] = []
    const lazyI18n = createLazyI18n(
      {
        dashboard: enDashboard,
        navigation: enNavigation,
        common: enCommon,
      },
      { ...SUSPENDING_LAZY_I18N, failedNamespaces }
    )

    render(
      <I18nextProvider i18n={lazyI18n}>
        <Suspense fallback={<span>Loading translations</span>}>
          <Dashboard />
        </Suspense>
      </I18nextProvider>
    )

    expect(await screen.findByRole("heading", { name: "Schedule content" })).toBeInTheDocument()
    expect(document.title).toBe(`${enDashboard.pageTitle} | University Ecosystem`)
    expect(failedNamespaces).toEqual([])
  })

  it.each([
    {
      label: "both schedule data and clock are ready",
      scheduleLoading: false,
      clockReady: true,
      expectedBusy: "false",
      expectsCard: true,
    },
    {
      label: "schedule data is still loading while clock is ready",
      scheduleLoading: true,
      clockReady: true,
      expectedBusy: "true",
      expectsCard: false,
    },
    {
      label: "clock is not yet ready while schedule data is loaded",
      scheduleLoading: false,
      clockReady: false,
      expectedBusy: "true",
      expectsCard: false,
    },
  ])(
    "sets schedule aria-busy and reveals ScheduleCard only when $label",
    ({ scheduleLoading, clockReady, expectedBusy, expectsCard }) => {
      window.sessionStorage.setItem("dash-cascade-done", "1")
      state.scheduleQuery = { isLoading: scheduleLoading }
      state.clockReady = clockReady

      render(<Dashboard />)

      const scheduleWrapper = screen.getByRole("region", { name: "ScheduleCard" }).parentElement
      expect(scheduleWrapper).toHaveAttribute("aria-busy", expectedBusy)
      if (expectsCard) {
        expect(screen.getByRole("heading", { name: "Schedule content" })).toBeInTheDocument()
      } else {
        expect(screen.queryByRole("heading", { name: "Schedule content" })).not.toBeInTheDocument()
      }
    }
  )

  it("fetches the student's group schedule using the authenticated user's role and group id", async () => {
    window.sessionStorage.setItem("dash-cascade-done", "1")
    state.useRealScheduleQuery = true
    state.user = { role: "student", group_id: "group-42" }
    const requestedUrls: string[] = []
    server.use(
      http.get("*/schedule/group-42", ({ request }) => {
        requestedUrls.push(new URL(request.url).pathname)
        return HttpResponse.json([
          {
            id: "lesson-1",
            subject: "Calculus",
            teacher: "Prof. Euler",
            room: "204",
            lesson_type: "lecture",
            weekday: "Monday",
            start_time: "09:00",
            end_time: "10:30",
            parity: "both",
          },
        ])
      })
    )
    const queryClient = new QueryClient()

    try {
      render(
        <QueryClientProvider client={queryClient}>
          <Dashboard />
        </QueryClientProvider>
      )

      await waitFor(() => {
        expect(requestedUrls).toEqual(["/schedule/group-42"])
      })
      expect(
        queryClient.getQueryData(["dashboard", "schedule", "student", "group-42"])
      ).toHaveLength(1)
    } finally {
      queryClient.clear()
    }
  })

  it("mounts without crashing when sessionStorage is unavailable and motion is enabled", () => {
    state.prefersReducedMotion = false
    vi.stubGlobal("sessionStorage", undefined)

    render(<Dashboard />)

    expect(screen.getByRole("heading", { name: "Schedule content" })).toBeInTheDocument()
  })

  it("starts the cascade safely when window.matchMedia is undefined", () => {
    state.prefersReducedMotion = false
    Object.defineProperty(window, "matchMedia", {
      value: undefined,
      writable: true,
      configurable: true,
    })

    render(<Dashboard />)

    expect(window.sessionStorage.getItem("dash-cascade-done")).toBe("1")
    expect(screen.getByRole("heading", { name: "Schedule content" })).toBeInTheDocument()
  })

  it("skips the cascade only when the reduced-motion media query itself matches", () => {
    state.prefersReducedMotion = false
    vi.spyOn(window, "matchMedia").mockImplementation((query) => ({
      matches: query === "(prefers-reduced-motion: reduce)",
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }))

    render(<Dashboard />)

    expect(window.sessionStorage.getItem("dash-cascade-done")).toBeNull()
  })

  it("omits the below-hero E2E stories stub in production mode and on wide E2E viewports", async () => {
    window.sessionStorage.setItem("dash-cascade-done", "1")
    state.storiesInHero = false

    const normalView = render(<Dashboard />)
    expect(screen.getByRole("region", { name: "Dashboard stories" })).toBeInTheDocument()
    expect(document.querySelector('[data-e2e-stub="dashboard-stories"]')).toBeNull()
    normalView.unmount()

    vi.stubEnv("VITE_E2E_MODE", "1")
    vi.resetModules()
    state.storiesInHero = true
    const { default: E2EDashboard } = await import("../Dashboard")

    const wideE2EView = render(<E2EDashboard />)
    expect(document.querySelector('[data-e2e-stub="dashboard-hero"]')).toBeInTheDocument()
    expect(document.querySelector('[data-e2e-stub="dashboard-stories"]')).toBeNull()
    wideE2EView.unmount()

    state.storiesInHero = false
    render(<E2EDashboard />)
    expect(document.querySelector('[data-e2e-stub="dashboard-hero"]')).toBeInTheDocument()
    expect(document.querySelector('[data-e2e-stub="dashboard-stories"]')).toBeInTheDocument()
  })
})
