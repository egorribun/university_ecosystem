import type { ReactNode } from "react"
import { act, render } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

type CascadeCall = { id: number; call: "set" | "start" | "stop"; arg?: unknown }

const state = vi.hoisted(() => ({ reduced: false }))

// Stand-in for the framer-motion animation controls: it records what the page
// asks of each card and lets a test decide when an entrance has finished.
const controlsLog = vi.hoisted(() => {
  const calls: CascadeCall[] = []
  const finishers = new Map<number, () => void>()
  let nextId = 0
  return {
    calls,
    reset() {
      calls.length = 0
      finishers.clear()
      nextId = 0
    },
    create() {
      const id = nextId++
      return {
        id,
        set: (arg: unknown) => {
          calls.push({ id, call: "set", arg })
        },
        start: (arg: unknown) => {
          calls.push({ id, call: "start", arg })
          return new Promise<void>((resolve) => {
            finishers.set(id, resolve)
          })
        },
        stop: () => {
          calls.push({ id, call: "stop" })
        },
      }
    },
    finishAll() {
      for (const finish of finishers.values()) finish()
      finishers.clear()
    },
  }
})

vi.mock("framer-motion", async () => {
  const { useState } = await import("react")
  const MotionDiv = ({
    animate,
    children,
    className,
  }: {
    animate?: { id: number }
    children?: ReactNode
    className?: string
  }) => (
    <div className={className} data-cascade-controls={animate?.id}>
      {children}
    </div>
  )
  return {
    m: { div: MotionDiv },
    useAnimationControls: () => useState(() => controlsLog.create())[0],
  }
})
vi.mock("@/components/layout/PageLayout", () => ({
  PageLayout: ({ children }: { children?: ReactNode }) => <main>{children}</main>,
}))
vi.mock("@/contexts/AuthContext", () => ({
  useAuth: () => ({ user: { role: "student", group_id: "group-1" }, loading: false }),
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
  default: (query: string) => query.includes("prefers-reduced-motion") && state.reduced,
}))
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
vi.mock("@/components/dashboard/DashboardSkeleton", () => ({ DashboardSkeleton: () => null }))
vi.mock("@/components/error/WidgetErrorBoundary", () => ({
  WidgetErrorBoundary: ({ children }: { children: ReactNode }) => <>{children}</>,
}))

import Dashboard from "../Dashboard"

const MARKER = "dash-cascade-done"
const HIDDEN = { opacity: 0, transform: "translateY(var(--space-2))" }
const VISIBLE = { opacity: 1, transform: "translateY(0)" }
const CARDS = [
  { name: "schedule", selector: ".vt-dash-schedule", delay: 0.1 },
  { name: "news", selector: ".vt-dash-news", delay: 0.2 },
  { name: "events", selector: ".vt-dash-events", delay: 0.3 },
] as const

/** The controls id the page attached to a card's motion wrapper. */
function controlsOf(selector: string): number {
  const wrapper = document.querySelector(selector)?.parentElement
  return Number(wrapper?.getAttribute("data-cascade-controls"))
}

function callsOf(selector: string): CascadeCall[] {
  const id = controlsOf(selector)
  return controlsLog.calls.filter((entry) => entry.id === id)
}

beforeEach(() => {
  controlsLog.reset()
  state.reduced = false
  window.sessionStorage.clear()
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  window.sessionStorage.clear()
})

describe("Dashboard first-visit cascade", () => {
  it.each(CARDS)(
    "hides the $name card and fades it in after its staggered delay",
    ({ selector, delay }) => {
      render(<Dashboard />)

      expect(callsOf(selector)).toEqual([
        { id: controlsOf(selector), call: "set", arg: HIDDEN },
        {
          id: controlsOf(selector),
          call: "start",
          arg: {
            ...VISIBLE,
            transition: { duration: 0.5, delay, ease: [0.16, 1, 0.3, 1] },
          },
        },
      ])
    }
  )

  it("drives three separate cards and remembers the entrance for the rest of the session", () => {
    render(<Dashboard />)

    expect(new Set(CARDS.map(({ selector }) => controlsOf(selector))).size).toBe(3)
    expect(window.sessionStorage.getItem(MARKER)).toBe("1")
  })

  it("does not replay the entrance once it has run in this session", () => {
    window.sessionStorage.setItem(MARKER, "1")

    render(<Dashboard />)

    expect(controlsLog.calls).toEqual([])
    expect(window.sessionStorage.getItem(MARKER)).toBe("1")
  })

  it("keeps the cards still when the document has no session storage", () => {
    vi.stubGlobal("sessionStorage", undefined)

    render(<Dashboard />)

    expect(controlsLog.calls).toEqual([])
  })

  it("still plays the entrance when the session marker cannot be saved", () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("Storage quota exceeded", "QuotaExceededError")
    })

    render(<Dashboard />)

    expect(controlsLog.calls.filter(({ call }) => call === "start")).toHaveLength(3)
    expect(window.sessionStorage.getItem(MARKER)).toBeNull()
  })

  it("leaves the entrance off in the Lighthouse audit build", async () => {
    vi.stubEnv("VITE_LHCI", "true")
    vi.resetModules()
    const { default: LhciDashboard } = await import("../Dashboard")

    render(<LhciDashboard />)

    expect(controlsLog.calls).toEqual([])
    expect(window.sessionStorage.getItem(MARKER)).toBeNull()
  })
})

describe("Dashboard reduced-motion cascade", () => {
  it.each(CARDS)(
    "shows the $name card at once when reduced motion is requested",
    ({ selector }) => {
      state.reduced = true

      render(<Dashboard />)

      expect(callsOf(selector)).toEqual([{ id: controlsOf(selector), call: "set", arg: VISIBLE }])
      expect(window.sessionStorage.getItem(MARKER)).toBeNull()
    }
  )

  it("honours a browser-level reduced-motion query that the hook has not reported", () => {
    const queries: string[] = []
    vi.spyOn(window, "matchMedia").mockImplementation((query) => {
      queries.push(query)
      return {
        matches: query === "(prefers-reduced-motion: reduce)",
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(() => false),
      }
    })

    render(<Dashboard />)

    expect(controlsLog.calls.filter(({ call }) => call === "start")).toHaveLength(0)
    expect(controlsLog.calls.filter(({ call }) => call === "set")).toHaveLength(3)
    expect(window.sessionStorage.getItem(MARKER)).toBeNull()
    expect(queries).toContain("(prefers-reduced-motion: reduce)")
  })

  it("plays the entrance when the browser does not expose matchMedia", () => {
    vi.stubGlobal("matchMedia", undefined)

    render(<Dashboard />)

    expect(controlsLog.calls.filter(({ call }) => call === "start")).toHaveLength(3)
  })
})

describe("Dashboard cascade teardown", () => {
  it("keeps the marker and leaves the cards alone when a finished entrance unmounts", async () => {
    const view = render(<Dashboard />)
    await act(async () => {
      controlsLog.finishAll()
      await Promise.resolve()
    })
    controlsLog.calls.length = 0

    view.unmount()

    expect(controlsLog.calls.map(({ call }) => call)).toEqual(["stop", "stop", "stop"])
    expect(window.sessionStorage.getItem(MARKER)).toBe("1")
  })

  it("clears the marker when an unfinished entrance unmounts so the next visit replays it", () => {
    const view = render(<Dashboard />)
    controlsLog.calls.length = 0

    view.unmount()

    expect(controlsLog.calls.map(({ call }) => call)).toEqual(["stop", "stop", "stop"])
    expect(window.sessionStorage.getItem(MARKER)).toBeNull()
  })

  it("does not clear a session marker that is no longer this entrance's own", () => {
    const view = render(<Dashboard />)
    window.sessionStorage.setItem(MARKER, "replayed-elsewhere")

    view.unmount()

    expect(window.sessionStorage.getItem(MARKER)).toBe("replayed-elsewhere")
  })

  it("stops the entrance and shows every card when reduced motion is turned on mid-entrance", () => {
    const view = render(<Dashboard />)
    controlsLog.calls.length = 0

    state.reduced = true
    view.rerender(<Dashboard />)

    for (const { selector } of CARDS) {
      expect(callsOf(selector)).toEqual([
        { id: controlsOf(selector), call: "stop" },
        { id: controlsOf(selector), call: "set", arg: VISIBLE },
        { id: controlsOf(selector), call: "set", arg: VISIBLE },
      ])
    }
    expect(window.sessionStorage.getItem(MARKER)).toBeNull()
  })

  it("does not replay a finished entrance when the motion preference changes", async () => {
    const view = render(<Dashboard />)
    await act(async () => {
      controlsLog.finishAll()
      await Promise.resolve()
    })
    controlsLog.calls.length = 0

    state.reduced = true
    view.rerender(<Dashboard />)

    expect(controlsLog.calls.filter(({ call }) => call === "start")).toHaveLength(0)
    expect(window.sessionStorage.getItem(MARKER)).toBe("1")
  })
})
