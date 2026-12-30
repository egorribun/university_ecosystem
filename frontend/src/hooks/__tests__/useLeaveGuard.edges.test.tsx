import type { ReactElement } from "react"
import { act, cleanup, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import {
  createBrowserHistory,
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
})
