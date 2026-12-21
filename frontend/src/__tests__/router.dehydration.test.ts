/**
 * The router transfers dashboard data from the server render to the browser. Both
 * ends are guarded: the server only dehydrates successful dashboard queries, and
 * the browser re-validates every incoming query before it enters the cache.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  QueryClient,
  dehydrate as dehydrateQueryClient,
  type DehydratedState,
} from "@tanstack/react-query"

type ReactQueryModule = typeof import("@tanstack/react-query")

vi.mock("@tanstack/react-query", async (importOriginal) => {
  const actual = await importOriginal<ReactQueryModule>()
  return { ...actual, dehydrate: vi.fn(actual.dehydrate) }
})

import { queryClient as browserQueryClient, setQueryCacheIdentity } from "@/app/queryClient"
import { dashboardEventsQueryKey } from "@/hooks/useDashboardEvents"
import { dashboardStoriesQueryKey } from "@/hooks/useDashboardStories"
import { getRouter } from "../router"

const eventsSnapshot = {
  items: [
    {
      id: "event-1",
      title: "Public event",
      starts_at: "2026-10-08T10:00:00.000Z",
      location: null,
    },
  ],
}

const stories = [
  {
    id: "story-1",
    created_at: "2026-10-01T00:00:00.000Z",
    expires_at: "2026-10-31T00:00:00.000Z",
    is_active: true,
    published_at: "2026-10-01T00:00:00.000Z",
    short_text: "Public preview",
    title: "Public story",
    cover_url: null,
    cover_url_optimized: null,
    cta_url: null,
  },
]

type DehydratedQuery = DehydratedState["queries"][number]

function dehydratedQueryFor(queryKey: readonly unknown[], data: unknown): DehydratedQuery {
  const source = new QueryClient()
  source.setQueryData(queryKey, data)
  const [query] = dehydrateQueryClient(source).queries
  if (!query) throw new Error("expected a dehydrated query")
  return query
}

function hydrateInBrowser(queries: unknown[]) {
  vi.stubEnv("SSR", false)
  const hydrate = getRouter().options.hydrate as unknown as (state: unknown) => void
  hydrate({ mutations: [], queries })
}

function hydratedDashboardData() {
  return {
    events: browserQueryClient.getQueryData(dashboardEventsQueryKey),
    stories: browserQueryClient.getQueryData(dashboardStoriesQueryKey),
  }
}

describe("router dehydration", () => {
  beforeEach(() => {
    setQueryCacheIdentity(null)
    browserQueryClient.clear()
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    setQueryCacheIdentity(null)
    browserQueryClient.clear()
  })

  describe("on the server", () => {
    function serverDehydrationRules() {
      vi.stubEnv("SSR", true)
      const router = getRouter()
      const client = router.options.context.queryClient
      return {
        client,
        async dehydrate() {
          await router.options.dehydrate?.()
          const call = vi
            .mocked(dehydrateQueryClient)
            .mock.calls.find(([source]) => source === client)
          const options = call?.[1]
          if (!options?.shouldDehydrateQuery || !options.shouldDehydrateMutation) {
            throw new Error("the router did not restrict what is dehydrated")
          }
          return {
            shouldDehydrateQuery: options.shouldDehydrateQuery,
            shouldDehydrateMutation: options.shouldDehydrateMutation,
          }
        },
      }
    }

    function queryAt(client: QueryClient, queryKey: readonly unknown[]) {
      const query = client.getQueryCache().find({ queryKey, exact: true })
      if (!query) throw new Error(`no query for ${JSON.stringify(queryKey)}`)
      return query
    }

    it("dehydrates the successful events and stories queries", async () => {
      const server = serverDehydrationRules()
      server.client.setQueryData(dashboardEventsQueryKey, eventsSnapshot)
      server.client.setQueryData(dashboardStoriesQueryKey, stories)
      const { shouldDehydrateQuery } = await server.dehydrate()

      expect(shouldDehydrateQuery(queryAt(server.client, dashboardEventsQueryKey))).toBe(true)
      expect(shouldDehydrateQuery(queryAt(server.client, dashboardStoriesQueryKey))).toBe(true)
    })

    it("keeps queries of other features out of the transfer", async () => {
      const server = serverDehydrationRules()
      server.client.setQueryData(["auth", "profile"], { id: "profile" })
      server.client.setQueryData(["dashboard", "other"], { items: [] })
      server.client.setQueryData(["dashboard"], { items: [] })
      server.client.setQueryData([...dashboardEventsQueryKey, "foreign"], { items: [] })
      server.client.setQueryData(["other", "stories"], [])
      const { shouldDehydrateQuery } = await server.dehydrate()

      for (const queryKey of [
        ["auth", "profile"],
        ["dashboard", "other"],
        ["dashboard"],
        [...dashboardEventsQueryKey, "foreign"],
        ["other", "stories"],
      ]) {
        expect(
          shouldDehydrateQuery(queryAt(server.client, queryKey)),
          JSON.stringify(queryKey)
        ).toBe(false)
      }
    })

    it("keeps dashboard queries without data out of the transfer", async () => {
      const server = serverDehydrationRules()
      server.client.getQueryCache().build(server.client, { queryKey: dashboardEventsQueryKey })
      const { shouldDehydrateQuery } = await server.dehydrate()

      expect(shouldDehydrateQuery(queryAt(server.client, dashboardEventsQueryKey))).toBe(false)
    })

    it("never transfers mutations", async () => {
      const server = serverDehydrationRules()
      const built = server.client.getMutationCache().build(server.client, {
        mutationKey: ["auth", "refresh"],
        mutationFn: async () => undefined,
      })
      await built.execute(undefined)
      const [mutation] = server.client.getMutationCache().getAll()
      if (!mutation) throw new Error("expected a cached mutation")
      const { shouldDehydrateMutation } = await server.dehydrate()

      expect(shouldDehydrateMutation(mutation)).toBe(false)
    })
  })

  describe("in the browser", () => {
    it("takes over the dashboard queries a server rendered", () => {
      hydrateInBrowser([
        dehydratedQueryFor(dashboardEventsQueryKey, eventsSnapshot),
        dehydratedQueryFor(dashboardStoriesQueryKey, stories),
      ])

      expect(hydratedDashboardData()).toEqual({ events: eventsSnapshot, stories })
    })

    it.each(["error", "pending"] as const)("ignores a query that is %s", (status) => {
      const query = dehydratedQueryFor(dashboardEventsQueryKey, eventsSnapshot)
      hydrateInBrowser([{ ...query, state: { ...query.state, status } }])

      expect(hydratedDashboardData().events).toBeUndefined()
    })

    it("ignores a query whose key only starts with the events key", () => {
      const query = dehydratedQueryFor(dashboardEventsQueryKey, eventsSnapshot)
      hydrateInBrowser([{ ...query, queryKey: [...dashboardEventsQueryKey, "foreign"] }])

      expect(hydratedDashboardData().events).toBeUndefined()
    })

    it("ignores a query whose key only starts with the stories key", () => {
      const query = dehydratedQueryFor(dashboardStoriesQueryKey, stories)
      hydrateInBrowser([{ ...query, queryKey: [...dashboardStoriesQueryKey, "foreign"] }])

      expect(hydratedDashboardData().stories).toBeUndefined()
    })

    it("ignores a query that shares only the first segment of the stories key", () => {
      const query = dehydratedQueryFor(dashboardStoriesQueryKey, stories)
      hydrateInBrowser([{ ...query, queryKey: ["dashboard", "other"] }])

      expect(hydratedDashboardData()).toEqual({ events: undefined, stories: undefined })
    })

    it("ignores a query that shares only the first segment of the events key", () => {
      const query = dehydratedQueryFor(dashboardEventsQueryKey, eventsSnapshot)
      hydrateInBrowser([{ ...query, queryKey: ["dashboard", "other"] }])

      expect(hydratedDashboardData()).toEqual({ events: undefined, stories: undefined })
    })

    it("ignores a query whose hash is not the hash of its key", () => {
      const query = dehydratedQueryFor(dashboardStoriesQueryKey, stories)
      hydrateInBrowser([{ ...query, queryHash: 42 }])

      expect(hydratedDashboardData().stories).toBeUndefined()
    })

    it("ignores callable stand-ins for a query or its state", () => {
      const query = dehydratedQueryFor(dashboardEventsQueryKey, eventsSnapshot)
      hydrateInBrowser([
        Object.assign(() => undefined, query),
        { ...query, state: Object.assign(() => undefined, query.state) },
      ])

      expect(hydratedDashboardData().events).toBeUndefined()
    })
  })
})
