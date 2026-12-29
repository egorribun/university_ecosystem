import type { ReactElement } from "react"
import { act, cleanup, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import {
  createBrowserHistory,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterContextProvider,
} from "@tanstack/react-router"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { useLeaveGuard, type UseLeaveGuardOptions } from "@/hooks/useLeaveGuard"
import { useAuthStore } from "@/stores/useAuthStore"
import type { User } from "@/types/User"

const testUser: User = {
  id: "user-1",
  email: "student@university.edu",
  is_active: true,
}

function GuardProbe({ active, onBlock }: UseLeaveGuardOptions): ReactElement {
  const { proceed, cancel } = useLeaveGuard({ active, onBlock })
  return (
    <>
      <button type="button" onClick={proceed}>
        Proceed
      </button>
      <button type="button" onClick={cancel}>
        Cancel
      </button>
    </>
  )
}

const rootRoute = createRootRoute({ component: Outlet })
const startRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/start",
  component: () => <div>Start page</div>,
})
const prevRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/prev",
  component: () => <div>Previous page</div>,
})
const formRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/form",
  component: () => <div>Form page</div>,
})
const otherRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/other",
  component: () => <div>Other page</div>,
})
const nextRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/next",
  component: () => <div>Next page</div>,
})
const routeTree = rootRoute.addChildren([startRoute, prevRoute, formRoute, otherRoute, nextRoute])

let previousUrl = ""
let previousState: unknown = null
let activeHistory: ReturnType<typeof createBrowserHistory> | undefined

function createBrowserTestRouter() {
  const history = createBrowserHistory()
  activeHistory = history
  return { history, router: createRouter({ routeTree, history }) }
}

function createMemoryTestRouter(initialPath: string) {
  const history = createMemoryHistory({ initialEntries: [initialPath] })
  return { history, router: createRouter({ routeTree, history }) }
}

function dispatchBeforeUnload(): Event {
  const event = new Event("beforeunload", { cancelable: true })
  window.dispatchEvent(event)
  return event
}

async function mountGuard(pathsBefore: readonly ("/start" | "/prev")[] = ["/prev"]) {
  const [initialPath, ...pushedBefore] = pathsBefore
  if (!initialPath) {
    throw new Error("pathsBefore must contain at least one path")
  }
  window.history.replaceState(null, "", initialPath)

  const { history, router } = createBrowserTestRouter()
  await router.load()
  for (const path of pushedBefore) {
    router.history.push(path, {})
    history.flush()
  }
  router.history.push("/form", {})
  history.flush()
  await router.load()
  expect(history.location.pathname).toBe("/form")

  const onBlock = vi.fn()
  const user = userEvent.setup()
  const rendered = render(
    <RouterContextProvider router={router}>
      <GuardProbe active onBlock={onBlock} />
    </RouterContextProvider>
  )

  return { history, router, onBlock, user, rerender: rendered.rerender }
}

describe("useLeaveGuard edge cases", () => {
  beforeEach(() => {
    previousUrl = window.location.pathname + window.location.search + window.location.hash
    previousState = window.history.state
    activeHistory = undefined
    useAuthStore.setState({ user: testUser })
  })

  afterEach(() => {
    cleanup()
    activeHistory?.destroy()
    activeHistory = undefined
    window.history.replaceState(previousState, "", previousUrl)
    useAuthStore.setState({ user: null })
    vi.restoreAllMocks()
  })

  it("blocks when only the group query parameter is added or changed", async () => {
    const { history, router, onBlock, user } = await mountGuard()

    act(() => {
      router.history.push("/form?group=g-2", {})
    })
    history.flush()

    expect(onBlock).toHaveBeenCalledTimes(1)
    expect(window.location.pathname).toBe("/form")
    expect(window.location.search).toBe("")

    await user.click(screen.getByRole("button", { name: "Proceed" }))
    history.flush()
    expect(window.location.search).toBe("?group=g-2")

    act(() => {
      router.history.push("/form?group=g-3", {})
    })
    history.flush()

    expect(onBlock).toHaveBeenCalledTimes(2)
    expect(window.location.search).toBe("?group=g-2")

    await user.click(screen.getByRole("button", { name: "Proceed" }))
    history.flush()
    expect(window.location.search).toBe("?group=g-3")
  })

  it("stays inactive and does not warn when rendered outside a router", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    const onBlock = vi.fn()
    const user = userEvent.setup()

    render(<GuardProbe active onBlock={onBlock} />)

    expect(warnSpy).not.toHaveBeenCalled()
    expect(dispatchBeforeUnload().defaultPrevented).toBe(false)

    await user.click(screen.getByRole("button", { name: "Proceed" }))
    await user.click(screen.getByRole("button", { name: "Cancel" }))

    expect(onBlock).not.toHaveBeenCalled()
    expect(warnSpy).not.toHaveBeenCalled()
  })

  it("preserves state and advances index when replaying a blocked push", async () => {
    const { history, router, onBlock, user } = await mountGuard()
    const indexBefore = history.location.state.__TSR_index

    act(() => {
      router.history.push("/next", { from: "form" })
    })
    history.flush()

    expect(onBlock).toHaveBeenCalledTimes(1)
    expect(window.location.pathname).toBe("/form")
    expect(history.location.pathname).toBe("/form")

    await user.click(screen.getByRole("button", { name: "Proceed" }))
    history.flush()

    expect(window.location.pathname).toBe("/next")
    expect(history.location.pathname).toBe("/next")
    expect(history.location.state).toMatchObject({ from: "form", __TSR_index: indexBefore + 1 })
    expect(window.history.state).toMatchObject({ from: "form", __TSR_index: indexBefore + 1 })
  })

  it("preserves href, state, and index when replaying a blocked replace", async () => {
    const { history, router, onBlock, user } = await mountGuard()
    const indexBefore = history.location.state.__TSR_index
    const lengthBefore = window.history.length

    act(() => {
      router.history.replace("/next?tab=2#top", { reason: "saved" })
    })
    history.flush()

    expect(onBlock).toHaveBeenCalledTimes(1)
    expect(window.location.pathname).toBe("/form")

    await user.click(screen.getByRole("button", { name: "Proceed" }))
    history.flush()

    expect(window.location.pathname).toBe("/next")
    expect(window.location.search).toBe("?tab=2")
    expect(window.location.hash).toBe("#top")
    expect(history.location.state).toMatchObject({ reason: "saved", __TSR_index: indexBefore })
    expect(window.history.state).toMatchObject({ reason: "saved", __TSR_index: indexBefore })
    expect(window.history.length).toBe(lengthBefore)
  })

  it("replays a multi-step history.go jump with the full index delta", async () => {
    const { history, onBlock, user } = await mountGuard(["/start", "/prev"])

    window.history.go(-2)

    await waitFor(() => {
      expect(onBlock).toHaveBeenCalledTimes(1)
      expect(window.location.pathname).toBe("/form")
    })

    await user.click(screen.getByRole("button", { name: "Proceed" }))

    await waitFor(() => {
      expect(window.location.pathname).toBe("/start")
      expect(history.location.pathname).toBe("/start")
      expect(history.location.state.__TSR_index).toBe(0)
    })
  })

  it("forgets a pending blocked navigation when active turns false", async () => {
    const { history, router, onBlock, user, rerender } = await mountGuard()

    act(() => {
      router.history.push("/next", {})
    })
    history.flush()
    expect(onBlock).toHaveBeenCalledTimes(1)
    expect(window.location.pathname).toBe("/form")

    rerender(
      <RouterContextProvider router={router}>
        <GuardProbe active={false} onBlock={onBlock} />
      </RouterContextProvider>
    )

    await user.click(screen.getByRole("button", { name: "Proceed" }))
    history.flush()

    expect(window.location.pathname).toBe("/form")
    expect(history.location.pathname).toBe("/form")
  })

  it("moves the guard to the new router when the router instance changes", async () => {
    const { history: historyA, router: routerA } = createMemoryTestRouter("/form")
    const { history: historyB, router: routerB } = createMemoryTestRouter("/form")
    const onBlock = vi.fn()
    const user = userEvent.setup()

    const { rerender } = render(
      <RouterContextProvider router={routerA}>
        <GuardProbe active onBlock={onBlock} />
      </RouterContextProvider>
    )

    act(() => {
      routerA.history.push("/next", {})
    })
    expect(onBlock).toHaveBeenCalledTimes(1)
    expect(historyA.location.pathname).toBe("/form")

    rerender(
      <RouterContextProvider router={routerB}>
        <GuardProbe active onBlock={onBlock} />
      </RouterContextProvider>
    )

    act(() => {
      routerA.history.push("/other", {})
    })
    await waitFor(() => {
      expect(historyA.location.pathname).toBe("/other")
    })
    expect(onBlock).toHaveBeenCalledTimes(1)

    act(() => {
      routerB.history.push("/next", {})
    })
    expect(onBlock).toHaveBeenCalledTimes(2)
    expect(historyB.location.pathname).toBe("/form")

    await user.click(screen.getByRole("button", { name: "Proceed" }))
    await waitFor(() => {
      expect(historyB.location.pathname).toBe("/next")
    })
  })

  it("replays a blocked navigation only once when proceed is called twice", async () => {
    const { history, router, onBlock, user } = await mountGuard()
    const indexBefore = history.location.state.__TSR_index

    act(() => {
      router.history.push("/next", {})
    })
    history.flush()
    expect(onBlock).toHaveBeenCalledTimes(1)

    await user.click(screen.getByRole("button", { name: "Proceed" }))
    history.flush()
    expect(window.location.pathname).toBe("/next")
    expect(history.location.state.__TSR_index).toBe(indexBefore + 1)

    await user.click(screen.getByRole("button", { name: "Proceed" }))
    history.flush()
    expect(window.location.pathname).toBe("/next")
    expect(history.location.state.__TSR_index).toBe(indexBefore + 1)
  })

  it("replays only the most recently blocked navigation", async () => {
    const { history, router, onBlock, user } = await mountGuard()

    act(() => {
      router.history.push("/other", {})
    })
    act(() => {
      router.history.push("/next", {})
    })
    history.flush()

    expect(onBlock).toHaveBeenCalledTimes(2)
    expect(window.location.pathname).toBe("/form")

    await user.click(screen.getByRole("button", { name: "Proceed" }))
    history.flush()

    expect(window.location.pathname).toBe("/next")
    expect(history.location.pathname).toBe("/next")
  })
})
