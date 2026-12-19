import type { ComponentType, CSSProperties, MouseEventHandler, ReactNode } from "react"
import { act, fireEvent, render, screen } from "@testing-library/react"
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"

type DashboardUser = { role?: string | null; group_id?: string | null }
type Story = { id: string; title: string; cta_url: string | null }

const state = vi.hoisted(() => ({
  authLoading: false,
  user: { role: "student", group_id: "group-1" } as DashboardUser | null,
  language: "en",
  narrow: false,
  storiesInHero: true,
  reduced: false,
  storiesData: undefined as Story[] | undefined,
  storiesLoading: false,
  scheduleQuery: { isLoading: false },
  newsQuery: { isPending: false, isLoading: false },
  eventsQuery: { isPending: false, isLoading: false },
  queryClient: { id: "dashboard-test-client" },
  prefetch: vi.fn(),
}))

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string) => key,
  }),
}))

vi.mock("@tanstack/react-query", () => ({
  useQueryClient: () => state.queryClient,
}))

vi.mock("framer-motion", async () => {
  const { useRef, useState } = await import("react")

  const MotionDiv = ({
    children,
    className,
    style,
    onMouseMove,
    onMouseLeave,
    initial,
    animate,
  }: {
    children?: ReactNode
    className?: string
    style?: CSSProperties
    onMouseMove?: MouseEventHandler<HTMLDivElement>
    onMouseLeave?: MouseEventHandler<HTMLDivElement>
    initial?: unknown
    animate?: { status?: string }
  }) => (
    <div
      className={className}
      style={style}
      onMouseMove={onMouseMove}
      onMouseLeave={onMouseLeave}
      data-testid="motion-card"
      data-cascade={initial || animate?.status === "hidden" ? "active" : "idle"}
    >
      {children}
    </div>
  )

  function useAnimationControls() {
    const [status, setStatus] = useState("visible")
    const statusRef = useRef(status)
    statusRef.current = status
    const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
    const resolveRef = useRef<(() => void) | undefined>(undefined)
    const [controls] = useState(() => ({
      get status() {
        return statusRef.current
      },
      set(target: { opacity?: number }) {
        setStatus(target.opacity === 0 ? "hidden" : "visible")
      },
      start(definition: { transition?: { duration?: number; delay?: number } }) {
        return new Promise<void>((resolve) => {
          resolveRef.current = resolve
          timerRef.current = setTimeout(
            () => {
              timerRef.current = undefined
              resolveRef.current = undefined
              setStatus("visible")
              resolve()
            },
            ((definition.transition?.duration ?? 0) + (definition.transition?.delay ?? 0)) * 1000
          )
        })
      },
      stop() {
        if (timerRef.current !== undefined) clearTimeout(timerRef.current)
        timerRef.current = undefined
        const resolve = resolveRef.current
        resolveRef.current = undefined
        resolve?.()
      },
    }))
    return controls
  }

  return { m: { div: MotionDiv }, useAnimationControls }
})

vi.mock("@/components/ui/SEO", () => ({
  SEO: ({ title }: { title: string }) => <span data-testid="seo" data-title={title} />,
}))

vi.mock("@/components/layout/PageLayout", () => ({
  PageLayout: ({ children, className }: { children?: ReactNode; className?: string }) => (
    <main data-testid="page-layout" className={className}>
      {children}
    </main>
  ),
}))

vi.mock("@/contexts/AuthContext", () => ({
  useAuth: () => ({ user: state.user, loading: state.authLoading }),
}))

vi.mock("@/contexts/LanguageContext", () => ({
  getLocaleForLanguage: (language: string) => `${language}-locale`,
  useLanguage: () => ({ language: state.language }),
}))

vi.mock("@/hooks/useClock", () => ({
  useClock: () => ({
    hh: "10",
    mm: "30",
    dateStr: "Friday",
    time: new Date(2026, 7, 3, 10, 30),
    isReady: true,
  }),
}))

vi.mock("@/hooks/useMediaQuery", () => ({
  default: (query: string) => {
    if (query.includes("max-width")) return state.narrow
    if (query.includes("min-width")) return state.storiesInHero
    return state.reduced
  },
}))

vi.mock("@/hooks/useDashboardSchedule", () => ({
  useDashboardSchedule: () => state.scheduleQuery,
}))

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
  prefetchDashboardStories: state.prefetch,
}))

vi.mock("@/components/dashboard/DashboardHero", () => ({
  DashboardHero: ({ time, storiesSlot }: { time: Date; storiesSlot?: ReactNode }) => (
    <section data-testid="dashboard-hero">
      <span data-testid="hero-time">{time.toISOString()}</span>
      {storiesSlot ? <div data-testid="hero-stories">{storiesSlot}</div> : null}
    </section>
  ),
}))

vi.mock("@/components/stories", () => ({
  DashboardStories: ({
    stories,
    loading,
    onPrefetch,
    onStoryOpen,
    maxVisibleStories,
  }: {
    stories: Story[]
    loading: boolean
    onPrefetch: () => void
    onStoryOpen: () => void
    maxVisibleStories?: number
  }) => (
    <section
      data-testid="dashboard-stories"
      data-loading={String(loading)}
      data-count={String(stories.length)}
      data-max-visible={maxVisibleStories === undefined ? "all" : String(maxVisibleStories)}
    >
      <button type="button" onMouseEnter={onPrefetch}>
        prefetch stories
      </button>
      {stories.length > 0 && (
        <button type="button" onClick={onStoryOpen}>
          open story
        </button>
      )}
      {stories.map((story) => (
        <span key={story.id} data-testid="story" data-cta={story.cta_url ?? "none"}>
          {story.title}
        </span>
      ))}
    </section>
  ),
}))

vi.mock("@/components/dashboard/ScheduleCard", () => ({
  ScheduleCard: () => <span data-testid="schedule-card" />,
}))

vi.mock("@/components/dashboard/NewsCard", () => ({
  NewsCard: () => <span data-testid="news-card" />,
}))

vi.mock("@/components/dashboard/EventsCard", () => ({
  EventsCard: () => <span data-testid="events-card" />,
}))

vi.mock("@/components/dashboard/DashboardSkeleton", () => ({
  DashboardSkeleton: () => <span data-testid="dashboard-skeleton" />,
}))

vi.mock("@/components/ui/SkeletonMorph", () => ({
  SkeletonMorph: ({
    loaded,
    skeleton,
    children,
  }: {
    loaded: boolean
    skeleton: ReactNode
    children: ReactNode
  }) => (loaded ? <>{children}</> : <div data-testid="widget-skeleton">{skeleton}</div>),
}))

vi.mock("@/components/ui/Card", () => ({
  Card: ({ children }: { children?: ReactNode }) => <section>{children}</section>,
}))

vi.mock("@/components/ui/Skeleton", () => ({
  Skeleton: ({ className }: { className?: string }) => (
    <span data-testid="skeleton" className={className} />
  ),
}))

vi.mock("@/components/error/WidgetErrorBoundary", () => ({
  WidgetErrorBoundary: ({ children, widgetName }: { children: ReactNode; widgetName: string }) => (
    <section data-widget={widgetName}>{children}</section>
  ),
}))

const realStory: Story = { id: "story-1", title: "Real story", cta_url: "/events" }

let Dashboard: ComponentType

beforeAll(async () => {
  vi.stubEnv("VITE_E2E_MODE", "0")
  vi.stubEnv("VITE_LHCI", "false")
  vi.resetModules()
  ;({ default: Dashboard } = await import("../Dashboard"))
})

afterAll(() => {
  vi.unstubAllEnvs()
})

beforeEach(() => {
  state.authLoading = false
  state.user = { role: "student", group_id: "group-1" }
  state.language = "en"
  state.narrow = false
  state.storiesInHero = true
  state.reduced = false
  state.storiesData = undefined
  state.storiesLoading = false
  state.scheduleQuery = { isLoading: false }
  state.newsQuery = { isPending: false, isLoading: false }
  state.eventsQuery = { isPending: false, isLoading: false }
  state.prefetch.mockClear()
  window.sessionStorage.clear()
  vi.useRealTimers()
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe("Dashboard closure behavior", () => {
  it("keeps loaded cards content-sized without tilt or scroll-driven transforms", () => {
    window.sessionStorage.setItem("dash-cascade-done", "1")
    const addEventListener = vi.spyOn(window, "addEventListener")

    render(<Dashboard />)

    expect(
      addEventListener.mock.calls.filter(([eventName]) => String(eventName) === "scroll")
    ).toHaveLength(0)

    for (const card of document.querySelectorAll(
      ".vt-dash-schedule, .vt-dash-news, .vt-dash-events"
    )) {
      expect(card).not.toHaveClass("min-h-[400px]")
      expect((card as HTMLElement).style.transform).toBe("")
    }
  })

  it("shows the auth loading shell before rendering dashboard content", () => {
    state.authLoading = true

    render(<Dashboard />)

    expect(screen.getByTestId("dashboard-skeleton")).toBeInTheDocument()
    expect(screen.queryByTestId("dashboard-hero")).not.toBeInTheDocument()
  })

  it("renders an honest stories loading state, stable widgets, and a restrained cascade reveal", () => {
    vi.useFakeTimers()
    state.scheduleQuery = { isLoading: true }
    state.newsQuery = { isPending: true, isLoading: true }
    state.eventsQuery = { isPending: true, isLoading: true }
    state.storiesLoading = true

    const rect = {
      top: -500,
      left: 0,
      right: 1000,
      bottom: 500,
      width: 1000,
      height: 1000,
      x: 0,
      y: -500,
      toJSON: () => ({}),
    } as DOMRect
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(rect)
    const callbacks: FrameRequestCallback[] = []
    const requestAnimationFrame = vi
      .spyOn(window, "requestAnimationFrame")
      .mockImplementation((callback) => {
        callbacks.push(callback)
        return callbacks.length
      })
    const cancelAnimationFrame = vi
      .spyOn(window, "cancelAnimationFrame")
      .mockImplementation(() => undefined)

    const { unmount } = render(<Dashboard />)

    expect(screen.getByTestId("dashboard-hero")).toBeInTheDocument()
    expect(screen.getByTestId("hero-stories")).toBeInTheDocument()
    expect(screen.getByTestId("dashboard-stories")).toHaveAttribute("data-loading", "true")
    expect(screen.getByTestId("dashboard-stories")).toHaveAttribute("data-count", "0")
    expect(screen.getByTestId("dashboard-stories")).toHaveAttribute("data-max-visible", "9")
    expect(screen.queryAllByTestId("story")).toHaveLength(0)
    expect(screen.getAllByTestId("motion-card")).toHaveLength(3)
    expect(screen.getAllByTestId("motion-card").at(0)).toHaveAttribute("data-cascade", "active")
    expect(screen.getAllByTestId("skeleton").length).toBeGreaterThan(0)
    expect(window.sessionStorage.getItem("dash-cascade-done")).toBe("1")

    fireEvent.mouseEnter(screen.getByRole("button", { name: "prefetch stories" }))
    expect(screen.queryByRole("button", { name: "open story" })).not.toBeInTheDocument()
    expect(state.prefetch).not.toHaveBeenCalled()

    window.dispatchEvent(new Event("scroll"))
    window.dispatchEvent(new Event("scroll"))
    expect(requestAnimationFrame).not.toHaveBeenCalled()
    expect(callbacks).toHaveLength(0)
    // Flat page: no aurora mesh, gradient or weather backdrop layer at all.
    expect(document.querySelector(".aurora-mesh")).toBeNull()
    expect(document.querySelector(".weather-ambient")).toBeNull()
    expect(
      document.querySelector(".absolute.inset-0.pointer-events-none[aria-hidden='true']")
    ).toBeNull()
    expect(document.querySelector("[style*='gradient']")).toBeNull()
    const grid = document.querySelector(".vt-dash-schedule")!.parentElement!.parentElement!
    expect(grid.style.getPropertyValue("--dashboard-grid-scale")).toBe("")
    expect(grid.style.getPropertyValue("--dashboard-grid-opacity")).toBe("")

    act(() => {
      vi.advanceTimersByTime(1000)
    })
    expect(screen.getAllByTestId("motion-card").at(0)).toHaveAttribute("data-cascade", "idle")

    window.dispatchEvent(new Event("scroll"))
    unmount()
    expect(cancelAnimationFrame).not.toHaveBeenCalled()
  })

  it("renders real stories below the hero without a weather backdrop", () => {
    state.storiesInHero = false
    state.storiesData = [realStory]
    state.storiesLoading = true
    state.user = null
    window.sessionStorage.setItem("dash-cascade-done", "1")

    render(<Dashboard />)

    expect(screen.getByTestId("dashboard-hero")).toBeInTheDocument()
    expect(screen.queryByTestId("hero-stories")).not.toBeInTheDocument()
    expect(screen.getByTestId("dashboard-stories")).toHaveAttribute("data-loading", "false")
    expect(screen.getByTestId("dashboard-stories")).toHaveAttribute("data-count", "1")
    expect(screen.getByText("Real story")).toBeInTheDocument()
    expect(document.querySelector(".weather-ambient")).toBeNull()
    expect(screen.getAllByTestId("motion-card").at(0)).toHaveAttribute("data-cascade", "idle")
    expect(screen.getByTestId("schedule-card")).toBeInTheDocument()
    expect(screen.getByTestId("news-card")).toBeInTheDocument()
    expect(screen.getByTestId("events-card")).toBeInTheDocument()
  })

  it("reserves the below-hero stories slot only while loading or showing stories", () => {
    state.storiesInHero = false
    const slotClasses = () => screen.getByTestId("dashboard-stories").parentElement?.className

    state.storiesData = []
    state.storiesLoading = true
    const { unmount } = render(<Dashboard />)
    expect(slotClasses()).toContain("min-h-[120px]")
    unmount()

    state.storiesLoading = false
    const empty = render(<Dashboard />)
    expect(slotClasses()).not.toContain("min-h-[120px]")
    empty.unmount()

    state.storiesData = [realStory]
    render(<Dashboard />)
    expect(slotClasses()).toContain("min-h-[120px]")
  })

  it("keeps the margin under the below-hero stories slot whether or not it reserves height", () => {
    state.storiesInHero = false
    const slotClasses = () => [...screen.getByTestId("dashboard-stories").parentElement!.classList]

    state.storiesData = []
    state.storiesLoading = true
    const loading = render(<Dashboard />)
    expect(slotClasses()).toEqual(["mb-2", "min-h-[120px]"])
    loading.unmount()

    state.storiesLoading = false
    const empty = render(<Dashboard />)
    expect(slotClasses()).toEqual(["mb-2"])
    empty.unmount()

    state.storiesData = [realStory]
    render(<Dashboard />)
    expect(slotClasses()).toEqual(["mb-2", "min-h-[120px]"])
  })

  it.each([
    [
      "schedule",
      ".vt-dash-schedule",
      () => {
        state.scheduleQuery = { isLoading: true }
      },
    ],
    [
      "news",
      ".vt-dash-news",
      () => {
        state.newsQuery = { isPending: true, isLoading: true }
      },
    ],
    [
      "events",
      ".vt-dash-events",
      () => {
        state.eventsQuery = { isPending: true, isLoading: true }
      },
    ],
  ])(
    "reserves the %s card height only while that widget loads",
    (_name, selector, startLoading) => {
      window.sessionStorage.setItem("dash-cascade-done", "1")
      const cardSelectors = [".vt-dash-schedule", ".vt-dash-news", ".vt-dash-events"]
      const classesOf = (cardSelector: string) => [
        ...document.querySelector(cardSelector)!.classList,
      ]

      const loaded = render(<Dashboard />)
      for (const cardSelector of cardSelectors) {
        expect(classesOf(cardSelector)).toEqual([cardSelector.slice(1)])
      }
      loaded.unmount()

      startLoading()
      render(<Dashboard />)
      for (const cardSelector of cardSelectors) {
        expect(classesOf(cardSelector)).toEqual(
          cardSelector === selector
            ? [cardSelector.slice(1), "min-h-[400px]"]
            : [cardSelector.slice(1)]
        )
      }
    }
  )

  it("disables motion for narrow reduced-motion users and tolerates missing sessionStorage", () => {
    state.narrow = true
    state.reduced = true
    state.storiesInHero = false
    vi.stubGlobal("sessionStorage", undefined)

    const requestAnimationFrame = vi.spyOn(window, "requestAnimationFrame")
    render(<Dashboard />)

    expect(screen.getByTestId("dashboard-stories")).toBeInTheDocument()
    expect(screen.queryByTestId("skeleton")).not.toBeInTheDocument()
    expect(requestAnimationFrame).not.toHaveBeenCalled()

    const grid = document.querySelector(".vt-dash-schedule")!.parentElement!.parentElement!
    expect(grid.style.transform).toBe("")
    expect(grid.style.opacity).toBe("")
  })

  it("renders the lightweight compile-time E2E stubs", async () => {
    vi.stubEnv("VITE_E2E_MODE", "1")
    vi.resetModules()
    state.storiesInHero = false

    const { default: E2EDashboard } = await import("../Dashboard")
    const { unmount } = render(<E2EDashboard />)

    expect(document.querySelector('[data-e2e-stub="dashboard-hero"]')).toBeInTheDocument()
    expect(document.querySelector('[data-e2e-stub="dashboard-stories"]')).toBeInTheDocument()
    expect(screen.queryByTestId("dashboard-hero")).not.toBeInTheDocument()
    expect(document.querySelector(".weather-ambient")).toBeNull()
    unmount()
  })

  it("keeps the first viewport paint-ready during Lighthouse SSR audits", async () => {
    vi.stubEnv("VITE_LHCI", "true")
    vi.resetModules()

    const { default: LhciDashboard } = await import("../Dashboard")
    const { unmount } = render(<LhciDashboard />)

    expect(screen.getAllByTestId("motion-card").at(0)).toHaveAttribute("data-cascade", "idle")
    expect(window.sessionStorage.getItem("dash-cascade-done")).toBeNull()
    unmount()
  })

  it("keeps the dashboard mounted when session storage cannot save the cascade marker", async () => {
    vi.stubEnv("VITE_E2E_MODE", "0")
    vi.stubEnv("VITE_LHCI", "false")
    state.narrow = false
    state.reduced = false
    state.storiesInHero = true
    vi.resetModules()

    const quotaStorage = globalThis.sessionStorage
    quotaStorage.clear()
    expect(quotaStorage.getItem("dash-cascade-done")).toBeNull()
    vi.spyOn(window, "matchMedia").mockImplementation((media) => ({
      matches: false,
      media,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }))
    const originalSetItem = Storage.prototype.setItem
    const quotaStorageWrite = vi.fn()
    const setItem = vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (
      this: Storage,
      key: string,
      value: string
    ) {
      if (this === quotaStorage && key === "dash-cascade-done") {
        quotaStorageWrite()
        throw new DOMException("Storage quota exceeded", "QuotaExceededError")
      }
      return originalSetItem.call(this, key, value)
    })
    const { default: QuotaDashboard } = await import("../Dashboard")

    expect(() => render(<QuotaDashboard />)).not.toThrow()
    expect(setItem).toHaveBeenCalledWith("dash-cascade-done", "1")
    expect(quotaStorageWrite).toHaveBeenCalledOnce()
    expect(screen.getAllByTestId("motion-card").at(0)).toHaveAttribute("data-cascade", "active")
    expect(quotaStorage.getItem("dash-cascade-done")).toBeNull()
    expect(screen.getByTestId("schedule-card")).toBeInTheDocument()
    expect(screen.getByTestId("news-card")).toBeInTheDocument()
    expect(screen.getByTestId("events-card")).toBeInTheDocument()
  })
})
