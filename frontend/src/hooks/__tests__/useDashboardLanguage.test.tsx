import {
  QueryClient,
  QueryClientProvider,
  dehydrate as dehydrateQueryClient,
} from "@tanstack/react-query"
import { act, cleanup, renderHook, waitFor } from "@testing-library/react"
import { HttpResponse, http } from "msw"
import type { PropsWithChildren } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { registerSigningKeyAccessor, resetEtagCache } from "@/api/client"
import { queryClient as browserQueryClient, setQueryCacheIdentity } from "@/app/queryClient"
import {
  createDashboardEventsQueryOptions,
  invalidateDashboardEvents,
  useDashboardEvents,
  type DashboardEventsSnapshot,
} from "@/hooks/useDashboardEvents"
import {
  createDashboardStoriesQueryOptions,
  useDashboardStories,
  type DashboardStory,
} from "@/hooks/useDashboardStories"
import i18n from "@/i18n/config"
import { getRouter } from "@/router"
import { testEvents, testUser } from "@/tests/mocks/handlers"
import { server } from "@/tests/mocks/server"
import type { Event } from "@/types/Event"
import type { StoryItem } from "@/types/Story"

const EVENTS_RU_ETAG = '"events-ru-etag"'
const EVENTS_EN_ETAG = '"events-en-etag"'
const STORIES_RU_ETAG = '"stories-ru-etag"'
const STORIES_EN_ETAG = '"stories-en-etag"'

type RecordedRequest = {
  lang: string | null
  ifNoneMatch: string | null
}

const buildEvent = (id: string, title: string, titleEn: string): Event => {
  const baseEvent = testEvents[0]
  if (!baseEvent) {
    throw new Error("Expected at least one fixture event")
  }
  return {
    ...baseEvent,
    id,
    title,
    title_en: titleEn,
    description: `${title} description`,
    description_en: `${titleEn} description`,
  }
}

const buildStory = (id: string, title: string, titleEn: string): StoryItem => ({
  id,
  title,
  title_en: titleEn,
  short_text: `${title} preview`,
  short_text_en: `${titleEn} preview`,
  cover_url: null,
  cover_url_optimized: null,
  cta_url: null,
  published_at: "2026-10-01T00:00:00.000Z",
  expires_at: "2026-10-31T00:00:00.000Z",
  is_active: true,
  created_by: testUser.id,
  created_at: "2026-10-01T00:00:00.000Z",
})

const buildEventsSnapshot = (label: string): DashboardEventsSnapshot => ({
  items: [
    {
      id: `event-${label}`,
      title: `Event ${label}`,
      starts_at: "2026-10-08T10:00:00.000Z",
      location: null,
    },
  ],
})

const buildStoriesSnapshot = (label: string): DashboardStory[] => [
  {
    id: `story-${label}`,
    created_at: "2026-10-01T00:00:00.000Z",
    expires_at: "2026-10-31T00:00:00.000Z",
    is_active: true,
    published_at: "2026-10-01T00:00:00.000Z",
    short_text: `Preview ${label}`,
    title: `Story ${label}`,
    cover_url: null,
    cover_url_optimized: null,
    cta_url: null,
  },
]

describe("dashboard language isolation", () => {
  const createdClients: QueryClient[] = []

  const createTestClient = () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    })
    createdClients.push(client)
    return client
  }

  beforeEach(() => {
    setQueryCacheIdentity(null)
    browserQueryClient.clear()
    resetEtagCache()
    globalThis.__ssrLangGetter__ = undefined
  })

  afterEach(async () => {
    cleanup()
    registerSigningKeyAccessor(() => null)
    resetEtagCache()
    server.resetHandlers()
    vi.unstubAllEnvs()
    globalThis.__ssrLangGetter__ = undefined
    await i18n.changeLanguage("en")
    localStorage.clear()
    setQueryCacheIdentity(null)
    browserQueryClient.clear()
    while (createdClients.length > 0) {
      createdClients.pop()?.clear()
    }
  })

  it("uses distinct query keys for English and Russian dashboard events", () => {
    const enClient = createTestClient()
    const ruClient = createTestClient()

    globalThis.__ssrLangGetter__ = () => "en"
    const enOptions = createDashboardEventsQueryOptions(enClient)

    globalThis.__ssrLangGetter__ = () => "ru"
    const ruOptions = createDashboardEventsQueryOptions(ruClient)

    expect(enOptions.queryKey).not.toEqual(ruOptions.queryKey)
    expect(enOptions.queryKey).toEqual(["dashboard", "events", "en"])
    expect(ruOptions.queryKey).toEqual(["dashboard", "events", "ru"])
  })

  it("sends lang=en when executing English dashboard events queryFn", async () => {
    const requestedLangs: Array<string | null> = []
    const englishEvent = buildEvent("uuid-en-1", "English event", "English event")

    server.use(
      http.get("*/events", ({ request }) => {
        requestedLangs.push(new URL(request.url).searchParams.get("lang"))
        return HttpResponse.json({
          items: [englishEvent],
          total: 1,
          limit: 50,
          cursor: null,
          next_cursor: null,
          has_more: false,
        })
      })
    )

    const enClient = createTestClient()
    globalThis.__ssrLangGetter__ = () => "en"
    const enOptions = createDashboardEventsQueryOptions(enClient)

    const snapshot = await enOptions.queryFn({
      queryKey: enOptions.queryKey,
      signal: new AbortController().signal,
      client: enClient,
      meta: undefined,
    })

    expect(requestedLangs).toEqual(["en"])
    expect(snapshot.items[0]?.title).toBe("English event")
  })

  it("uses distinct query keys for English and Russian dashboard stories", () => {
    const enClient = createTestClient()
    const ruClient = createTestClient()

    globalThis.__ssrLangGetter__ = () => "en"
    const enOptions = createDashboardStoriesQueryOptions(enClient)

    globalThis.__ssrLangGetter__ = () => "ru"
    const ruOptions = createDashboardStoriesQueryOptions(ruClient)

    expect(enOptions.queryKey).not.toEqual(ruOptions.queryKey)
    expect(enOptions.queryKey).toEqual(["dashboard", "stories", "en"])
    expect(ruOptions.queryKey).toEqual(["dashboard", "stories", "ru"])
  })

  it("sends lang=en when executing English dashboard stories queryFn", async () => {
    const requestedLangs: Array<string | null> = []
    const englishStory = buildStory("story-en-1", "English story", "English story")

    server.use(
      http.get("*/stories", ({ request }) => {
        requestedLangs.push(new URL(request.url).searchParams.get("lang"))
        return HttpResponse.json([englishStory])
      })
    )

    const enClient = createTestClient()
    globalThis.__ssrLangGetter__ = () => "en"
    const enOptions = createDashboardStoriesQueryOptions(enClient)

    const stories = await enOptions.queryFn({
      queryKey: enOptions.queryKey,
      signal: new AbortController().signal,
      client: enClient,
      meta: undefined,
    })

    expect(requestedLangs).toEqual(["en"])
    expect(stories[0]?.title).toBe("English story")
  })

  it("refetches events and stories for en without reusing ru ETags after switching language", async () => {
    registerSigningKeyAccessor(() => "test-session-signing-key")
    await i18n.changeLanguage("ru")

    const eventRequests: RecordedRequest[] = []
    const storyRequests: RecordedRequest[] = []
    const ruEvent = buildEvent("uuid-ru-1", "Русское событие", "Russian event")
    const enEvent = buildEvent("uuid-en-1", "English event", "English event")
    const ruStory = buildStory("story-ru-1", "Русская история", "Russian story")
    const enStory = buildStory("story-en-1", "English story", "English story")

    server.use(
      http.get("*/events", ({ request }) => {
        const url = new URL(request.url)
        const lang = url.searchParams.get("lang")
        const ifNoneMatch = request.headers.get("if-none-match")
        eventRequests.push({ lang, ifNoneMatch })

        if (ifNoneMatch === EVENTS_RU_ETAG) {
          return new HttpResponse(null, {
            status: 304,
            headers: { ETag: EVENTS_RU_ETAG },
          })
        }

        const isEnglish = lang === "en"
        const item = isEnglish ? enEvent : ruEvent
        return HttpResponse.json(
          {
            items: [item],
            total: 1,
            limit: 50,
            cursor: null,
            next_cursor: null,
            has_more: false,
          },
          { headers: { ETag: isEnglish ? EVENTS_EN_ETAG : EVENTS_RU_ETAG } }
        )
      }),
      http.get("*/stories", ({ request }) => {
        const url = new URL(request.url)
        const lang = url.searchParams.get("lang")
        const ifNoneMatch = request.headers.get("if-none-match")
        storyRequests.push({ lang, ifNoneMatch })

        if (ifNoneMatch === STORIES_RU_ETAG) {
          return new HttpResponse(null, {
            status: 304,
            headers: { ETag: STORIES_RU_ETAG },
          })
        }

        const isEnglish = lang === "en"
        return HttpResponse.json([isEnglish ? enStory : ruStory], {
          headers: { ETag: isEnglish ? STORIES_EN_ETAG : STORIES_RU_ETAG },
        })
      })
    )

    const queryClient = createTestClient()
    const wrapper = ({ children }: PropsWithChildren) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    )

    const { result } = renderHook(
      () => ({
        events: useDashboardEvents(),
        stories: useDashboardStories(),
      }),
      { wrapper }
    )

    await waitFor(() => {
      expect(result.current.events.data?.[0]?.title).toBe("Русское событие")
      expect(result.current.stories.data?.[0]?.title).toBe("Русская история")
    })

    expect(eventRequests[0]).toEqual({ lang: "ru", ifNoneMatch: null })
    expect(storyRequests[0]).toEqual({ lang: "ru", ifNoneMatch: null })

    const eventCountBeforeSwitch = eventRequests.length
    const storyCountBeforeSwitch = storyRequests.length

    await act(async () => {
      await i18n.changeLanguage("en")
    })

    await waitFor(() => {
      expect(eventRequests.length).toBeGreaterThan(eventCountBeforeSwitch)
      expect(storyRequests.length).toBeGreaterThan(storyCountBeforeSwitch)
      expect(result.current.events.data?.[0]?.title).toBe("English event")
      expect(result.current.stories.data?.[0]?.title).toBe("English story")
    })

    const enEventRequests = eventRequests.slice(eventCountBeforeSwitch)
    const enStoryRequests = storyRequests.slice(storyCountBeforeSwitch)
    expect(enEventRequests).toContainEqual({ lang: "en", ifNoneMatch: null })
    expect(enStoryRequests).toContainEqual({ lang: "en", ifNoneMatch: null })
    expect(enEventRequests.every((entry) => entry.ifNoneMatch === null)).toBe(true)
    expect(enStoryRequests.every((entry) => entry.ifNoneMatch === null)).toBe(true)
  })

  it("dehydrates only supported language-scoped dashboard queries on the server", async () => {
    vi.stubEnv("SSR", true)
    const serverRouter = getRouter()
    const serverClient = serverRouter.options.context.queryClient

    const enEvents = buildEventsSnapshot("en")
    const ruEvents = buildEventsSnapshot("ru")
    const enStories = buildStoriesSnapshot("en")
    const ruStories = buildStoriesSnapshot("ru")

    globalThis.__ssrLangGetter__ = () => "en"
    serverClient.setQueryData(createDashboardEventsQueryOptions(serverClient).queryKey, enEvents)
    serverClient.setQueryData(createDashboardStoriesQueryOptions(serverClient).queryKey, enStories)

    globalThis.__ssrLangGetter__ = () => "ru"
    serverClient.setQueryData(createDashboardEventsQueryOptions(serverClient).queryKey, ruEvents)
    serverClient.setQueryData(createDashboardStoriesQueryOptions(serverClient).queryKey, ruStories)

    serverClient.setQueryData(["dashboard", "events"], buildEventsSnapshot("unscoped"))
    serverClient.setQueryData(["dashboard", "stories"], buildStoriesSnapshot("unscoped"))
    serverClient.setQueryData(["dashboard", "events", "de"], buildEventsSnapshot("de"))
    serverClient.setQueryData(["dashboard", "stories", "de"], buildStoriesSnapshot("de"))

    const dehydrated = await serverRouter.options.dehydrate?.()
    const queries = dehydrated?.queries ?? []
    const queryKeys = queries.map((query) => query.queryKey)

    expect(queryKeys).toContainEqual(["dashboard", "events", "en"])
    expect(queryKeys).toContainEqual(["dashboard", "events", "ru"])
    expect(queryKeys).toContainEqual(["dashboard", "stories", "en"])
    expect(queryKeys).toContainEqual(["dashboard", "stories", "ru"])
    expect(queryKeys).not.toContainEqual(["dashboard", "events"])
    expect(queryKeys).not.toContainEqual(["dashboard", "stories"])
    expect(queryKeys).not.toContainEqual(["dashboard", "events", "de"])
    expect(queryKeys).not.toContainEqual(["dashboard", "stories", "de"])
  })

  it("hydrates only supported language-scoped dashboard queries in the browser", () => {
    const sourceClient = createTestClient()
    const enEvents = buildEventsSnapshot("en")
    const ruEvents = buildEventsSnapshot("ru")
    const enStories = buildStoriesSnapshot("en")
    const ruStories = buildStoriesSnapshot("ru")

    sourceClient.setQueryData(["dashboard", "events", "en"], enEvents)
    sourceClient.setQueryData(["dashboard", "events", "ru"], ruEvents)
    sourceClient.setQueryData(["dashboard", "stories", "en"], enStories)
    sourceClient.setQueryData(["dashboard", "stories", "ru"], ruStories)
    sourceClient.setQueryData(["dashboard", "events"], buildEventsSnapshot("unscoped"))
    sourceClient.setQueryData(["dashboard", "stories"], buildStoriesSnapshot("unscoped"))
    sourceClient.setQueryData(["dashboard", "events", "de"], buildEventsSnapshot("de"))
    sourceClient.setQueryData(["dashboard", "stories", "de"], buildStoriesSnapshot("de"))

    const dehydratedState = dehydrateQueryClient(sourceClient)
    const wirePayload = JSON.parse(JSON.stringify(dehydratedState))

    vi.stubEnv("SSR", false)
    const browserRouter = getRouter()
    const hydrate = browserRouter.options.hydrate
    if (!hydrate) {
      throw new Error("Expected browser router hydrate handler")
    }
    hydrate(wirePayload)

    expect(browserQueryClient.getQueryData(["dashboard", "events", "en"])).toEqual(enEvents)
    expect(browserQueryClient.getQueryData(["dashboard", "events", "ru"])).toEqual(ruEvents)
    expect(browserQueryClient.getQueryData(["dashboard", "stories", "en"])).toEqual(enStories)
    expect(browserQueryClient.getQueryData(["dashboard", "stories", "ru"])).toEqual(ruStories)
    expect(browserQueryClient.getQueryData(["dashboard", "events"])).toBeUndefined()
    expect(browserQueryClient.getQueryData(["dashboard", "stories"])).toBeUndefined()
    expect(browserQueryClient.getQueryData(["dashboard", "events", "de"])).toBeUndefined()
    expect(browserQueryClient.getQueryData(["dashboard", "stories", "de"])).toBeUndefined()
  })

  it("invalidates both Russian and English dashboard events queries together", async () => {
    const queryClient = createTestClient()
    queryClient.setQueryData(["dashboard", "events", "ru"], { items: [] })
    queryClient.setQueryData(["dashboard", "events", "en"], { items: [] })

    await invalidateDashboardEvents(queryClient)

    expect(queryClient.getQueryState(["dashboard", "events", "ru"])?.isInvalidated).toBe(true)
    expect(queryClient.getQueryState(["dashboard", "events", "en"])?.isInvalidated).toBe(true)
  })
})
