import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { renderHook, waitFor } from "@testing-library/react"
import { fireEvent, render, screen } from "@testing-library/react"
import type { PropsWithChildren } from "react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { StoryItem } from "@/types/Story"

const { mockGet } = vi.hoisted(() => ({ mockGet: vi.fn() }))

vi.mock("@/api/client", () => ({
  default: { get: mockGet },
}))

import {
  createDashboardStoriesQueryKey,
  createDashboardStoriesQueryOptions,
  prefetchDashboardStories,
  projectDashboardStories,
  useDashboardStories,
} from "@/hooks/useDashboardStories"

const ruDashboardStoriesKey = createDashboardStoriesQueryKey("ru")
const enDashboardStoriesKey = createDashboardStoriesQueryKey("en")

const story: StoryItem = {
  id: "story-1",
  created_at: "2026-01-01T00:00:00.000Z",
  expires_at: "2026-12-31T23:59:59.000Z",
  is_active: true,
  published_at: "2026-01-01T00:00:00.000Z",
  short_text: "Campus preview",
  title: "Campus",
  cover_url: null,
  cover_url_optimized: "https://images.example/campus.webp",
  cta_url: "https://app.example/stories/story-1",
  created_by: "creator-private-sentinel",
  short_text_en: "Private localized preview",
  title_en: "Private localized title",
}
const dashboardStory = {
  id: story.id,
  created_at: story.created_at,
  expires_at: story.expires_at,
  is_active: story.is_active,
  published_at: story.published_at,
  short_text: story.short_text,
  title: story.title,
  cover_url: story.cover_url,
  cover_url_optimized: story.cover_url_optimized,
  cta_url: story.cta_url,
}

const runQuery = async (queryClient: QueryClient, signal?: AbortSignal) => {
  const options = createDashboardStoriesQueryOptions(queryClient)
  return await options.queryFn({
    queryKey: ruDashboardStoriesKey,
    pageParam: undefined,
    signal: signal ?? new AbortController().signal,
    client: queryClient,
    meta: undefined,
  })
}

beforeEach(() => {
  mockGet.mockReset()
})

describe("useDashboardStories query closure", () => {
  it("filters falsey payload entries and handles a non-array payload", async () => {
    const queryClient = new QueryClient()
    mockGet.mockResolvedValueOnce({
      status: 200,
      data: [story, null, false, { ...story, id: "malformed", expires_at: undefined }],
    })
    await expect(runQuery(queryClient)).resolves.toEqual([dashboardStory])
    expect(mockGet).toHaveBeenCalledWith(
      "/api/v1/stories",
      expect.objectContaining({
        params: { lang: "ru" },
        etagCacheKey: "dashboard:stories:ru",
      })
    )
    const request = mockGet.mock.calls[0]?.[1] as { validateStatus: (status: number) => boolean }
    expect(request.validateStatus(199)).toBe(false)
    expect(request.validateStatus(200)).toBe(true)
    expect(request.validateStatus(299)).toBe(true)
    expect(request.validateStatus(300)).toBe(false)
    expect(request.validateStatus(304)).toBe(true)
    expect(request.validateStatus(422)).toBe(false)
    expect(request.validateStatus(500)).toBe(false)

    mockGet.mockResolvedValueOnce({ status: 200, data: { unexpected: true } })
    await expect(runQuery(queryClient)).resolves.toEqual([])
  })

  it("projects the story display contract and accepts optional null fields", () => {
    expect(projectDashboardStories([story])).toEqual([dashboardStory])
    expect(
      projectDashboardStories([
        {
          id: "optional-story",
          created_at: "2026-01-01T00:00:00.000Z",
          expires_at: "2026-12-31T23:59:59.000Z",
          is_active: false,
          published_at: "2026-01-01T00:00:00.000Z",
          short_text: "Optional",
          title: "Optional fields",
          cover_url: null,
          cover_url_optimized: undefined,
          cta_url: null,
          created_by: "not-transferred",
        },
      ])
    ).toEqual([
      {
        id: "optional-story",
        created_at: "2026-01-01T00:00:00.000Z",
        expires_at: "2026-12-31T23:59:59.000Z",
        is_active: false,
        published_at: "2026-01-01T00:00:00.000Z",
        short_text: "Optional",
        title: "Optional fields",
        cover_url: null,
        cover_url_optimized: undefined,
        cta_url: null,
      },
    ])
    const requiredOnlyStory = {
      id: "required-only",
      created_at: "2026-01-01T00:00:00.000Z",
      expires_at: "2026-12-31T23:59:59.000Z",
      is_active: true,
      published_at: "2026-01-01T00:00:00.000Z",
      short_text: "Required fields only",
      title: "Required only",
    }
    expect(projectDashboardStories([requiredOnlyStory])).toEqual([requiredOnlyStory])

    const invalidRequiredStories: unknown[] = [
      null,
      "not-a-story",
      { ...story, id: 7 },
      { ...story, created_at: null },
      { ...story, expires_at: 7 },
      { ...story, is_active: "yes" },
      { ...story, published_at: false },
      { ...story, short_text: 4 },
      { ...story, title: {} },
    ]
    for (const invalidStory of invalidRequiredStories) {
      expect(projectDashboardStories([invalidStory])).toEqual([])
    }

    expect(projectDashboardStories([{ ...story, cover_url: 7 }])).toEqual([])
    expect(projectDashboardStories([{ ...story, cover_url_optimized: false }])).toEqual([])
    expect(projectDashboardStories([{ ...story, cta_url: {} }])).toEqual([])
    expect(projectDashboardStories([])).toEqual([])
    expect(projectDashboardStories({ items: [story] })).toBeUndefined()
    expect(projectDashboardStories(null)).toBeUndefined()
  })

  it("returns the cached snapshot for 304 and an empty list without a snapshot", async () => {
    const queryClient = new QueryClient()
    queryClient.setQueryData(ruDashboardStoriesKey, [story])
    mockGet.mockResolvedValueOnce({ status: 304, data: undefined })
    await expect(runQuery(queryClient)).resolves.toEqual([dashboardStory])

    const emptyClient = new QueryClient()
    mockGet.mockResolvedValueOnce({ status: 304, data: undefined })
    await expect(runQuery(emptyClient)).resolves.toEqual([])
  })

  it("falls back to cached data on a non-abort error and rethrows otherwise", async () => {
    const cachedClient = new QueryClient()
    cachedClient.setQueryData(ruDashboardStoriesKey, [story])
    const recoverable = new Error("temporary failure")
    mockGet.mockRejectedValueOnce(recoverable)
    await expect(runQuery(cachedClient)).resolves.toEqual([dashboardStory])

    const aborted = new Error("aborted")
    const controller = new AbortController()
    controller.abort()
    mockGet.mockRejectedValueOnce(aborted)
    await expect(runQuery(new QueryClient(), controller.signal)).rejects.toBe(aborted)

    const terminal = new Error("terminal failure")
    mockGet.mockRejectedValueOnce(terminal)
    await expect(runQuery(new QueryClient())).rejects.toBe(terminal)
  })

  it("preserves placeholder semantics and delegates prefetch", async () => {
    const queryClient = new QueryClient()
    const options = createDashboardStoriesQueryOptions(queryClient)
    expect(options.placeholderData(undefined)).toEqual([])
    expect(options.placeholderData([dashboardStory])).toEqual([dashboardStory])

    const prefetch = vi.spyOn(queryClient, "prefetchQuery").mockResolvedValue(undefined)
    await prefetchDashboardStories(queryClient)
    expect(prefetch).toHaveBeenCalledOnce()
    await prefetchDashboardStories(queryClient, "en")
    expect(prefetch).toHaveBeenCalledTimes(2)
  })

  it("exposes the same query through the React hook", async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    mockGet.mockResolvedValue({ status: 200, data: [story] })
    const wrapper = ({ children }: PropsWithChildren) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    )

    const { result } = renderHook(() => useDashboardStories(), { wrapper })
    await waitFor(() => expect(result.current.data).toEqual([dashboardStory]))
  })
})

function DashboardStoriesProbe() {
  const { data, isFetching, refetch } = useDashboardStories()
  return (
    <div>
      <output aria-label="stories-ids">{data?.map((item) => item.id).join(",") ?? ""}</output>
      <output aria-label="stories-fetching">{String(isFetching)}</output>
      <button type="button" onClick={() => void refetch()}>
        Refetch stories
      </button>
    </div>
  )
}

describe("useDashboardStories edge contracts", () => {
  // Verify non-object filtering, strict optional key omission, abort priority, and QueryClient rebinding.
  it("ignores undefined and callable non-object entries during story projection", () => {
    const callableStory = Object.assign(() => undefined, {
      id: "fn-story",
      created_at: "2026-01-01T00:00:00.000Z",
      expires_at: "2026-12-31T23:59:59.000Z",
      is_active: true,
      published_at: "2026-01-01T00:00:00.000Z",
      short_text: "Callable",
      title: "Callable story",
    })

    expect(projectDashboardStories([undefined, callableStory])).toEqual([])
  })

  it("omits undefined optional keys from projected dashboard stories", () => {
    const requiredOnly = {
      id: "required-strict",
      created_at: "2026-01-01T00:00:00.000Z",
      expires_at: "2026-12-31T23:59:59.000Z",
      is_active: true,
      published_at: "2026-01-01T00:00:00.000Z",
      short_text: "Required only",
      title: "Strict keys",
    }

    const projected = projectDashboardStories([
      {
        ...requiredOnly,
        cover_url: undefined,
        cover_url_optimized: undefined,
        cta_url: undefined,
      },
    ])

    expect(projected).toStrictEqual([requiredOnly])
    expect("cover_url" in projected![0]!).toBe(false)
    expect("cover_url_optimized" in projected![0]!).toBe(false)
    expect("cta_url" in projected![0]!).toBe(false)
  })

  it("rethrows aborted story fetches even when cached stories are present", async () => {
    const cachedClient = new QueryClient()
    cachedClient.setQueryData(ruDashboardStoriesKey, [story])

    const aborted = new Error("aborted with cached stories")
    const controller = new AbortController()
    controller.abort()
    mockGet.mockRejectedValueOnce(aborted)

    await expect(runQuery(cachedClient, controller.signal)).rejects.toBe(aborted)
  })

  it("rebinds query options when QueryClientProvider switches to a new QueryClient", async () => {
    const storyA = { ...dashboardStory, id: "story-a" }
    const storyB = { ...dashboardStory, id: "story-b" }
    const clientA = new QueryClient()
    const clientB = new QueryClient()
    clientA.setQueryData(enDashboardStoriesKey, [storyA])
    clientB.setQueryData(enDashboardStoriesKey, [storyB], { updatedAt: 0 })
    mockGet.mockResolvedValue({ status: 304, data: undefined })

    const { rerender } = render(
      <QueryClientProvider client={clientA}>
        <DashboardStoriesProbe />
      </QueryClientProvider>
    )
    expect(screen.getByLabelText("stories-ids")).toHaveTextContent("story-a")

    rerender(
      <QueryClientProvider client={clientB}>
        <DashboardStoriesProbe />
      </QueryClientProvider>
    )

    fireEvent.click(screen.getByRole("button", { name: "Refetch stories" }))

    await waitFor(() => expect(mockGet).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.getByLabelText("stories-ids")).toHaveTextContent("story-b"))
  })

  it("respects explicit language override and SSR language getter", async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const wrapper = ({ children }: PropsWithChildren) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    )

    mockGet.mockResolvedValueOnce({ status: 200, data: [{ ...story, id: "story-en-explicit" }] })
    const explicit = renderHook(() => useDashboardStories("en"), { wrapper })
    await waitFor(() => expect(explicit.result.current.data?.[0]?.id).toBe("story-en-explicit"))
    expect(mockGet).toHaveBeenCalledWith(
      "/api/v1/stories",
      expect.objectContaining({
        params: { lang: "en" },
        etagCacheKey: "dashboard:stories:en",
      })
    )
    explicit.unmount()

    const previousGetter = globalThis.__ssrLangGetter__
    globalThis.__ssrLangGetter__ = () => "ru"
    try {
      mockGet.mockResolvedValueOnce({ status: 200, data: [{ ...story, id: "story-ru-ssr" }] })
      const ssr = renderHook(() => useDashboardStories(), { wrapper })
      await waitFor(() => expect(ssr.result.current.data?.[0]?.id).toBe("story-ru-ssr"))
      expect(mockGet).toHaveBeenLastCalledWith(
        "/api/v1/stories",
        expect.objectContaining({
          params: { lang: "ru" },
          etagCacheKey: "dashboard:stories:ru",
        })
      )
      ssr.unmount()
    } finally {
      globalThis.__ssrLangGetter__ = previousGetter
    }
  })
})
