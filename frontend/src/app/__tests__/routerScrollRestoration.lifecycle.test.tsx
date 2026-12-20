import { act, render, screen } from "@testing-library/react"
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { preserveScrollAcrossPendingNavigations } from "@/app/routerScrollRestoration"

type Deferred = { promise: Promise<void>; resolve: () => void }

const deferred = (): Deferred => {
  let resolve!: () => void
  const promise = new Promise<void>((settle) => {
    resolve = settle
  })
  return { promise, resolve }
}

const setWindowOffset = (top: number) => {
  Object.defineProperty(window, "scrollX", { configurable: true, value: 0 })
  Object.defineProperty(window, "scrollY", { configurable: true, value: top })
}

const scrollWindowTo = (top: number) => {
  setWindowOffset(top)
  document.dispatchEvent(new Event("scroll"))
}

const createNavigationRouter = () => {
  const detailData = deferred()
  const root = createRootRoute({ component: () => <Outlet /> })
  const list = createRoute({
    getParentRoute: () => root,
    path: "/news",
    component: () => <p>News list</p>,
  })
  const detail = createRoute({
    getParentRoute: () => root,
    path: "/news/$id",
    loader: () => detailData.promise,
    pendingComponent: () => <p role="status">Loading the page</p>,
    component: () => <p>News article</p>,
  })
  const events = createRoute({
    getParentRoute: () => root,
    path: "/events",
    component: () => <p>Events page</p>,
  })
  const router = createRouter({
    routeTree: root.addChildren([list, detail, events]),
    history: createMemoryHistory({ initialEntries: ["/news"] }),
    scrollRestoration: true,
    defaultPendingMs: 0,
  })
  preserveScrollAcrossPendingNavigations(router)
  return { router, detailData }
}

const lastWindowScroll = (scrollTo: ReturnType<typeof vi.fn>) => scrollTo.mock.calls.at(-1)?.[0]

describe("preserveScrollAcrossPendingNavigations lifecycle", () => {
  const scrollTo = vi.fn()

  beforeEach(() => {
    scrollTo.mockReset()
    vi.stubGlobal("scrollTo", scrollTo)
    setWindowOffset(0)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    setWindowOffset(0)
  })

  it("clears a pending-return offset when a settled page navigates away cleanly", async () => {
    const { router } = createNavigationRouter()

    // Drive the first pending round-trip before mounting RouterProvider so
    // onBeforeLoad records a pending-return override without onRendered
    // consuming it yet.
    await router.load()
    scrollWindowTo(900)

    void router.navigate({ to: "/news/$id", params: { id: "slow" } })
    await vi.waitFor(() => {
      expect(router.state.matches.some((match) => match.status === "pending")).toBe(true)
    })

    scrollWindowTo(120)
    router.history.back()
    await router.load()
    expect(router.state.location.pathname).toBe("/news")
    expect(router.state.matches.some((match) => match.status === "pending")).toBe(false)

    // Leave the now-settled /news page cleanly from a new offset.
    scrollWindowTo(250)
    await router.navigate({ to: "/events" })
    expect(router.state.location.pathname).toBe("/events")

    render(<RouterProvider router={router} />)
    expect(await screen.findByText("Events page")).toBeInTheDocument()

    scrollTo.mockClear()
    await act(async () => {
      router.history.back()
    })
    expect(await screen.findByText("News list")).toBeInTheDocument()

    expect(scrollTo).not.toHaveBeenCalledWith(expect.objectContaining({ top: 900 }))
    expect(lastWindowScroll(scrollTo)).toEqual(expect.objectContaining({ top: 250 }))
  })

  it("consumes the pending-return offset once rendered so a later mount does not reapply it", async () => {
    const { router } = createNavigationRouter()

    await router.load()
    const { unmount } = render(<RouterProvider router={router} />)
    expect(await screen.findByText("News list")).toBeInTheDocument()

    scrollWindowTo(900)
    await act(async () => {
      void router.navigate({ to: "/news/$id", params: { id: "slow" } })
    })
    expect(await screen.findByRole("status")).toHaveTextContent("Loading the page")

    scrollWindowTo(120)
    await act(async () => {
      router.history.back()
    })
    expect(await screen.findByText("News list")).toBeInTheDocument()
    expect(lastWindowScroll(scrollTo)).toEqual({ left: 0, top: 900, behavior: undefined })

    // Re-mounting the router emits onRendered for the already-resolved /news
    // route without a fresh onBeforeLoad; the consumed offset must not fire again.
    scrollWindowTo(250)
    scrollTo.mockClear()
    unmount()

    render(<RouterProvider router={router} />)
    expect(await screen.findByText("News list")).toBeInTheDocument()

    expect(scrollTo).not.toHaveBeenCalledWith(expect.objectContaining({ top: 900 }))
  })
})
