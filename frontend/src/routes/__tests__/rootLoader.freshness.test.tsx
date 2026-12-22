import { QueryClient } from "@tanstack/react-query"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createMemoryHistory, createRoute, createRouter } from "@tanstack/react-router"

const campus = vi.hoisted(() => ({ fetchCampusTimezone: vi.fn() }))

vi.mock("@/api/hooks/campusConfig", () => campus)

import { Route as RootRoute } from "../__root"

const HOUR = 60 * 60 * 1000

async function createRootRouter() {
  const page = createRoute({ getParentRoute: () => RootRoute, path: "/page" })
  const router = createRouter({
    routeTree: RootRoute.addChildren([page]),
    history: createMemoryHistory({ initialEntries: ["/page"] }),
    context: {
      auth: { isAuth: false, user: null, loading: false },
      queryClient: new QueryClient(),
    },
  })
  await router.load()
  return router
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] })
  campus.fetchCampusTimezone.mockReset()
  campus.fetchCampusTimezone.mockResolvedValue("Europe/Moscow")
})

afterEach(() => {
  vi.useRealTimers()
})

describe("root loader freshness", () => {
  it("reuses the campus timezone when the page is reloaded within the hour", async () => {
    const router = await createRootRouter()
    expect(campus.fetchCampusTimezone).toHaveBeenCalledTimes(1)

    vi.setSystemTime(Date.now() + HOUR - 60_000)
    await router.load()
    // Give a background refresh, if one were going to start, the chance to do so.
    await new Promise((resolve) => setTimeout(resolve, 20))

    expect(campus.fetchCampusTimezone).toHaveBeenCalledTimes(1)
  })

  it("asks for the campus timezone again when the page is reloaded after the hour", async () => {
    const router = await createRootRouter()
    expect(campus.fetchCampusTimezone).toHaveBeenCalledTimes(1)

    vi.setSystemTime(Date.now() + HOUR + 60_000)
    await router.load()

    // A stale root loader is refreshed in the background while the page is already shown.
    await vi.waitFor(() => expect(campus.fetchCampusTimezone).toHaveBeenCalledTimes(2))
  })
})
