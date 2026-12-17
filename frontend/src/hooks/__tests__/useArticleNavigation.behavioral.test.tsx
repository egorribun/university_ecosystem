import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act, renderHook } from "@testing-library/react"
import { type PropsWithChildren } from "react"
import { describe, expect, it, vi } from "vitest"

import { newsListQueryKey } from "@/api/hooks/news"
import { type NewsItem } from "@/api/news"
import { acceptBrowserSessionGeneration, getBrowserSessionGeneration } from "@/stores/sessionEpoch"
import { useArticleNavigation } from "../useArticleNavigation"

const makeArticle = (id: string, title: string): NewsItem => ({
  id,
  title,
  content: "",
  created_at: "2026-04-20T10:00:00Z",
})

const makeWrapper = (queryClient: QueryClient) => {
  const Wrapper = ({ children }: PropsWithChildren) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  )
  return Wrapper
}

const enListKey = newsListQueryKey({ language: "en", limit: 12 })
const ruListKey = newsListQueryKey({ language: "ru", limit: 12 })

describe("useArticleNavigation behavioral contracts", () => {
  it("ignores pre-existing non-news-list cache entries on initial read", () => {
    const queryClient = new QueryClient()
    const unrelatedPages = {
      pages: [
        {
          items: [
            makeArticle("other-prev", "Other Prev"),
            makeArticle("current", "Current"),
            makeArticle("other-next", "Other Next"),
          ],
        },
      ],
    }
    queryClient.setQueryData(["users", "me"], unrelatedPages)
    queryClient.setQueryData(["news", "detail", "current"], unrelatedPages)

    const { result } = renderHook(() => useArticleNavigation("current"), {
      wrapper: makeWrapper(queryClient),
    })

    expect(result.current).toEqual({
      prevId: null,
      nextId: null,
      prevTitle: null,
      nextTitle: null,
    })
  })

  it("returns empty navigation when the current article is absent from a non-empty cached list", () => {
    const queryClient = new QueryClient()
    queryClient.setQueryData(enListKey, {
      pages: [{ items: [makeArticle("first", "First"), makeArticle("last", "Last")] }],
    })

    const { result } = renderHook(() => useArticleNavigation("missing"), {
      wrapper: makeWrapper(queryClient),
    })

    expect(result.current).toEqual({
      prevId: null,
      nextId: null,
      prevTitle: null,
      nextTitle: null,
    })
  })

  it("drops stale neighbors when cached news-list queries are removed", () => {
    const queryClient = new QueryClient()
    queryClient.setQueryData(enListKey, {
      pages: [{ items: [makeArticle("first", "First"), makeArticle("current", "Current")] }],
    })
    queryClient.setQueryData(ruListKey, {
      pages: [{ items: [makeArticle("current", "Current"), makeArticle("last", "Last")] }],
    })

    const { result } = renderHook(() => useArticleNavigation("current"), {
      wrapper: makeWrapper(queryClient),
    })

    expect(result.current).toEqual({
      prevId: "first",
      nextId: "last",
      prevTitle: "First",
      nextTitle: "Last",
    })

    act(() => {
      queryClient.removeQueries({ queryKey: ruListKey })
    })

    expect(result.current).toEqual({
      prevId: "first",
      nextId: null,
      prevTitle: "First",
      nextTitle: null,
    })

    act(() => {
      queryClient.removeQueries({ queryKey: enListKey })
    })

    expect(result.current).toEqual({
      prevId: null,
      nextId: null,
      prevTitle: null,
      nextTitle: null,
    })
  })

  it("avoids rescanning the query cache for unrelated news or list cache updates", () => {
    const queryClient = new QueryClient()
    const { result } = renderHook(() => useArticleNavigation("current"), {
      wrapper: makeWrapper(queryClient),
    })

    const getQueriesDataSpy = vi.spyOn(queryClient, "getQueriesData")
    const unrelatedPages = {
      pages: [{ items: [makeArticle("other", "Other"), makeArticle("current", "Current")] }],
    }

    act(() => {
      queryClient.setQueryData(["news", "detail", "current"], unrelatedPages)
      queryClient.setQueryData(["events", "list"], unrelatedPages)
    })

    expect(getQueriesDataSpy).not.toHaveBeenCalled()

    act(() => {
      queryClient.setQueryData(enListKey, {
        pages: [
          {
            items: [
              makeArticle("previous", "Previous"),
              makeArticle("current", "Current"),
              makeArticle("next", "Next"),
            ],
          },
        ],
      })
    })

    expect(result.current).toEqual({
      prevId: "previous",
      nextId: "next",
      prevTitle: "Previous",
      nextTitle: "Next",
    })
  })

  it("rebinds to a new QueryClient instance when the provider client changes", () => {
    const firstClient = new QueryClient()
    firstClient.setQueryData(enListKey, {
      pages: [
        {
          items: [
            makeArticle("first-a", "First A"),
            makeArticle("current", "Current"),
            makeArticle("next-a", "Next A"),
          ],
        },
      ],
    })

    const secondClient = new QueryClient()
    secondClient.setQueryData(enListKey, {
      pages: [
        {
          items: [
            makeArticle("first-b", "First B"),
            makeArticle("current", "Current"),
            makeArticle("next-b", "Next B"),
          ],
        },
      ],
    })

    let activeClient = firstClient
    const DynamicWrapper = ({ children }: PropsWithChildren) => (
      <QueryClientProvider client={activeClient}>{children}</QueryClientProvider>
    )

    const { result, rerender } = renderHook(() => useArticleNavigation("current"), {
      wrapper: DynamicWrapper,
    })

    expect(result.current).toEqual({
      prevId: "first-a",
      nextId: "next-a",
      prevTitle: "First A",
      nextTitle: "Next A",
    })

    activeClient = secondClient
    rerender()

    expect(result.current).toEqual({
      prevId: "first-b",
      nextId: "next-b",
      prevTitle: "First B",
      nextTitle: "Next B",
    })
  })

  it("skips query cache reads and subscriptions while the session is stale, then recovers once accepted", async () => {
    const generationKey = "ecosystem.session.generation.v1"
    const originalGeneration = window.localStorage.getItem(generationKey)
    acceptBrowserSessionGeneration()
    const staleNonce =
      getBrowserSessionGeneration() === "stale-generation"
        ? "stale-generation-2"
        : "stale-generation"

    const queryClient = new QueryClient()
    queryClient.setQueryData(enListKey, {
      pages: [
        {
          items: [
            makeArticle("previous", "Previous"),
            makeArticle("current", "Current"),
            makeArticle("next", "Next"),
          ],
        },
      ],
    })

    let unmount: (() => void) | undefined
    try {
      window.localStorage.setItem(generationKey, JSON.stringify({ nonce: staleNonce, hash: null }))
      const subscribeSpy = vi.spyOn(queryClient.getQueryCache(), "subscribe")

      const hook = renderHook(() => useArticleNavigation("current"), {
        wrapper: makeWrapper(queryClient),
      })
      unmount = hook.unmount

      expect(hook.result.current).toEqual({
        prevId: null,
        nextId: null,
        prevTitle: null,
        nextTitle: null,
      })
      expect(subscribeSpy).not.toHaveBeenCalled()

      const staleNavReference = hook.result.current
      queryClient.setQueryData(enListKey, {
        pages: [
          {
            items: [
              makeArticle("updated-prev", "Updated Prev"),
              makeArticle("current", "Current"),
              makeArticle("updated-next", "Updated Next"),
            ],
          },
        ],
      })
      hook.rerender()

      expect(hook.result.current).toBe(staleNavReference)

      await act(async () => {
        acceptBrowserSessionGeneration()
      })

      expect(hook.result.current).toEqual({
        prevId: "updated-prev",
        nextId: "updated-next",
        prevTitle: "Updated Prev",
        nextTitle: "Updated Next",
      })
    } finally {
      unmount?.()
      if (originalGeneration === null) {
        window.localStorage.removeItem(generationKey)
      } else {
        window.localStorage.setItem(generationKey, originalGeneration)
      }
      acceptBrowserSessionGeneration()
    }
  })
})
