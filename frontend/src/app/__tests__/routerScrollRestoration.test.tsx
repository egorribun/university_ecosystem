import { act, render, screen } from "@testing-library/react"
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
  type ParsedLocation,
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

/** Model the browser: move the window offset and report it as a scroll. */
const scrollWindowTo = (top: number) => {
  setWindowOffset(top)
  document.dispatchEvent(new Event("scroll"))
}

const createListDetailRouter = ({
  guarded = true,
  getScrollRestorationKey,
}: {
  guarded?: boolean
  getScrollRestorationKey?: (location: ParsedLocation) => string
} = {}) => {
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
  const router = createRouter({
    routeTree: root.addChildren([list, detail]),
    history: createMemoryHistory({ initialEntries: ["/news"] }),
    scrollRestoration: true,
    defaultPendingMs: 0,
    ...(getScrollRestorationKey ? { getScrollRestorationKey } : {}),
  })
  if (guarded) preserveScrollAcrossPendingNavigations(router)
  return { router, detailData }
}

const lastWindowScroll = (scrollTo: ReturnType<typeof vi.fn>) => scrollTo.mock.calls.at(-1)?.[0]

describe("preserveScrollAcrossPendingNavigations", () => {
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

  /**
   * Open the article from a scrolled list, let the pending screen clamp the
   * offset, then go Back before the article has loaded.
   */
  const returnFromPendingArticle = async (router: ReturnType<typeof createListDetailRouter>) => {
    await router.router.load()
    render(<RouterProvider router={router.router} />)
    expect(await screen.findByText("News list")).toBeInTheDocument()

    scrollWindowTo(900)
    await act(async () => {
      void router.router.navigate({ to: "/news/$id", params: { id: "missing" } })
    })
    expect(await screen.findByRole("status")).toHaveTextContent("Loading the page")
    // The pending screen is shorter than the list, so the browser clamps.
    scrollWindowTo(120)

    await act(async () => {
      router.router.history.back()
    })
    expect(await screen.findByText("News list")).toBeInTheDocument()
  }

  it("shows the router alone restoring the pending screen's clamped offset", async () => {
    // Control: the upstream behaviour this guard corrects.
    await returnFromPendingArticle(createListDetailRouter({ guarded: false }))

    expect(lastWindowScroll(scrollTo)).toEqual(expect.objectContaining({ top: 120 }))
  })

  it("restores the list offset when Back leaves a still-loading article", async () => {
    await returnFromPendingArticle(createListDetailRouter())

    expect(lastWindowScroll(scrollTo)).toEqual({ left: 0, top: 900, behavior: undefined })
  })

  it("uses the router's own scroll restoration key", async () => {
    const getScrollRestorationKey = vi.fn((location: ParsedLocation) => location.pathname)

    await returnFromPendingArticle(createListDetailRouter({ getScrollRestorationKey }))

    expect(getScrollRestorationKey).toHaveBeenCalled()
    expect(lastWindowScroll(scrollTo)).toEqual({ left: 0, top: 900, behavior: undefined })
  })

  it("leaves restoration to the router once the article has rendered", async () => {
    const { router, detailData } = createListDetailRouter()
    await router.load()
    render(<RouterProvider router={router} />)
    expect(await screen.findByText("News list")).toBeInTheDocument()

    scrollWindowTo(900)
    await act(async () => {
      void router.navigate({ to: "/news/$id", params: { id: "missing" } })
    })
    await act(async () => {
      detailData.resolve()
      await detailData.promise
    })
    expect(await screen.findByText("News article")).toBeInTheDocument()
    scrollWindowTo(40)
    scrollTo.mockClear()

    await act(async () => {
      router.history.back()
    })
    expect(await screen.findByText("News list")).toBeInTheDocument()

    expect(scrollTo).toHaveBeenCalledTimes(1)
    expect(lastWindowScroll(scrollTo)).toEqual(expect.objectContaining({ top: 900 }))
  })

  it("does not subscribe on the server", () => {
    const root = createRootRoute()
    const router = createRouter({
      routeTree: root,
      history: createMemoryHistory({ initialEntries: ["/"] }),
      isServer: true,
    })
    const subscribe = vi.spyOn(router, "subscribe")

    preserveScrollAcrossPendingNavigations(router)

    expect(subscribe).not.toHaveBeenCalled()
  })
})
