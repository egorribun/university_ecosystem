/** @vitest-environment node */
import { QueryClient } from "@tanstack/react-query"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { RouterContext } from "@/router"

vi.mock("@/pages/EventDetail", () => ({ default: () => null }))
vi.mock("@/pages/NewsDetail", () => ({ default: () => null }))
vi.mock("@/routeTree.gen", async () => {
  const { createRootRoute } = await import("@tanstack/react-router")
  return { routeTree: createRootRoute() }
})

import { Route as EventDetailRoute } from "../_auth/events.$id"
import { Route as NewsDetailRoute } from "../_auth/news.$id"
import { getRouter } from "@/router"
import { eventDetailQueryOptions } from "@/api/hooks/events"
import { newsDetailQueryOptions } from "@/api/hooks/news"

const DETAIL_ID = "01a22ab4-7855-7619-aa8d-a14bf2a5824d"
const auth: RouterContext["auth"] = { isAuth: true, user: { role: "student" }, loading: false }
const clients: QueryClient[] = []

function client() {
  const value = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  clients.push(value)
  return value
}

beforeEach(() => {
  expect(import.meta.env.SSR).toBe(true)
  expect(typeof window).toBe("undefined")
  vi.stubGlobal("localStorage", undefined)
  vi.stubGlobal("__ssrLangGetter__", () => "ru")
})

afterEach(() => {
  clients.forEach((value) => value.clear())
  clients.length = 0
  vi.unstubAllGlobals()
})

describe("detail routes under SSR", () => {
  it.each([
    ["event", EventDetailRoute],
    ["news", NewsDetailRoute],
  ] as const)(
    "the %s detail loader leaves the server cache empty so SSR and the first browser render match",
    async (_name, route) => {
      const queryClient = client()
      const ensure = vi.spyOn(queryClient, "ensureQueryData").mockResolvedValue(undefined)
      const loader = route.options.loader as (args: {
        context: RouterContext
        params: { id: string }
      }) => Promise<void>

      await loader({ context: { queryClient, auth }, params: { id: DETAIL_ID } })

      expect(ensure).not.toHaveBeenCalled()
      expect(queryClient.getQueryCache().getAll()).toEqual([])
    }
  )

  it("does not transfer server detail data to the browser, which is why SSR stays pending", async () => {
    const router = getRouter()
    const queryClient = router.options.context.queryClient
    clients.push(queryClient)
    queryClient.setQueryData(eventDetailQueryOptions(DETAIL_ID, "ru").queryKey, {
      id: DETAIL_ID,
      title: "Server-only event",
    })
    queryClient.setQueryData(newsDetailQueryOptions(DETAIL_ID, "ru").queryKey, {
      id: DETAIL_ID,
      title: "Server-only news",
    })

    expect(await router.options.dehydrate?.()).toEqual({ queries: [], mutations: [] })
  })
})
