import type { ReactNode } from "react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { fireEvent, render } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import EventDetail from "../EventDetail"

const event = {
  id: "event-1",
  title: "Open lecture",
  is_active: true,
  starts_at: "2026-08-01T10:00:00.000Z",
}

vi.mock("@tanstack/react-router", () => ({
  useParams: () => ({ id: "event-1" }),
  useNavigate: () => vi.fn(),
  useRouter: () => ({ history: { canGoBack: () => false, back: vi.fn() } }),
}))
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: "en" } }),
}))
vi.mock("@/contexts/AuthContext", () => ({ useAuth: () => ({ user: null }) }))
vi.mock("@/api/hooks/events", () => ({
  useEventDetailQuery: () => ({ data: event, isLoading: false, isPending: false, error: null }),
  useEventNavigation: () => ({ prevId: null, nextId: null, prevTitle: null, nextTitle: null }),
}))
vi.mock("@/api/client", () => ({ default: { delete: vi.fn() } }))
vi.mock("@/app/logger", () => ({ logError: vi.fn() }))
vi.mock("@/hooks/useSwipe", () => ({ useSwipe: () => ({}) }))
vi.mock("@/hooks/useRelatedEvents", () => ({ useRelatedEvents: () => [] }))
vi.mock("@/hooks/useEventRegistration", () => ({
  useEventRegistration: () => ({
    participantCount: 0,
    isRegistered: false,
    isLoading: false,
    register: vi.fn(),
    unregister: vi.fn(),
  }),
}))
vi.mock("@/utils/eventsTransition", () => ({ setEventsHeroId: vi.fn() }))
vi.mock("@/components/ui/SEO", () => ({ SEO: () => null }))
vi.mock("@/components/ui/Snackbar", () => ({ default: () => null }))
vi.mock("@/components/ui/ConfirmDialog", () => ({ ConfirmDialog: () => null }))
vi.mock("@/components/ui/Button", () => ({
  Button: ({ children }: { children: ReactNode }) => <button type="button">{children}</button>,
}))
vi.mock("@/components/events/EventDetailHeader", () => ({ EventDetailHeader: () => null }))
vi.mock("@/components/events/EventDetailHero", () => ({ EventDetailHero: () => null }))
vi.mock("@/components/events/EventDetailBody", () => ({ EventDetailBody: () => null }))
vi.mock("@/components/events/EventDetailNavigation", () => ({ EventDetailNavigation: () => null }))
vi.mock("@/components/events/RelatedEvents", () => ({ RelatedEvents: () => null }))
vi.mock("@/components/events/EventDetailSkeleton", () => ({ EventDetailSkeleton: () => null }))
vi.mock("@/components/events/EventDetailEditDialog", () => ({ EventDetailEditDialog: () => null }))

/** Frames the test runs by hand: a frame requested but not flushed stays pending. */
function stubAnimationFrames() {
  const pending = new Map<number, FrameRequestCallback>()
  let lastHandle = 0
  const request = vi.fn((callback: FrameRequestCallback) => {
    lastHandle += 1
    pending.set(lastHandle, callback)
    return lastHandle
  })
  vi.stubGlobal("requestAnimationFrame", request)
  vi.stubGlobal("cancelAnimationFrame", (handle: number) => {
    pending.delete(handle)
  })
  return {
    request,
    flush: () => {
      const callbacks = [...pending.values()]
      pending.clear()
      for (const callback of callbacks) callback(0)
    },
  }
}

/** A page 2000px tall in a 1000px window, scrolled to `scrollY`. */
function scrollTo(scrollY: number) {
  vi.stubGlobal("innerHeight", 1000)
  vi.stubGlobal("scrollY", scrollY)
  Object.defineProperty(document.documentElement, "scrollHeight", {
    configurable: true,
    get: () => 2000,
  })
}

function renderPage() {
  const queryClient = new QueryClient()
  const view = render(
    <QueryClientProvider client={queryClient}>
      <EventDetail />
    </QueryClientProvider>
  )
  const bar = view.container.querySelector<HTMLElement>(".events-reading-progress")
  if (!bar) throw new Error("the reading progress bar is not rendered")
  return { ...view, bar }
}

describe("EventDetail reading progress", () => {
  beforeEach(() => {
    vi.stubGlobal("CSS", { supports: () => false })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    Reflect.deleteProperty(document.documentElement, "scrollHeight")
  })

  it("leaves the progress bar to the browser when scroll-driven animations are supported", () => {
    const supports = vi.fn((property: string, value: string) => {
      return property === "animation-timeline" && value === "scroll()"
    })
    vi.stubGlobal("CSS", { supports })
    const frames = stubAnimationFrames()
    scrollTo(500)

    const { bar } = renderPage()
    fireEvent.scroll(window)
    frames.flush()

    expect(supports).toHaveBeenCalledWith("animation-timeline", "scroll()")
    expect(frames.request).not.toHaveBeenCalled()
    expect(bar.style.transform).toBe("")
  })

  it("follows the scroll position itself when scroll-driven animations are unsupported", () => {
    const frames = stubAnimationFrames()
    scrollTo(250)

    const { bar } = renderPage()
    fireEvent.scroll(window)
    frames.flush()
    expect(bar.style.transform).toBe("scaleX(0.25)")

    scrollTo(750)
    fireEvent.scroll(window)
    frames.flush()
    expect(bar.style.transform).toBe("scaleX(0.75)")
    expect(frames.request).toHaveBeenCalledTimes(2)
  })

  it("coalesces the scroll events of one frame into a single update", () => {
    const frames = stubAnimationFrames()
    scrollTo(500)

    renderPage()
    fireEvent.scroll(window)
    fireEvent.scroll(window)
    fireEvent.scroll(window)

    expect(frames.request).toHaveBeenCalledTimes(1)
  })

  it("listens to scrolling passively, so the page never waits for the handler", () => {
    stubAnimationFrames()
    const addListener = vi.spyOn(window, "addEventListener")

    renderPage()

    expect(addListener).toHaveBeenCalledWith("scroll", expect.any(Function), { passive: true })
  })

  it("stops following the scroll once the page is closed", () => {
    const frames = stubAnimationFrames()
    scrollTo(500)

    const { unmount } = renderPage()
    unmount()
    fireEvent.scroll(window)

    expect(frames.request).not.toHaveBeenCalled()
  })
})
