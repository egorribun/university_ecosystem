import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { renderHook, waitFor } from "@testing-library/react"
import { createInstance } from "i18next"
import type { PropsWithChildren } from "react"
import { I18nextProvider } from "react-i18next"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const { mockGet } = vi.hoisted(() => ({ mockGet: vi.fn() }))

vi.mock("@/api/client", () => ({ default: { get: mockGet } }))

import { etagCache } from "@/api/interceptors/etagCache"
import {
  createDashboardStoriesQueryKey,
  createDashboardStoriesQueryOptions,
  prefetchDashboardStories,
  useDashboardStories,
} from "@/hooks/useDashboardStories"
import type { StoryItem } from "@/types/Story"

const ruStoriesKey = createDashboardStoriesQueryKey("ru")

const makeStory = (id: string): StoryItem => ({
  id,
  created_at: "2026-01-01T00:00:00.000Z",
  expires_at: "2026-12-31T23:59:59.000Z",
  is_active: true,
  published_at: "2026-01-01T00:00:00.000Z",
  short_text: "Preview",
  title: id,
  cover_url: null,
  cover_url_optimized: null,
  cta_url: null,
})

describe("useDashboardStories contracts", () => {
  beforeEach(() => {
    mockGet.mockReset()
    localStorage.clear()
    etagCache.delete("dashboard:stories:en")
    etagCache.delete("dashboard:stories:ru")
    globalThis.__ssrLangGetter__ = undefined
  })

  afterEach(() => {
    localStorage.clear()
    etagCache.delete("dashboard:stories:en")
    etagCache.delete("dashboard:stories:ru")
    globalThis.__ssrLangGetter__ = undefined
  })

  it("rejects and clears the stale ETag on an English 304 without cache even when Russian stories are cached", async () => {
    const client = new QueryClient()
    client.setQueryData(ruStoriesKey, [makeStory("ru-only")])
    etagCache.set("dashboard:stories:en", '"stale-en"')
    const options = createDashboardStoriesQueryOptions(client, "en")
    mockGet.mockResolvedValueOnce({ status: 304, data: undefined })

    await expect(
      options.queryFn({
        client,
        queryKey: options.queryKey,
        signal: new AbortController().signal,
        meta: undefined,
      })
    ).rejects.toThrow("Received 304 Not Modified without cached dashboard stories")
    expect(etagCache.get("dashboard:stories:en")).toBeUndefined()
  })

  it("rejects instead of falling back to Russian cached stories when an English request fails", async () => {
    const client = new QueryClient()
    client.setQueryData(ruStoriesKey, [makeStory("ru-only")])
    const options = createDashboardStoriesQueryOptions(client, "en")
    const failure = new Error("english stories failed")
    mockGet.mockRejectedValueOnce(failure)

    await expect(
      options.queryFn({
        client,
        queryKey: options.queryKey,
        signal: new AbortController().signal,
        meta: undefined,
      })
    ).rejects.toBe(failure)
  })

  it("uses the explicit language argument even when the SSR language getter returns another language", async () => {
    globalThis.__ssrLangGetter__ = () => "ru"
    const client = new QueryClient()
    const options = createDashboardStoriesQueryOptions(client, "en")
    mockGet.mockResolvedValueOnce({ status: 200, data: [makeStory("en-explicit")] })

    expect(options.queryKey).toEqual(["dashboard", "stories", "en"])
    await options.queryFn({
      client,
      queryKey: options.queryKey,
      signal: new AbortController().signal,
      meta: undefined,
    })
    expect(mockGet).toHaveBeenCalledWith(
      "/api/v1/stories",
      expect.objectContaining({
        params: { lang: "en" },
        etagCacheKey: "dashboard:stories:en",
      })
    )
  })

  it("falls back to resolveLoaderLang when SSR language getter and i18n language are unset", async () => {
    localStorage.setItem("ue:language", "en")
    const bareI18n = createInstance({
      initAsync: false,
      react: { useSuspense: false },
      resources: {},
    })
    void bareI18n.init()
    bareI18n.language = ""
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const wrapper = ({ children }: PropsWithChildren) => (
      <I18nextProvider i18n={bareI18n}>
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      </I18nextProvider>
    )
    mockGet.mockResolvedValueOnce({ status: 200, data: [makeStory("en-loader")] })

    const { result } = renderHook(() => useDashboardStories(), { wrapper })

    await waitFor(() => expect(result.current.data?.[0]?.id).toBe("en-loader"))
    expect(mockGet).toHaveBeenCalledWith(
      "/api/v1/stories",
      expect.objectContaining({
        params: { lang: "en" },
        etagCacheKey: "dashboard:stories:en",
      })
    )
  })

  it("passes the explicit language argument through prefetchDashboardStories", async () => {
    const client = new QueryClient()
    mockGet.mockResolvedValueOnce({ status: 200, data: [makeStory("en-prefetch")] })

    await prefetchDashboardStories(client, "en")

    expect(mockGet).toHaveBeenCalledWith(
      "/api/v1/stories",
      expect.objectContaining({
        params: { lang: "en" },
        etagCacheKey: "dashboard:stories:en",
      })
    )
  })
})
