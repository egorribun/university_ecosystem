import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { eventDetailQueryOptions } from "@/api/hooks/events"
import { newsDetailQueryOptions } from "@/api/hooks/news"
import { pageScheduleQueryOptions } from "@/api/hooks/schedule"
import { sessionsQueryOptions } from "@/api/hooks/sessions"
import { currentUserQueryOptions } from "@/api/hooks/users"
import { Route as EventsDetailRoute } from "../_auth/events.$id"
import { Route as NewsDetailRoute } from "../_auth/news.$id"
import { Route as EventsIndexRoute } from "../_auth/events.index"
import { Route as NewsIndexRoute } from "../_auth/news.index"
import { Route as LoginRoute } from "../_public/login"
import { Route as ScheduleRoute } from "../_auth/schedule"
import { Route as SettingsRoute } from "../_auth/settings"
import { SETTINGS_TAB } from "@/features/settings/schema"

// Mock the query options factories
vi.mock("@/api/hooks/events", () => ({
  eventDetailQueryOptions: vi.fn().mockImplementation((id: string, language: string) => ({
    queryKey: ["event", id, language],
    queryFn: () => Promise.resolve({ id, language }),
  })),
  prefetchEventsListQuery: vi.fn().mockResolvedValue(undefined),
  EVENTS_PAGE_SIZE: 10,
}))

vi.mock("@/api/hooks/news", () => ({
  newsDetailQueryOptions: vi.fn().mockImplementation((id: string, language: string) => ({
    queryKey: ["news", id, language],
    queryFn: () => Promise.resolve({ id, language }),
  })),
  prefetchNewsListQuery: vi.fn().mockResolvedValue(undefined),
  NEWS_PAGE_SIZE: 10,
}))

vi.mock("@/api/hooks/users", () => ({
  currentUserQueryOptions: vi.fn().mockReturnValue({
    queryKey: ["user", "me"],
    queryFn: () => Promise.resolve({ id: "user-123" }),
  }),
}))

vi.mock("@/api/hooks/schedule", () => ({
  scheduleGroupsQueryOptions: vi.fn().mockReturnValue({
    queryKey: ["schedule", "groups"],
    queryFn: () => Promise.resolve([]),
  }),
  pageScheduleQueryOptions: vi.fn().mockImplementation((groupId: string) => ({
    queryKey: ["schedule", "lessons", groupId],
    queryFn: () => Promise.resolve([]),
  })),
}))

vi.mock("@/api/hooks/sessions", () => ({
  sessionsQueryOptions: vi.fn().mockImplementation((userId: string) => ({
    queryKey: ["sessions", userId],
    queryFn: () => Promise.resolve([]),
  })),
}))

describe("Route Loaders & validateSearch validation", () => {
  it.each([
    ["news", NewsIndexRoute],
    ["events", EventsIndexRoute],
  ])("keeps the %s feed mounted across client-side filter changes", (_name, route) => {
    // A reload on every search change let the pending UI replace the page.
    expect(route.options.shouldReload).toBe(false)
  })

  let mockQueryClient: any

  const originalSsrLangGetter = globalThis.__ssrLangGetter__

  beforeEach(() => {
    vi.clearAllMocks()
    globalThis.__ssrLangGetter__ = undefined
    window.localStorage.clear()

    mockQueryClient = {
      ensureQueryData: vi.fn().mockImplementation((options: any) => {
        return options.queryFn()
      }),
    }
  })

  describe.each([
    ["events.$id.tsx", EventsDetailRoute, eventDetailQueryOptions],
    ["news.$id.tsx", NewsDetailRoute, newsDetailQueryOptions],
  ] as const)("%s Route on the server", (_name, route, detailQueryOptions) => {
    afterEach(() => {
      vi.unstubAllEnvs()
    })

    it("keeps SSR pending without prefetching a detail excluded from client hydration", async () => {
      // The router transfers only dashboard queries, so server-prefetched detail data
      // made the first browser render differ from the SSR HTML (React #418).
      vi.stubEnv("SSR", true)
      const loader = route.options.loader as (args: unknown) => Promise<void>

      await loader({ context: { queryClient: mockQueryClient }, params: { id: "detail-uuid" } })

      expect(detailQueryOptions).not.toHaveBeenCalled()
      expect(mockQueryClient.ensureQueryData).not.toHaveBeenCalled()
    })
  })

  describe("news.$id.tsx Route", () => {
    beforeEach(() => vi.stubEnv("SSR", false))
    afterEach(() => {
      vi.unstubAllEnvs()
      window.localStorage.clear()
    })

    it("warms the detail cache in the browser with the saved language", async () => {
      window.localStorage.setItem("ue:language", "en")
      const loader = NewsDetailRoute.options.loader as (args: unknown) => Promise<void>

      await loader({ context: { queryClient: mockQueryClient }, params: { id: "news-uuid" } })

      expect(newsDetailQueryOptions).toHaveBeenCalledWith("news-uuid", "en")
      expect(mockQueryClient.ensureQueryData).toHaveBeenCalledWith(
        // A warmup that retried would hold the pending screen on a 404/5xx.
        expect.objectContaining({ queryKey: ["news", "news-uuid", "en"], retry: false })
      )
    })
  })

  describe("events.$id.tsx Route", () => {
    beforeEach(() => vi.stubEnv("SSR", false))
    afterEach(() => {
      vi.unstubAllEnvs()
      globalThis.__ssrLangGetter__ = originalSsrLangGetter
      window.localStorage.clear()
    })

    it.each([
      ["en", "ru"],
      ["ru", "en"],
    ] as const)(
      "prefetches detail with SSR locale %s even when browser preference is %s",
      async (ssrLanguage, browserLanguage) => {
        globalThis.__ssrLangGetter__ = () => ssrLanguage
        window.localStorage.setItem("ue:language", browserLanguage)

        const loader = EventsDetailRoute.options.loader
        expect(loader).toBeTypeOf("function")

        const context = { queryClient: mockQueryClient }
        const params = { id: "test-event-uuid" }
        await (loader as any)({ context, params })

        expect(eventDetailQueryOptions).toHaveBeenCalledWith("test-event-uuid", ssrLanguage)
        expect(mockQueryClient.ensureQueryData).toHaveBeenCalledWith(
          expect.objectContaining({
            queryKey: ["event", "test-event-uuid", ssrLanguage],
            retry: false,
          })
        )
      }
    )
  })

  describe("schedule.tsx Route", () => {
    it("validates search query parameters correctly", () => {
      const validateSearch = ScheduleRoute.options.validateSearch
      expect(validateSearch).toBeTypeOf("function")

      // Empty search is valid
      const parsedEmpty = (validateSearch as any)({})
      expect(parsedEmpty).toEqual({})

      // Valid search schema fields
      const parsedValid = (validateSearch as any)({ w: "1" })
      expect(parsedValid).toEqual({ w: 1 })
    })

    it("keeps SSR pending without prefetching queries the client does not receive", async () => {
      // The router transfers only dashboard queries, so a server answer is thrown away.
      vi.stubEnv("SSR", true)
      try {
        const loader = ScheduleRoute.options.loader as (args: unknown) => Promise<void>
        await loader({ context: { queryClient: mockQueryClient } })

        expect(mockQueryClient.ensureQueryData).not.toHaveBeenCalled()
      } finally {
        vi.unstubAllEnvs()
      }
    })

    it("prefetches current user and groups in parallel; prefetches page schedule lessons if user has group_id", async () => {
      const loader = ScheduleRoute.options.loader
      expect(loader).toBeTypeOf("function")

      // Mock user query to return user with group_id
      mockQueryClient.ensureQueryData = vi.fn().mockImplementation((options: any) => {
        if (options.queryKey[0] === "user") {
          return Promise.resolve({ id: "user-123", group_id: "group-999" })
        }
        return options.queryFn()
      })

      const context = { queryClient: mockQueryClient }
      await (loader as any)({ context })

      // Should prefetch current user, groups and page schedule lessons. None
      // of the prefetches retries: a 5xx must reach the page at once instead
      // of holding the router pending screen through the retry back-off.
      expect(mockQueryClient.ensureQueryData).toHaveBeenCalledWith(
        expect.objectContaining({ queryKey: ["user", "me"], retry: false })
      )
      expect(mockQueryClient.ensureQueryData).toHaveBeenCalledWith(
        expect.objectContaining({ queryKey: ["schedule", "groups"], retry: false })
      )
      expect(mockQueryClient.ensureQueryData).toHaveBeenCalledWith(
        expect.objectContaining({ queryKey: ["schedule", "lessons", "group-999"], retry: false })
      )
    })

    it("skips prefetching page schedule lessons if current user fetch fails or has no group_id", async () => {
      const loader = ScheduleRoute.options.loader
      expect(loader).toBeTypeOf("function")

      // Mock user query returning no group_id
      mockQueryClient.ensureQueryData = vi.fn().mockImplementation((options: any) => {
        if (options.queryKey[0] === "user") {
          return Promise.resolve({ id: "user-123", group_id: null })
        }
        return options.queryFn()
      })

      const context = { queryClient: mockQueryClient }
      await (loader as any)({ context })

      expect(mockQueryClient.ensureQueryData).toHaveBeenCalledWith(
        expect.objectContaining({ queryKey: ["user", "me"] })
      )
      expect(mockQueryClient.ensureQueryData).not.toHaveBeenCalledWith(
        expect.objectContaining({ queryKey: ["schedule", "lessons", expect.any(String)] })
      )
    })

    it("keeps rendering when the conditional lessons prefetch fails", async () => {
      const loader = ScheduleRoute.options.loader
      mockQueryClient.ensureQueryData = vi.fn().mockImplementation((options: any) => {
        if (options.queryKey[0] === "user") {
          return Promise.resolve({ id: "user-123", group_id: "group-999" })
        }
        if (options.queryKey[1] === "lessons") return Promise.reject(new Error("offline"))
        return options.queryFn()
      })

      await (loader as any)({ context: { queryClient: mockQueryClient } })

      expect(mockQueryClient.ensureQueryData).toHaveBeenCalledWith(
        expect.objectContaining({ queryKey: ["schedule", "lessons", "group-999"] })
      )
    })

    it("passes the resolved loader language to pageScheduleQueryOptions", async () => {
      const loader = ScheduleRoute.options.loader as (args: unknown) => Promise<void>
      mockQueryClient.ensureQueryData = vi
        .fn()
        .mockImplementation((options: { queryKey: unknown[]; queryFn: () => Promise<unknown> }) => {
          if (options.queryKey[0] === "user") {
            return Promise.resolve({ id: "user-123", group_id: "group-999" })
          }
          return options.queryFn()
        })

      window.localStorage.setItem("ue:language", "en")
      await loader({ context: { queryClient: mockQueryClient } })
      expect(pageScheduleQueryOptions).toHaveBeenCalledWith("group-999", false, "en")

      vi.mocked(pageScheduleQueryOptions).mockClear()
      window.localStorage.clear()
      await loader({ context: { queryClient: mockQueryClient } })
      expect(pageScheduleQueryOptions).toHaveBeenCalledWith("group-999", false, "ru")
    })
  })

  describe("settings.tsx Route", () => {
    const runSettingsLoader = (args: {
      context: { queryClient: unknown }
      location: { search: { tab: string } }
    }) => {
      const loader = SettingsRoute.options.loader as (loaderArgs: unknown) => Promise<null>
      expect(loader).toBeTypeOf("function")
      return loader(args)
    }

    beforeEach(() => vi.stubEnv("SSR", false))
    afterEach(() => vi.unstubAllEnvs())

    it("keeps SSR pending without prefetching non-hydrated settings queries", async () => {
      vi.stubEnv("SSR", true)

      await runSettingsLoader({
        context: { queryClient: mockQueryClient },
        location: { search: { tab: SETTINGS_TAB.SESSIONS } },
      })

      expect(mockQueryClient.ensureQueryData).not.toHaveBeenCalled()
      expect(currentUserQueryOptions).not.toHaveBeenCalled()
      expect(sessionsQueryOptions).not.toHaveBeenCalled()
    })

    it("validates search query parameters correctly", () => {
      const validateSearch = SettingsRoute.options.validateSearch
      expect(validateSearch).toBeTypeOf("function")

      // Falls back to the default Account tab
      const parsedEmpty = (validateSearch as any)({})
      expect(parsedEmpty).toEqual({ tab: SETTINGS_TAB.ACCOUNT })

      // Legacy numeric indices keep their original tab
      const parsedLegacy = (validateSearch as any)({ tab: "2" })
      expect(parsedLegacy).toEqual({ tab: SETTINGS_TAB.SECURITY })

      const parsedValid = (validateSearch as any)({ tab: "sessions", edit: 1 })
      expect(parsedValid).toEqual({ tab: SETTINGS_TAB.SESSIONS, edit: 1 })
    })

    it("strips only the default tab from navigation search", () => {
      const middlewares = (SettingsRoute.options as any).search.middlewares
      expect(middlewares).toHaveLength(1)
      const stripDefaultTab = middlewares[0]
      const next = (search: Record<string, unknown>) => search

      expect(stripDefaultTab({ search: { tab: SETTINGS_TAB.ACCOUNT }, next })).toEqual({})
      expect(stripDefaultTab({ search: { tab: SETTINGS_TAB.SECURITY, edit: 1 }, next })).toEqual({
        tab: SETTINGS_TAB.SECURITY,
        edit: 1,
      })
    })

    it("keeps in-page settings tab changes in one route match", () => {
      const loaderDeps = SettingsRoute.options.loaderDeps
      expect(loaderDeps).toBeTypeOf("function")

      for (const tab of Object.values(SETTINGS_TAB)) {
        expect((loaderDeps as any)({ search: { tab } })).toEqual({})
      }
      expect(SettingsRoute.options.shouldReload).toBe(false)
    })

    it("prefetches current user on a General entry without sessions data", async () => {
      const loader = SettingsRoute.options.loader
      expect(loader).toBeTypeOf("function")

      const context = { queryClient: mockQueryClient }
      const location = { search: { tab: SETTINGS_TAB.GENERAL } }

      await (loader as any)({ context, location })

      expect(mockQueryClient.ensureQueryData).toHaveBeenCalledWith(
        expect.objectContaining({ queryKey: ["user", "me"], retry: false })
      )
      expect(mockQueryClient.ensureQueryData).not.toHaveBeenCalledWith(
        expect.objectContaining({ queryKey: ["sessions", expect.any(String)] })
      )
    })

    it("prefetches sessions list if tab is SESSIONS and user has an active id", async () => {
      const loader = SettingsRoute.options.loader
      expect(loader).toBeTypeOf("function")

      mockQueryClient.ensureQueryData = vi.fn().mockImplementation((options: any) => {
        if (options.queryKey[0] === "user") {
          return Promise.resolve({ id: "user-456" })
        }
        return options.queryFn()
      })

      const context = { queryClient: mockQueryClient }
      const location = { search: { tab: SETTINGS_TAB.SESSIONS } }

      await (loader as any)({ context, location })

      expect(mockQueryClient.ensureQueryData).toHaveBeenCalledWith(
        expect.objectContaining({ queryKey: ["user", "me"], retry: false })
      )
      expect(mockQueryClient.ensureQueryData).toHaveBeenCalledWith(
        expect.objectContaining({ queryKey: ["sessions", "user-456"], retry: false })
      )
    })

    it("treats current-user and sessions prefetch failures as best effort", async () => {
      const loader = SettingsRoute.options.loader
      const context = { queryClient: mockQueryClient }

      mockQueryClient.ensureQueryData.mockRejectedValueOnce(new Error("user offline"))
      await (loader as any)({
        context,
        location: { search: { tab: SETTINGS_TAB.SESSIONS } },
      })

      mockQueryClient.ensureQueryData = vi.fn().mockImplementation((options: any) => {
        if (options.queryKey[0] === "user") return Promise.resolve({ id: "user-456" })
        return Promise.reject(new Error("sessions offline"))
      })
      await (loader as any)({
        context,
        location: { search: { tab: SETTINGS_TAB.SESSIONS } },
      })

      expect(mockQueryClient.ensureQueryData).toHaveBeenCalledWith(
        expect.objectContaining({ queryKey: ["sessions", "user-456"], retry: false })
      )
    })
  })

  describe("events.index.tsx Route", () => {
    beforeEach(() => vi.stubEnv("SSR", false))
    afterEach(() => vi.unstubAllEnvs())
    it("validates search query parameters correctly", () => {
      const validateSearch = EventsIndexRoute.options.validateSearch
      expect(validateSearch).toBeTypeOf("function")

      // Empty is valid
      const parsedEmpty = (validateSearch as any)({})
      expect(parsedEmpty).toEqual({})

      // Valid parameters
      const parsedValid = (validateSearch as any)({
        tab: "archive",
        q: "hackathon",
        dr: "week",
        loc: "hall",
        sort: "upcoming",
        cat: "lecture",
      })
      expect(parsedValid).toEqual({
        tab: "archive",
        q: "hackathon",
        dr: "week",
        loc: "hall",
        sort: "upcoming",
        cat: "lecture",
      })
    })

    it("prefetches events list in loader", async () => {
      const loader = EventsIndexRoute.options.loader
      expect(loader).toBeTypeOf("function")

      const context = { queryClient: mockQueryClient }
      await (loader as any)({ context })

      const { prefetchEventsListQuery } = await import("@/api/hooks/events")
      expect(prefetchEventsListQuery).toHaveBeenCalledWith(
        mockQueryClient,
        expect.objectContaining({ limit: 10, is_active: true, order: "starts_at_desc" })
      )
    })
  })

  describe("news.index.tsx Route", () => {
    it("validates search query parameters correctly", () => {
      const validateSearch = NewsIndexRoute.options.validateSearch
      expect(validateSearch).toBeTypeOf("function")

      const parsedEmpty = (validateSearch as any)({})
      expect(parsedEmpty).toEqual({})
    })

    it("prefetches news list in loader", async () => {
      vi.stubEnv("SSR", false)
      try {
        const loader = NewsIndexRoute.options.loader
        expect(loader).toBeTypeOf("function")

        const context = { queryClient: mockQueryClient }
        await (loader as any)({ context })

        const { prefetchNewsListQuery } = await import("@/api/hooks/news")
        expect(prefetchNewsListQuery).toHaveBeenCalledWith(
          mockQueryClient,
          expect.objectContaining({ limit: 10 })
        )
      } finally {
        vi.unstubAllEnvs()
      }
    })

    it("skips SSR prefetching so non-hydrated news lists stay pending", async () => {
      vi.stubEnv("SSR", true)
      try {
        const loader = NewsIndexRoute.options.loader
        expect(loader).toBeTypeOf("function")

        const context = { queryClient: mockQueryClient }
        await (loader as any)({ context })

        const { prefetchNewsListQuery } = await import("@/api/hooks/news")
        expect(prefetchNewsListQuery).not.toHaveBeenCalled()
      } finally {
        vi.unstubAllEnvs()
      }
    })
  })

  describe("login.tsx Route", () => {
    it("validates search query parameters correctly", () => {
      const validateSearch = LoginRoute.options.validateSearch
      expect(validateSearch).toBeTypeOf("function")

      const parsedEmpty = (validateSearch as any)({})
      expect(parsedEmpty).toEqual({})

      const parsedValid = (validateSearch as any)({ redirect: "/dashboard" })
      expect(parsedValid).toEqual({ redirect: "/dashboard" })
    })
  })
})
