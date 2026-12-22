import { Suspense, type ReactNode } from "react"
import { I18nextProvider } from "react-i18next"
import { render, screen } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createLazyI18n, SUSPENDING_LAZY_I18N } from "@/tests/helpers/lazyI18n"
import enCommon from "@/i18n/locales/en/common.json"
import enDashboard from "@/i18n/locales/en/dashboard.json"
import enNavigation from "@/i18n/locales/en/navigation.json"

const state = vi.hoisted(() => ({ authLoading: false }))

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)
vi.mock("@/components/layout/PageLayout", () => ({
  PageLayout: ({
    children,
    variant,
    className,
  }: {
    children?: ReactNode
    variant?: string
    className?: string
  }) => (
    <main data-variant={variant} className={className}>
      {children}
    </main>
  ),
}))
vi.mock("@/contexts/AuthContext", () => ({
  useAuth: () => ({ user: { role: "student", group_id: "group-1" }, loading: state.authLoading }),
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
vi.mock("@/hooks/useMediaQuery", () => ({ default: () => false }))
vi.mock("@/hooks/useDashboardSchedule", () => ({
  useDashboardSchedule: () => ({ isLoading: false }),
}))
vi.mock("@/hooks/useDashboardNews", () => ({ useDashboardNews: () => ({ isPending: false }) }))
vi.mock("@/hooks/useDashboardEvents", () => ({
  useDashboardEvents: () => ({ isPending: false }),
}))
vi.mock("@/hooks/useDashboardStories", () => ({
  useDashboardStories: () => ({ data: [], isLoading: false }),
}))
vi.mock("@/components/dashboard/DashboardHero", () => ({ DashboardHero: () => null }))
vi.mock("@/components/stories", () => ({ DashboardStories: () => null }))
vi.mock("@/components/dashboard/ScheduleCard", () => ({ ScheduleCard: () => <article /> }))
vi.mock("@/components/dashboard/NewsCard", () => ({ NewsCard: () => <article /> }))
vi.mock("@/components/dashboard/EventsCard", () => ({ EventsCard: () => <article /> }))
vi.mock("@/components/dashboard/DashboardSkeleton", () => ({
  DashboardSkeleton: () => <div role="status">Loading dashboard</div>,
}))
vi.mock("@/components/error/WidgetErrorBoundary", () => ({
  WidgetErrorBoundary: ({ children }: { children: ReactNode }) => <>{children}</>,
}))

import Dashboard from "../Dashboard"

function renderTranslated() {
  const lazyI18n = createLazyI18n(
    { dashboard: enDashboard, navigation: enNavigation, common: enCommon },
    SUSPENDING_LAZY_I18N
  )
  return render(
    <I18nextProvider i18n={lazyI18n}>
      <Suspense fallback={<span>Loading translations</span>}>
        <Dashboard />
      </Suspense>
    </I18nextProvider>
  )
}

beforeEach(() => {
  state.authLoading = false
  document.title = ""
  window.sessionStorage.setItem("dash-cascade-done", "1")
})

afterEach(() => {
  window.sessionStorage.clear()
  vi.restoreAllMocks()
})

describe("Dashboard page frame", () => {
  it("fills the full page width and titles the tab once the account is known", async () => {
    renderTranslated()

    expect(await screen.findByRole("main")).toHaveAttribute("data-variant", "full")
    expect(document.title).toBe(`${enDashboard.pageTitle} | University Ecosystem`)
  })

  it("fills the full page width and titles the tab while the account is still loading", async () => {
    state.authLoading = true

    renderTranslated()

    expect(await screen.findByText("Loading dashboard")).toBeInTheDocument()
    expect(screen.getByRole("main")).toHaveAttribute("data-variant", "full")
    expect(document.title).toBe(`${enDashboard.pageTitle} | University Ecosystem`)
  })
})
