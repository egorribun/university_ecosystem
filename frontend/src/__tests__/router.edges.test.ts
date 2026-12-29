import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { QueryClient, dehydrate as dehydrateQueryClient } from "@tanstack/react-query"
import { queryClient as browserQueryClient, setQueryCacheIdentity } from "@/app/queryClient"
import { getRouter } from "../router"

const stories = [
  {
    id: "story-1",
    created_at: "2026-10-01T00:00:00.000Z",
    expires_at: "2026-10-31T00:00:00.000Z",
    is_active: true,
    published_at: "2026-10-01T00:00:00.000Z",
    short_text: "Public preview",
    title: "Public story",
    cta_url: null,
  },
]

describe("router dehydration edge cases", () => {
  let previousNowGetter: (() => number | undefined) | undefined

  beforeEach(() => {
    previousNowGetter = globalThis.__ssrNowGetter__
    setQueryCacheIdentity(null)
    browserQueryClient.clear()
  })

  afterEach(() => {
    globalThis.__ssrNowGetter__ = previousNowGetter
    vi.unstubAllEnvs()
    setQueryCacheIdentity(null)
    browserQueryClient.clear()
  })

  it("ignores an unsupported-locale stories query even when its hash is missing", () => {
    const source = new QueryClient()
    source.setQueryData(["dashboard", "stories", "de"], stories)
    const [dehydratedStory] = dehydrateQueryClient(source).queries
    if (!dehydratedStory) throw new Error("expected a dehydrated story query")

    vi.stubEnv("SSR", false)
    const hydrate = getRouter().options.hydrate as unknown as (state: unknown) => void
    hydrate({
      mutations: [],
      queries: [{ ...dehydratedStory, queryHash: undefined }],
    })

    expect(browserQueryClient.getQueryCache().getAll()).toHaveLength(0)
  })
})
