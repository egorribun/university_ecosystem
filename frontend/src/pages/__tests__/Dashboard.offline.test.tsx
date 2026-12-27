import type { ReactNode } from "react"
import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { HttpResponse, http, type JsonBodyType } from "msw"
import { I18nextProvider } from "react-i18next"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { AppShellProvider } from "@/contexts/AppShellContext"
import { CampusTimezoneProvider } from "@/contexts/CampusTimezoneContext"
import { LanguageProvider } from "@/contexts/LanguageContext"
import type { DashboardLesson } from "@/hooks/useDashboardSchedule"
import i18n from "@/i18n/config"
import { useAuthStore } from "@/stores/useAuthStore"
import { testUser } from "@/tests/mocks/handlers"
import { server } from "@/tests/mocks/server"

// What the dashboard shows for data that was never loaded while the browser is
// offline. The queries, the cards and the story strip are all real.

const FIXED_TIME = new Date("2026-10-05T10:30:00.000Z")
const auth = vi.hoisted(() => ({ role: "student" as "student" | "teacher" }))
// A wide window puts the stories inside the greeting card.
const media = vi.hoisted(() => ({ wide: false }))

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
  useAuth: () => ({ user: { role: auth.role, group_id: "group-1" }, loading: false }),
}))
vi.mock("@/hooks/useClock", () => ({
  useClock: () => ({ hh: "10", mm: "30", dateStr: "Monday", time: FIXED_TIME, isReady: true }),
}))
vi.mock("@/hooks/useMediaQuery", () => ({
  default: (query: string) => media.wide && query.includes("min-width"),
}))
vi.mock("@/components/dashboard/DashboardHero", () => ({
  DashboardHero: ({ storiesSlot }: { storiesSlot?: ReactNode }) => <>{storiesSlot}</>,
}))

import Dashboard from "@/pages/Dashboard"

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

const story = {
  id: "story-1",
  title: "Open day",
  short_text: "Come and see",
  created_at: "2026-10-05T08:00:00Z",
  published_at: "2026-10-05T08:00:00Z",
  expires_at: "2026-10-06T08:00:00Z",
  is_active: true,
}

// "silent": requests stay unanswered, as on a line that is up but leads nowhere.
let network: "up" | "down" | "silent" = "up"
const WIDGETS = ["schedule", "stories", "news", "events"] as const
type Widget = (typeof WIDGETS)[number]
let requests: Record<Widget, number>

function serve(name: Widget, body: JsonBodyType) {
  return () => {
    requests[name] += 1
    if (network === "silent") return new Promise<never>(() => undefined)
    return network === "up" ? HttpResponse.json(body) : HttpResponse.error()
  }
}

/** The browser reports the connection; TanStack Query hears the events. */
function connection(to: "up" | "down") {
  network = to
  vi.spyOn(navigator, "onLine", "get").mockReturnValue(to === "up")
  act(() => {
    window.dispatchEvent(new Event(to === "up" ? "online" : "offline"))
  })
}

/** Opened without a connection: the browser never fired an event. */
function openedOffline() {
  network = "down"
  vi.spyOn(navigator, "onLine", "get").mockReturnValue(false)
}

function renderDashboard() {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: 1, retryDelay: 0, networkMode: "offlineFirst" },
    },
  })
  const view = render(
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
  const region = (selector: string) => {
    const element = view.container.querySelector<HTMLElement>(selector)
    if (!element) throw new Error(`Missing ${selector}`)
    return element
  }
  return {
    queryClient,
    schedule: () => region(".vt-dash-schedule"),
    stories: () => region("[data-fade]"),
    news: () => region(".vt-dash-news"),
    events: () => region(".vt-dash-events"),
  }
}

type Page = ReturnType<typeof renderDashboard>

async function expectLoaded() {
  expect(await screen.findByText("Algorithms")).toBeInTheDocument()
  expect(await screen.findByText("No stories to show yet")).toBeInTheDocument()
  expect(await screen.findByText("No news to share yet")).toBeInTheDocument()
  expect(await screen.findByText("No events scheduled yet")).toBeInTheDocument()
}

async function expectNoConnectionEverywhere(page: Page) {
  for (const widget of WIDGETS) await expectNoConnection(page[widget])
  // Nothing was looked up, so nothing may be called empty.
  expect(screen.queryByText("No classes scheduled today")).not.toBeInTheDocument()
  expect(screen.queryByText("No stories to show yet")).not.toBeInTheDocument()
  expect(screen.queryByText("No news to share yet")).not.toBeInTheDocument()
  expect(screen.queryByText("No events scheduled yet")).not.toBeInTheDocument()
}

async function expectNoConnection(region: () => HTMLElement) {
  await waitFor(() => expect(within(region()).getByText("No connection")).toBeInTheDocument())
  // The app's offline banner announces the state once for the whole page.
  expect(within(region()).queryByRole("status")).not.toBeInTheDocument()
  expect(within(region()).getByRole("button", { name: "Try again" })).toBeInTheDocument()
  expect(region()).toHaveAttribute("aria-busy", "false")
  expect(region().querySelector('[data-loaded="false"]')).toBeNull()
  expect(within(region()).queryByRole("alert")).not.toBeInTheDocument()
}

describe("Dashboard offline, data never loaded", () => {
  let previousAuthState: ReturnType<typeof useAuthStore.getState>
  let client: QueryClient | undefined

  beforeEach(() => {
    auth.role = "student"
    media.wide = false
    network = "up"
    requests = { schedule: 0, stories: 0, news: 0, events: 0 }
    window.sessionStorage.setItem("dash-cascade-done", "1")
    window.localStorage.setItem("ue:language", "en")
    window.__UE_SELECTED_LANG__ = "en"
    previousAuthState = useAuthStore.getState()
    useAuthStore.setState({
      user: { ...testUser, role: "student", group_id: "group-1" },
      loading: false,
    })
    server.use(
      http.get("*/schedule/group-1", serve("schedule", [mondayLesson])),
      http.get("*/stories", serve("stories", [])),
      http.get("*/news", serve("news", { items: [], has_more: false, next_cursor: null })),
      http.get("*/events", serve("events", { items: [], has_more: false, next_cursor: null }))
    )
  })

  afterEach(async () => {
    cleanup()
    await client?.cancelQueries()
    client?.clear()
    vi.restoreAllMocks()
    onlineManager.setOnline(true)
    server.resetHandlers()
    useAuthStore.setState({
      user: previousAuthState.user,
      loading: previousAuthState.loading,
      pendingMfa: previousAuthState.pendingMfa,
      authOperation: previousAuthState.authOperation,
    })
    Reflect.deleteProperty(window, "__UE_SELECTED_LANG__")
    window.sessionStorage.clear()
    window.localStorage.clear()
  })

  it("says there is no connection instead of placeholders, and loads when it is back", async () => {
    onlineManager.setOnline(false)
    openedOffline()
    const page = renderDashboard()
    client = page.queryClient

    await expectNoConnectionEverywhere(page)

    connection("up")

    await expectLoaded()
    expect(screen.queryByText("No connection")).not.toBeInTheDocument()
  })

  it("says so for stories shown beside the greeting too", async () => {
    media.wide = true
    onlineManager.setOnline(false)
    openedOffline()
    const page = renderDashboard()
    client = page.queryClient

    await expectNoConnection(page.stories)
  })

  it("says so while the requests are still waiting for an answer", async () => {
    openedOffline()
    network = "silent"
    const page = renderDashboard()
    client = page.queryClient

    await waitFor(() => {
      for (const widget of WIDGETS) expect(requests[widget]).toBeGreaterThan(0)
    })

    await expectNoConnectionEverywhere(page)
  })

  it("keeps the loaded story when the language changes without a connection", async () => {
    server.use(http.get("*/stories", serve("stories", [story])))
    const page = renderDashboard()
    client = page.queryClient
    expect(await screen.findByRole("button", { name: /Open day/ })).toBeInTheDocument()

    connection("down")
    onlineManager.setOnline(false)
    await act(async () => {
      await i18n.changeLanguage("ru")
    })

    expect(within(page.stories()).getByRole("button", { name: /Open day/ })).toBeInTheDocument()
    expect(within(page.stories()).queryByText("Нет соединения")).not.toBeInTheDocument()
    await act(async () => {
      await i18n.changeLanguage("en")
    })
  })

  it("tries again on request and by itself when it was opened without a connection", async () => {
    openedOffline()
    const page = renderDashboard()
    client = page.queryClient

    await expectNoConnectionEverywhere(page)

    const before = { ...requests }
    for (const widget of WIDGETS) {
      await userEvent.click(within(page[widget]()).getByRole("button", { name: "Try again" }))
    }
    await waitFor(() => {
      for (const widget of WIDGETS) expect(requests[widget]).toBeGreaterThan(before[widget])
    })
    await expectNoConnectionEverywhere(page)

    // No "offline" event came before, so only the page itself can notice.
    connection("up")

    await expectLoaded()
    expect(screen.queryByText("No connection")).not.toBeInTheDocument()
  })

  it("claims no missing connection for a schedule the card never asks for", async () => {
    auth.role = "teacher"
    openedOffline()
    const page = renderDashboard()
    client = page.queryClient

    await expectNoConnection(page.news)

    expect(within(page.schedule()).getByText("Your lessons are in the full schedule")).toBeVisible()
    expect(within(page.schedule()).queryByText("No connection")).not.toBeInTheDocument()
  })

  it("keeps what was loaded when the connection is lost afterwards", async () => {
    const page = renderDashboard()
    client = page.queryClient
    await expectLoaded()

    connection("down")

    await expectLoaded()
    expect(screen.queryByText("No connection")).not.toBeInTheDocument()
  })
})
