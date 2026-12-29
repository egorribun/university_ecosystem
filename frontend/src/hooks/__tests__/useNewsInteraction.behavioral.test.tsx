// Behavioral tests for useNewsInteraction cursor contract, optimistic updates, and cache scoping.
import {
  QueryClient,
  QueryClientProvider,
  notifyManager,
  onlineManager,
  type InfiniteData,
} from "@tanstack/react-query"
import { act, cleanup, renderHook, waitFor } from "@testing-library/react"
import { AxiosError, AxiosHeaders, type AxiosRequestConfig, type AxiosResponse } from "axios"
import type { PropsWithChildren } from "react"
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import api from "@/api/client"
import { acceptBrowserSessionGeneration, invalidateSessionEpoch } from "@/stores/sessionEpoch"
import { useAuthStore } from "@/stores/useAuthStore"
import type { User } from "@/types/User"
import {
  NEWS_COMMENTS_PAGE_SIZE,
  useNewsInteraction,
  type NewsComment,
  type NewsInteractions,
} from "../useNewsInteraction"
import { deferred } from "@/tests/helpers/testHarness"

const authFixture = vi.hoisted(() => ({ user: null as User | null }))
vi.mock("@/contexts/AuthContext", () => ({ useAuth: () => ({ user: authFixture.user }) }))

const NEWS_ID = "00000000-0000-4000-8000-000000000001"
const OTHER_NEWS_ID = "00000000-0000-4000-8000-000000000002"
const AUTHOR_ID = "11111111-1111-4111-8111-111111111111"
const OTHER_USER_ID = "22222222-2222-4222-8222-222222222222"
const VALID_CURSOR = ["1790856000123456", "019961d3-bb00-7000-8000-000000000019"].join(":")

const makeUser = (id: string, fullName = "Author User"): User => ({
  id,
  email: `${id}@example.edu`,
  is_active: true,
  full_name: fullName,
})

const makeComment = (index: number, content = `Comment ${index}`): NewsComment => ({
  id: `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
  content,
  user_id: AUTHOR_ID,
  user_name: "Author User",
  created_at: `2026-08-09T12:00:${String(index % 60).padStart(2, "0")}Z`,
})

const okResponse = <T,>(data: T): AxiosResponse<T> => ({
  status: 200,
  statusText: "OK",
  headers: {},
  config: { headers: new AxiosHeaders() },
  data,
})

const createWrapper = () => {
  const client = new QueryClient()
  const wrapper = ({ children }: PropsWithChildren) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  )
  return { client, wrapper }
}

const interactionKey = (newsId: string) => ["news", newsId, "interactions"] as const

beforeAll(() => {
  notifyManager.setNotifyFunction((callback) => {
    act(callback)
  })
})

afterAll(() => {
  notifyManager.setNotifyFunction((callback) => callback())
})

beforeEach(() => {
  vi.useRealTimers()
  localStorage.clear()
  acceptBrowserSessionGeneration()
  invalidateSessionEpoch()
  const signedIn = makeUser(AUTHOR_ID)
  authFixture.user = signedIn
  useAuthStore.setState({ user: signedIn, loading: false })
})

afterEach(() => {
  cleanup()
  authFixture.user = null
  useAuthStore.setState({ user: null, loading: true })
  localStorage.clear()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe("useNewsInteraction — cursor, pagination, and cache contracts", () => {
  it("rejects with the exact session-change message when session expires before mutation executes", async () => {
    const initial: NewsInteractions = {
      likes_count: 1,
      is_liked: false,
      comments: [makeComment(1)],
      comments_count: 1,
    }
    vi.spyOn(api, "get").mockResolvedValue(okResponse(initial))
    const post = vi.spyOn(api, "post")
    const { client, wrapper } = createWrapper()
    const { result, unmount } = renderHook(() => useNewsInteraction(NEWS_ID), { wrapper })

    const cancelGate = deferred<void>()
    try {
      await waitFor(() => expect(result.current.commentsStatus).toBe("ready"))

      const cancelSpy = vi.spyOn(client, "cancelQueries").mockReturnValueOnce(cancelGate.promise)
      let pendingMutation!: Promise<boolean | undefined>
      act(() => {
        pendingMutation = result.current.toggleLikeAsync()
      })
      await waitFor(() => expect(cancelSpy).toHaveBeenCalledOnce())

      invalidateSessionEpoch()
      const rejection = expect(pendingMutation).rejects.toThrow("News interaction session changed")
      await act(async () => {
        cancelGate.resolve()
        await rejection
      })

      expect(post).not.toHaveBeenCalled()
    } finally {
      cancelGate.resolve()
      unmount()
      client.clear()
    }
  })

  it("stops legacy offset pagination when the server returns an empty page despite positive comments_count", async () => {
    vi.spyOn(api, "get").mockResolvedValueOnce(
      okResponse<NewsInteractions>({
        likes_count: 2,
        is_liked: false,
        comments: [],
        comments_count: 5,
      })
    )
    const { client, wrapper } = createWrapper()
    const { result, unmount } = renderHook(() => useNewsInteraction(NEWS_ID), { wrapper })
    try {
      await waitFor(() => expect(result.current.commentsStatus).toBe("ready"))
      expect(result.current.hasMoreComments).toBe(false)
    } finally {
      unmount()
      client.clear()
    }
  })

  it("keeps commentsStatus loading when the cached page list is empty", async () => {
    const { client, wrapper } = createWrapper()
    const { result, unmount } = renderHook(
      () => useNewsInteraction(NEWS_ID, { loadComments: false }),
      { wrapper }
    )
    try {
      expect(result.current.interactions).toBeUndefined()

      act(() => {
        client.setQueryData<InfiniteData<NewsInteractions, number>>(interactionKey(NEWS_ID), {
          pages: [],
          pageParams: [],
        })
      })

      await waitFor(() =>
        expect(result.current.interactions).toEqual({
          likes_count: 0,
          is_liked: false,
          comments: [],
          comments_count: undefined,
        })
      )
      expect(result.current.commentsStatus).toBe("loading")
    } finally {
      unmount()
      client.clear()
    }
  })

  it("seeds initialData with a matching initial pageParam entry in the infinite cache", () => {
    const { client, wrapper } = createWrapper()
    const { unmount } = renderHook(
      () =>
        useNewsInteraction(NEWS_ID, {
          initialData: { likes_count: 4, comments_count: 2 },
          loadComments: false,
        }),
      { wrapper }
    )
    try {
      const cached = client.getQueryData<InfiniteData<NewsInteractions, unknown>>(
        interactionKey(NEWS_ID)
      )
      expect(cached?.pages).toHaveLength(1)
      expect(cached?.pageParams).toEqual([{ cursor: "start", requiresCursor: false }])
    } finally {
      unmount()
      client.clear()
    }
  })

  it("rejects an invalid non-null next_cursor with the cursor contract error", async () => {
    vi.useFakeTimers()
    vi.spyOn(api, "get").mockResolvedValue(
      okResponse<NewsInteractions>({
        likes_count: 0,
        is_liked: false,
        comments: [makeComment(1)],
        comments_count: 2,
        next_cursor: "",
      })
    )
    const { client, wrapper } = createWrapper()
    const { result, unmount } = renderHook(() => useNewsInteraction(NEWS_ID), { wrapper })
    try {
      await act(() => vi.advanceTimersByTimeAsync(15_000))

      expect(result.current.commentsStatus).toBe("error")
      expect(client.getQueryState(interactionKey(NEWS_ID))?.error).toMatchObject({
        message: "News interactions cursor contract changed",
      })
    } finally {
      unmount()
      client.clear()
    }
  })

  it("rejects a mid-refetch cursor downgrade when a legacy multi-page cache upgrades on page zero", async () => {
    vi.useFakeTimers()
    const firstPageComments = Array.from({ length: NEWS_COMMENTS_PAGE_SIZE }, (_, idx) =>
      makeComment(idx)
    )
    const secondPageComments = Array.from({ length: 3 }, (_, idx) =>
      makeComment(NEWS_COMMENTS_PAGE_SIZE + idx)
    )

    let refetchPhase = false
    vi.spyOn(api, "get").mockImplementation(async (_url, config?: AxiosRequestConfig) => {
      const params = config?.params as { offset?: number; cursor?: string } | undefined
      if (!refetchPhase) {
        const isSecond = params?.offset === NEWS_COMMENTS_PAGE_SIZE
        return okResponse<NewsInteractions>({
          likes_count: 1,
          is_liked: false,
          comments: isSecond ? secondPageComments : firstPageComments,
          comments_count: firstPageComments.length + secondPageComments.length,
        })
      }
      if (params?.cursor === "start") {
        return okResponse<NewsInteractions>({
          likes_count: 1,
          is_liked: false,
          comments: firstPageComments,
          comments_count: firstPageComments.length + secondPageComments.length,
          next_cursor: VALID_CURSOR,
        })
      }
      // Second page during the same refetch omits next_cursor (downgrade).
      return okResponse<NewsInteractions>({
        likes_count: 1,
        is_liked: false,
        comments: secondPageComments,
        comments_count: firstPageComments.length + secondPageComments.length,
      })
    })

    const { client, wrapper } = createWrapper()
    const { result, unmount } = renderHook(() => useNewsInteraction(NEWS_ID), { wrapper })
    try {
      await act(() => vi.advanceTimersByTimeAsync(0))
      expect(result.current.interactions?.comments).toHaveLength(NEWS_COMMENTS_PAGE_SIZE)
      expect(result.current.hasMoreComments).toBe(true)

      act(() => {
        result.current.loadMoreComments()
      })
      await act(() => vi.advanceTimersByTimeAsync(0))
      expect(result.current.interactions?.comments).toHaveLength(
        firstPageComments.length + secondPageComments.length
      )

      refetchPhase = true
      act(() => {
        result.current.retryComments()
      })
      await act(() => vi.advanceTimersByTimeAsync(15_000))

      expect(client.getQueryState(interactionKey(NEWS_ID))?.error).toMatchObject({
        message: "News interactions cursor contract changed",
      })
    } finally {
      unmount()
      client.clear()
    }
  })

  it("rejects cursor loss when only a later cached page previously carried next_cursor", async () => {
    vi.useFakeTimers()
    const firstPageComments = Array.from({ length: NEWS_COMMENTS_PAGE_SIZE }, (_, idx) =>
      makeComment(idx)
    )
    const secondPageComments = [makeComment(NEWS_COMMENTS_PAGE_SIZE)]

    let refetchPhase = false
    vi.spyOn(api, "get").mockImplementation(async (_url, config?: AxiosRequestConfig) => {
      const params = config?.params as { offset?: number } | undefined
      if (!refetchPhase && params?.offset === NEWS_COMMENTS_PAGE_SIZE) {
        return okResponse<NewsInteractions>({
          likes_count: 1,
          is_liked: false,
          comments: secondPageComments,
          comments_count: firstPageComments.length + secondPageComments.length,
          next_cursor: null,
        })
      }
      return okResponse<NewsInteractions>({
        likes_count: 1,
        is_liked: false,
        comments: firstPageComments,
        comments_count: firstPageComments.length + secondPageComments.length,
      })
    })

    const { client, wrapper } = createWrapper()
    client.setQueryData<InfiniteData<NewsInteractions, number>>(interactionKey(NEWS_ID), {
      pages: [
        {
          likes_count: 1,
          is_liked: false,
          comments: firstPageComments,
          comments_count: firstPageComments.length + secondPageComments.length,
        },
      ],
      pageParams: [0],
    })

    const { result, unmount } = renderHook(() => useNewsInteraction(NEWS_ID), { wrapper })
    try {
      act(() => {
        result.current.loadMoreComments()
      })
      await act(() => vi.advanceTimersByTimeAsync(0))
      expect(result.current.interactions?.comments).toHaveLength(firstPageComments.length + 1)

      refetchPhase = true
      act(() => {
        result.current.retryComments()
      })
      await act(() => vi.advanceTimersByTimeAsync(15_000))

      expect(client.getQueryState(interactionKey(NEWS_ID))?.error).toMatchObject({
        message: "News interactions cursor contract changed",
      })
    } finally {
      unmount()
      client.clear()
    }
  })

  it("refreshes the cached summary when initialData changes while loadComments is false", async () => {
    const get = vi.spyOn(api, "get")
    const { client, wrapper } = createWrapper()
    const { result, rerender, unmount } = renderHook(
      ({ initialData }) =>
        useNewsInteraction(NEWS_ID, {
          initialData,
          loadComments: false,
        }),
      {
        initialProps: {
          initialData: { likes_count: 5, comments_count: 2, is_liked: false },
        },
        wrapper,
      }
    )
    try {
      expect(result.current.interactions).toMatchObject({
        likes_count: 5,
        comments_count: 2,
        is_liked: false,
      })

      rerender({
        initialData: { likes_count: 9, comments_count: 4, is_liked: true },
      })

      await waitFor(() =>
        expect(result.current.interactions).toMatchObject({
          likes_count: 9,
          comments_count: 4,
          is_liked: true,
        })
      )
      expect(get).not.toHaveBeenCalled()
    } finally {
      unmount()
      client.clear()
    }
  })

  it("preserves cached summaries on mount, switches baselines by id or anonymous mode, and ignores unchanged seeds", async () => {
    const get = vi.spyOn(api, "get")
    const { client, wrapper } = createWrapper()
    client.setQueryData<InfiniteData<NewsInteractions, unknown>>(interactionKey(NEWS_ID), {
      pages: [{ likes_count: 10, comments_count: 5, is_liked: true, comments: [] }],
      pageParams: [{ cursor: "start", requiresCursor: false }],
    })
    client.setQueryData<InfiniteData<NewsInteractions, unknown>>(interactionKey(OTHER_NEWS_ID), {
      pages: [{ likes_count: 12, comments_count: 6, is_liked: false, comments: [] }],
      pageParams: [{ cursor: "start", requiresCursor: false }],
    })
    client.setQueryData<InfiniteData<NewsInteractions, unknown>>(
      ["news", OTHER_NEWS_ID, "anonymous-interactions"],
      {
        pages: [{ likes_count: 20, comments_count: 7, is_liked: false, comments: [] }],
        pageParams: [{ cursor: "start", requiresCursor: false }],
      }
    )

    type SeedHookProps = {
      newsId: string
      anonymousRead?: boolean
      initialData: { likes_count?: number; comments_count?: number; is_liked?: boolean }
    }
    const { result, rerender, unmount } = renderHook<
      ReturnType<typeof useNewsInteraction>,
      SeedHookProps
    >(
      ({ newsId, anonymousRead, initialData }) =>
        useNewsInteraction(newsId, {
          initialData,
          loadComments: false,
          anonymousRead,
        }),
      {
        initialProps: {
          newsId: NEWS_ID,
          anonymousRead: false,
          initialData: { likes_count: 5, comments_count: 2, is_liked: false },
        },
        wrapper,
      }
    )
    try {
      // Initial mount records the seed baseline without overwriting pre-existing cache.
      expect(result.current.interactions).toMatchObject({
        likes_count: 10,
        comments_count: 5,
        is_liked: true,
      })

      // Rerender with a new object carrying identical values leaves cache untouched.
      rerender({
        newsId: NEWS_ID,
        anonymousRead: false,
        initialData: { likes_count: 5, comments_count: 2, is_liked: false },
      })
      expect(result.current.interactions).toMatchObject({
        likes_count: 10,
        comments_count: 5,
        is_liked: true,
      })

      // Switching newsId resets the baseline without overwriting the target article cache.
      rerender({
        newsId: OTHER_NEWS_ID,
        anonymousRead: false,
        initialData: { likes_count: 1, comments_count: 1, is_liked: true },
      })
      expect(result.current.interactions).toMatchObject({
        likes_count: 12,
        comments_count: 6,
        is_liked: false,
      })

      // Switching anonymous mode resets the baseline without overwriting the anonymous cache.
      rerender({
        newsId: OTHER_NEWS_ID,
        anonymousRead: true,
        initialData: { likes_count: 2, comments_count: 3, is_liked: true },
      })
      expect(result.current.interactions).toMatchObject({
        likes_count: 20,
        comments_count: 7,
        is_liked: false,
      })

      // Subsequent seed update in anonymous mode applies counts and forces is_liked false.
      rerender({
        newsId: OTHER_NEWS_ID,
        anonymousRead: true,
        initialData: { likes_count: 25, comments_count: 8, is_liked: true },
      })
      await waitFor(() =>
        expect(result.current.interactions).toMatchObject({
          likes_count: 25,
          comments_count: 8,
          is_liked: false,
        })
      )

      // Flipping is_liked alone in anonymous mode keeps nextIsLiked false and leaves cache alone.
      const setQueryDataSpy = vi.spyOn(client, "setQueryData")
      rerender({
        newsId: OTHER_NEWS_ID,
        anonymousRead: true,
        initialData: { likes_count: 25, comments_count: 8, is_liked: false },
      })
      expect(setQueryDataSpy).not.toHaveBeenCalled()
      expect(result.current.interactions).toMatchObject({
        likes_count: 25,
        comments_count: 8,
        is_liked: false,
      })
      setQueryDataSpy.mockRestore()

      // Partial authenticated seed updates only defined fields; comments_count and is_liked stay intact.
      rerender({
        newsId: OTHER_NEWS_ID,
        anonymousRead: false,
        initialData: { likes_count: 1, comments_count: 1, is_liked: true },
      })
      rerender({
        newsId: OTHER_NEWS_ID,
        anonymousRead: false,
        initialData: { likes_count: 30 },
      })
      await waitFor(() =>
        expect(result.current.interactions).toMatchObject({
          likes_count: 30,
          comments_count: 6,
          is_liked: false,
        })
      )

      // Removing the cached entry while initialData is still passed re-seeds the query on rerender.
      act(() => {
        client.removeQueries({ queryKey: interactionKey(OTHER_NEWS_ID) })
      })
      rerender({
        newsId: OTHER_NEWS_ID,
        anonymousRead: false,
        initialData: { comments_count: 11 },
      })
      await waitFor(() =>
        expect(result.current.interactions).toMatchObject({
          likes_count: 0,
          comments_count: 11,
          is_liked: false,
        })
      )
      expect(get).not.toHaveBeenCalled()
    } finally {
      unmount()
      client.clear()
    }
  })

  it("defers initialData seed updates while likes or comments are pending and applies once settled", async () => {
    const likeGate = deferred<AxiosResponse<{ is_liked: boolean }>>()
    const commentGate = deferred<AxiosResponse<NewsComment>>()
    vi.spyOn(api, "post").mockImplementation((url) =>
      url.endsWith("/like") ? likeGate.promise : commentGate.promise
    )
    const { client, wrapper } = createWrapper()
    const { result, rerender, unmount } = renderHook(
      ({
        initialData,
      }: {
        initialData: { likes_count?: number; comments_count?: number; is_liked?: boolean }
      }) =>
        useNewsInteraction(NEWS_ID, {
          initialData,
          loadComments: false,
        }),
      {
        initialProps: {
          initialData: { likes_count: 5, comments_count: 2, is_liked: false },
        },
        wrapper,
      }
    )
    try {
      let pendingLike!: Promise<boolean | undefined>
      act(() => {
        pendingLike = result.current.toggleLikeAsync()
      })
      await waitFor(() => expect(result.current.interactions?.is_liked).toBe(true))

      rerender({ initialData: { likes_count: 9, comments_count: 2, is_liked: false } })
      expect(result.current.interactions).toMatchObject({
        likes_count: 6,
        comments_count: 2,
        is_liked: true,
      })

      await act(async () => {
        likeGate.resolve(okResponse({ is_liked: true }))
        await pendingLike
      })

      // Only comments_count changes after the like settles; likes_count stays at 6.
      let pendingComment!: Promise<NewsComment>
      act(() => {
        pendingComment = result.current.addComment("Hold seed")
      })
      await waitFor(() => expect(result.current.interactions?.comments_count).toBe(3))

      rerender({ initialData: { likes_count: 9, comments_count: 10, is_liked: false } })
      expect(result.current.interactions).toMatchObject({
        likes_count: 6,
        comments_count: 3,
        is_liked: true,
      })

      await act(async () => {
        commentGate.resolve(okResponse(makeComment(50, "Hold seed")))
        await pendingComment
      })

      // After pendingComments is replaced with a fresh page (none pending), seed updates apply.
      act(() => {
        client.setQueryData<InfiniteData<NewsInteractions, unknown>>(interactionKey(NEWS_ID), {
          pages: [{ likes_count: 6, comments_count: 3, is_liked: true, comments: [] }],
          pageParams: [{ cursor: "start", requiresCursor: false }],
        })
      })
      rerender({ initialData: { likes_count: 15, comments_count: 4, is_liked: false } })
      await waitFor(() =>
        expect(result.current.interactions).toMatchObject({
          likes_count: 15,
          comments_count: 4,
          is_liked: false,
        })
      )
    } finally {
      likeGate.resolve(okResponse({ is_liked: true }))
      commentGate.resolve(okResponse(makeComment(50, "Hold seed")))
      unmount()
      client.clear()
    }
  })

  it("resets the seed baseline when loadComments changes from false to true and back", async () => {
    vi.spyOn(api, "get").mockResolvedValue(
      okResponse<NewsInteractions>({
        likes_count: 4,
        is_liked: false,
        comments: [],
        comments_count: 1,
      })
    )
    const { client, wrapper } = createWrapper()
    const { result, rerender, unmount } = renderHook(
      ({ loadComments }) =>
        useNewsInteraction(NEWS_ID, {
          initialData: { likes_count: 5, comments_count: 2, is_liked: false },
          loadComments,
        }),
      {
        initialProps: { loadComments: false },
        wrapper,
      }
    )
    try {
      rerender({ loadComments: true })
      await waitFor(() => expect(result.current.commentsStatus).toBe("ready"))
      expect(result.current.interactions).toMatchObject({
        likes_count: 4,
        comments_count: 1,
        is_liked: false,
      })

      rerender({ loadComments: false })
      expect(result.current.interactions).toMatchObject({
        likes_count: 4,
        comments_count: 1,
        is_liked: false,
      })
    } finally {
      unmount()
      client.clear()
    }
  })

  it("sends Accept-Language on authenticated interaction reads when language is supplied", async () => {
    const langNewsId = "00000000-0000-4000-8000-000000000011"
    const get = vi.spyOn(api, "get").mockResolvedValue(
      okResponse<NewsInteractions>({
        likes_count: 0,
        is_liked: false,
        comments: [],
        comments_count: 0,
      })
    )
    const { client, wrapper } = createWrapper()
    const { result, unmount } = renderHook(
      () => useNewsInteraction(langNewsId, { language: "en" }),
      { wrapper }
    )
    try {
      await waitFor(() => expect(result.current.commentsStatus).toBe("ready"))
      expect(get).toHaveBeenCalledOnce()
      const config = get.mock.calls[0]?.[1] as AxiosRequestConfig | undefined
      expect(config?.headers).toEqual({ "Accept-Language": "en" })
    } finally {
      unmount()
      client.clear()
    }
  })

  it("merges Accept-Language and Cache-Control headers after an own write", async () => {
    const writtenNewsId = "00000000-0000-4000-8000-000000000012"
    const get = vi.spyOn(api, "get").mockResolvedValue(
      okResponse<NewsInteractions>({
        likes_count: 1,
        is_liked: false,
        comments: [],
        comments_count: 0,
      })
    )
    vi.spyOn(api, "post").mockResolvedValueOnce(okResponse({ is_liked: true }))
    const { client, wrapper } = createWrapper()
    const { result, unmount } = renderHook(
      () => useNewsInteraction(writtenNewsId, { language: "ru" }),
      { wrapper }
    )
    try {
      await waitFor(() => expect(result.current.commentsStatus).toBe("ready"))
      await act(async () => {
        await result.current.toggleLikeAsync()
      })
      await waitFor(() => expect(get).toHaveBeenCalledTimes(2))
      const secondConfig = get.mock.calls[1]?.[1] as AxiosRequestConfig | undefined
      expect(secondConfig?.headers).toEqual({
        "Accept-Language": "ru",
        "Cache-Control": "no-store",
      })
    } finally {
      unmount()
      client.clear()
    }
  })

  it("omits headers when neither language nor an own write is present", async () => {
    const bareNewsId = "00000000-0000-4000-8000-000000000013"
    const get = vi.spyOn(api, "get").mockResolvedValue(
      okResponse<NewsInteractions>({
        likes_count: 0,
        is_liked: false,
        comments: [],
        comments_count: 0,
      })
    )
    const { client, wrapper } = createWrapper()
    const { result, unmount } = renderHook(() => useNewsInteraction(bareNewsId), { wrapper })
    try {
      await waitFor(() => expect(result.current.commentsStatus).toBe("ready"))
      expect(get).toHaveBeenCalledOnce()
      const config = get.mock.calls[0]?.[1] as AxiosRequestConfig | undefined
      expect(config?.headers).toBeUndefined()
    } finally {
      unmount()
      client.clear()
    }
  })

  it("omits Accept-Language when language is whitespace-only", async () => {
    const blankLangNewsId = "00000000-0000-4000-8000-000000000014"
    const get = vi.spyOn(api, "get").mockResolvedValue(
      okResponse<NewsInteractions>({
        likes_count: 0,
        is_liked: false,
        comments: [],
        comments_count: 0,
      })
    )
    const { client, wrapper } = createWrapper()
    const { result, unmount } = renderHook(
      () => useNewsInteraction(blankLangNewsId, { language: "   " }),
      { wrapper }
    )
    try {
      await waitFor(() => expect(result.current.commentsStatus).toBe("ready"))
      expect(get).toHaveBeenCalledOnce()
      const config = get.mock.calls[0]?.[1] as AxiosRequestConfig | undefined
      expect(config?.headers).toBeUndefined()
    } finally {
      unmount()
      client.clear()
    }
  })

  it.each(["like", "edit", "delete"] as const)(
    "keeps the successor session's no-store header when a stale %s resolves later",
    async (operation) => {
      const sharedNewsId = `00000000-0000-4000-8000-00000000002${operation === "like" ? "1" : operation === "edit" ? "2" : "3"}`
      const comment = makeComment(1, "Shared")
      const get = vi.spyOn(api, "get").mockResolvedValue(
        okResponse<NewsInteractions>({
          likes_count: 1,
          is_liked: false,
          comments: [comment],
          comments_count: 1,
        })
      )
      const staleGate = deferred<AxiosResponse<{ is_liked: boolean }>>()
      const post = vi.spyOn(api, "post")
      const patch = vi.spyOn(api, "patch")
      const del = vi.spyOn(api, "delete")

      if (operation === "like") post.mockReturnValueOnce(staleGate.promise)
      if (operation === "edit") patch.mockReturnValueOnce(staleGate.promise)
      if (operation === "delete") del.mockReturnValueOnce(staleGate.promise)

      const { client, wrapper } = createWrapper()
      const { result, unmount } = renderHook(
        () => useNewsInteraction(sharedNewsId, { language: "en" }),
        { wrapper }
      )
      try {
        await waitFor(() => expect(result.current.commentsStatus).toBe("ready"))

        let stalePromise!: Promise<unknown>
        act(() => {
          if (operation === "like") stalePromise = result.current.toggleLikeAsync()
          if (operation === "edit")
            stalePromise = result.current.updateCommentAsync(comment.id, "Old edit")
          if (operation === "delete") stalePromise = result.current.deleteCommentAsync(comment.id)
        })
        const activeSpy = operation === "like" ? post : operation === "edit" ? patch : del
        await waitFor(() => expect(activeSpy).toHaveBeenCalledTimes(1))

        // Switch to another session and confirm a fresh write for the same article.
        act(() => {
          invalidateSessionEpoch()
          const successor = makeUser(OTHER_USER_ID, "Successor")
          authFixture.user = successor
          useAuthStore.setState({ user: successor, loading: false })
        })
        post.mockResolvedValueOnce(okResponse({ is_liked: true }))
        await act(async () => {
          await result.current.toggleLikeAsync()
        })

        // Late resolution of Account A's request must not clobber Account B's ownWrites entry.
        await act(async () => {
          staleGate.resolve(okResponse({ is_liked: false }))
          await stalePromise
        })

        const callsBefore = get.mock.calls.length
        await act(async () => {
          await client.refetchQueries({ queryKey: interactionKey(sharedNewsId) })
        })
        await waitFor(() => expect(get.mock.calls.length).toBeGreaterThan(callsBefore))
        const latestConfig = get.mock.calls.at(-1)?.[1] as AxiosRequestConfig | undefined
        expect(latestConfig?.headers).toEqual({
          "Accept-Language": "en",
          "Cache-Control": "no-store",
        })
      } finally {
        staleGate.resolve(okResponse({ is_liked: false }))
        unmount()
        client.clear()
      }
    }
  )

  it.each(["rejected", "succeeded"] as const)(
    "clears pendingComments after a %s comment so feed summary refreshes resume",
    async (outcome) => {
      const commentNewsId =
        outcome === "rejected"
          ? "00000000-0000-4000-8000-000000000031"
          : "00000000-0000-4000-8000-000000000032"
      const post = vi.spyOn(api, "post")
      const failure = new Error("Comment failed")
      if (outcome === "rejected") {
        post.mockRejectedValueOnce(failure)
      } else {
        post.mockResolvedValueOnce(okResponse(makeComment(77, "Saved note")))
      }
      const { client, wrapper } = createWrapper()
      const { result, rerender, unmount } = renderHook(
        ({
          initialData,
        }: {
          initialData: { likes_count: number; comments_count: number; is_liked: boolean }
        }) =>
          useNewsInteraction(commentNewsId, {
            initialData,
            loadComments: false,
          }),
        {
          initialProps: {
            initialData: { likes_count: 5, comments_count: 2, is_liked: false },
          },
          wrapper,
        }
      )
      try {
        let settled: unknown
        await act(async () => {
          settled = await result.current.addComment("Note").catch((error: unknown) => error)
        })
        if (outcome === "rejected") {
          expect(settled).toBe(failure)
        } else {
          expect(settled).toMatchObject({ content: "Saved note" })
        }

        const pageAfter = client.getQueryData<
          InfiniteData<NewsInteractions & { pendingComments?: string[] }, unknown>
        >(interactionKey(commentNewsId))?.pages[0]
        expect(pageAfter?.pendingComments ?? []).toEqual([])

        rerender({
          initialData: { likes_count: 12, comments_count: 7, is_liked: true },
        })
        await waitFor(() =>
          expect(result.current.interactions).toMatchObject({
            likes_count: 12,
            comments_count: 7,
            is_liked: true,
          })
        )
      } finally {
        unmount()
        client.clear()
      }
    }
  )
})

describe("useNewsInteraction — optimistic mutations and query scoping", () => {
  it("appends an optimistic comment only to the last page while POST is still pending", async () => {
    const firstPage = Array.from({ length: NEWS_COMMENTS_PAGE_SIZE }, (_, idx) => makeComment(idx))
    const secondPage = [
      makeComment(NEWS_COMMENTS_PAGE_SIZE),
      makeComment(NEWS_COMMENTS_PAGE_SIZE + 1),
    ]
    const total = firstPage.length + secondPage.length

    vi.spyOn(api, "get").mockImplementation(async (_url, config?: AxiosRequestConfig) => {
      const params = config?.params as { offset?: number } | undefined
      const isSecond = params?.offset === NEWS_COMMENTS_PAGE_SIZE
      return okResponse<NewsInteractions>({
        likes_count: 0,
        is_liked: false,
        comments: isSecond ? secondPage : firstPage,
        comments_count: total,
      })
    })
    const postGate = deferred<AxiosResponse<NewsComment>>()
    const post = vi.spyOn(api, "post").mockReturnValueOnce(postGate.promise)

    const { client, wrapper } = createWrapper()
    const { result, unmount } = renderHook(() => useNewsInteraction(NEWS_ID), { wrapper })
    try {
      await waitFor(() =>
        expect(result.current.interactions?.comments).toHaveLength(NEWS_COMMENTS_PAGE_SIZE)
      )
      act(() => {
        result.current.loadMoreComments()
      })
      await waitFor(() => expect(result.current.interactions?.comments).toHaveLength(total))

      let createdPromise!: Promise<unknown>
      act(() => {
        createdPromise = result.current.addComment("Pending single copy")
      })
      await waitFor(() => expect(post).toHaveBeenCalledOnce())

      const pendingComments = result.current.interactions?.comments ?? []
      expect(pendingComments).toHaveLength(total + 1)
      expect(
        pendingComments.filter((comment) => comment.content === "Pending single copy")
      ).toHaveLength(1)
      expect(pendingComments.at(-1)?.content).toBe("Pending single copy")

      await act(async () => {
        postGate.resolve(okResponse(makeComment(999, "Pending single copy")))
        await createdPromise
      })
    } finally {
      postGate.resolve(okResponse(makeComment(999, "Pending single copy")))
      unmount()
      client.clear()
    }
  })

  it("updates only the matching comment optimistically while PATCH is still pending", async () => {
    const first = makeComment(1, "First original")
    const second = makeComment(2, "Second untouched")
    const initial: NewsInteractions = {
      likes_count: 0,
      is_liked: false,
      comments: [first, second],
      comments_count: 2,
    }
    const authoritative: NewsInteractions = {
      ...initial,
      comments: [{ ...first, content: "Server canonical" }, second],
    }

    let getCalls = 0
    vi.spyOn(api, "get").mockImplementation(async () => {
      getCalls += 1
      return okResponse(getCalls === 1 ? initial : authoritative)
    })
    const patchGate = deferred<AxiosResponse<{ id: string; content: string }>>()
    const patch = vi.spyOn(api, "patch").mockReturnValueOnce(patchGate.promise)

    const { client, wrapper } = createWrapper()
    const { result, unmount } = renderHook(() => useNewsInteraction(NEWS_ID), { wrapper })
    try {
      await waitFor(() => expect(result.current.interactions?.comments).toHaveLength(2))

      let editPromise!: Promise<unknown>
      act(() => {
        editPromise = result.current.updateCommentAsync(first.id, "Optimistic edit")
      })
      await waitFor(() => expect(patch).toHaveBeenCalledOnce())

      expect(client.isMutating()).toBe(1)
      expect(result.current.interactions?.comments).toEqual([
        { ...first, content: "Optimistic edit" },
        second,
      ])

      await act(async () => {
        patchGate.resolve(okResponse({ id: first.id, content: "Server canonical" }))
        await editPromise
      })

      await waitFor(() =>
        expect(result.current.interactions?.comments[0]?.content).toBe("Server canonical")
      )
    } finally {
      patchGate.resolve(okResponse({ id: first.id, content: "Server canonical" }))
      unmount()
      client.clear()
    }
  })

  it("does not overwrite a successor session's matching comment when session changes during updateComment cancellation", async () => {
    const sharedComment = makeComment(1, "Previous user text")
    const initial: NewsInteractions = {
      likes_count: 0,
      is_liked: false,
      comments: [sharedComment],
      comments_count: 1,
    }
    const successorPage: NewsInteractions = {
      likes_count: 5,
      is_liked: true,
      comments: [{ ...sharedComment, content: "Successor user text" }],
      comments_count: 1,
    }

    vi.spyOn(api, "get").mockResolvedValue(okResponse(initial))
    const patch = vi.spyOn(api, "patch")
    const { client, wrapper } = createWrapper()
    const { result, unmount } = renderHook(() => useNewsInteraction(NEWS_ID), { wrapper })
    const cancelGate = deferred<void>()
    try {
      await waitFor(() => expect(result.current.commentsStatus).toBe("ready"))

      const cancelSpy = vi.spyOn(client, "cancelQueries").mockReturnValueOnce(cancelGate.promise)
      let pendingUpdate!: Promise<unknown>
      act(() => {
        pendingUpdate = result.current.updateCommentAsync(sharedComment.id, "Stale overwrite")
      })
      await waitFor(() => expect(cancelSpy).toHaveBeenCalledOnce())

      act(() => {
        invalidateSessionEpoch()
        const successor = makeUser(OTHER_USER_ID, "Successor")
        authFixture.user = successor
        useAuthStore.setState({ user: successor, loading: false })
        client.setQueryData<InfiniteData<NewsInteractions, number>>(interactionKey(NEWS_ID), {
          pages: [successorPage],
          pageParams: [0],
        })
      })

      const rejection = expect(pendingUpdate).rejects.toThrow("News interaction session changed")
      await act(async () => {
        cancelGate.resolve()
        await rejection
      })

      expect(patch).not.toHaveBeenCalled()
      const cached = client.getQueryData<InfiniteData<NewsInteractions, number>>(
        interactionKey(NEWS_ID)
      )
      expect(cached?.pages[0]?.comments[0]?.content).toBe("Successor user text")
    } finally {
      cancelGate.resolve()
      unmount()
      client.clear()
    }
  })

  it("decrements comments_count optimistically while DELETE is still pending", async () => {
    const first = makeComment(1, "To delete")
    const second = makeComment(2, "Remaining")
    const initial: NewsInteractions = {
      likes_count: 0,
      is_liked: false,
      comments: [first, second],
      comments_count: 2,
    }
    vi.spyOn(api, "get").mockResolvedValue(okResponse(initial))
    const deleteGate = deferred<AxiosResponse<null>>()
    const del = vi.spyOn(api, "delete").mockReturnValueOnce(deleteGate.promise)

    const { client, wrapper } = createWrapper()
    const { result, unmount } = renderHook(() => useNewsInteraction(NEWS_ID), { wrapper })
    try {
      await waitFor(() => expect(result.current.interactions?.comments).toHaveLength(2))

      let deletePromise!: Promise<unknown>
      act(() => {
        deletePromise = result.current.deleteCommentAsync(first.id)
      })
      await waitFor(() => expect(del).toHaveBeenCalledOnce())

      expect(client.isMutating()).toBe(1)
      expect(result.current.interactions?.comments).toEqual([second])
      expect(result.current.interactions?.comments_count).toBe(1)

      await act(async () => {
        deleteGate.resolve(okResponse(null))
        await deletePromise
      })
    } finally {
      deleteGate.resolve(okResponse(null))
      unmount()
      client.clear()
    }
  })

  it.each(["like", "edit", "delete"] as const)(
    "keeps another news item's fetch running during %s query cancellation",
    async (operation) => {
      const existing = makeComment(1, "Original")
      const currentData: NewsInteractions = {
        likes_count: 1,
        is_liked: false,
        comments: [existing],
        comments_count: 1,
      }
      const otherData: NewsInteractions = {
        likes_count: 7,
        is_liked: false,
        comments: [],
        comments_count: 0,
      }
      const otherGetGate = deferred<AxiosResponse<NewsInteractions>>()
      let otherSignal: AbortSignal | undefined
      vi.spyOn(api, "get").mockImplementation((url, config?: AxiosRequestConfig) => {
        if (url === `/news/${OTHER_NEWS_ID}/interactions`) {
          otherSignal = config?.signal as AbortSignal | undefined
          return otherGetGate.promise
        }
        return Promise.resolve(okResponse(currentData))
      })

      const mutationGate = deferred<AxiosResponse<unknown>>()
      const post = vi.spyOn(api, "post").mockReturnValue(mutationGate.promise)
      const patch = vi.spyOn(api, "patch").mockReturnValue(mutationGate.promise)
      const del = vi.spyOn(api, "delete").mockReturnValue(mutationGate.promise)

      const { client, wrapper } = createWrapper()
      const { result, unmount } = renderHook(
        () => ({
          current: useNewsInteraction(NEWS_ID),
          other: useNewsInteraction(OTHER_NEWS_ID),
        }),
        { wrapper }
      )
      try {
        await waitFor(() => expect(result.current.current.commentsStatus).toBe("ready"))
        expect(result.current.other.commentsStatus).toBe("loading")

        act(() => {
          if (operation === "like")
            void result.current.current.toggleLikeAsync().catch(() => undefined)
          if (operation === "edit")
            void result.current.current
              .updateCommentAsync(existing.id, "Updated")
              .catch(() => undefined)
          if (operation === "delete")
            void result.current.current.deleteCommentAsync(existing.id).catch(() => undefined)
        })

        const activeSpy = operation === "like" ? post : operation === "edit" ? patch : del
        await waitFor(() => expect(activeSpy).toHaveBeenCalledOnce())
        expect(otherSignal?.aborted).toBe(false)
        expect(result.current.other.commentsStatus).toBe("loading")

        await act(async () => {
          otherGetGate.resolve(okResponse(otherData))
          await otherGetGate.promise
        })
        await waitFor(() => expect(result.current.other.commentsStatus).toBe("ready"))
        expect(result.current.other.interactions).toEqual(otherData)
      } finally {
        mutationGate.resolve(okResponse({}))
        otherGetGate.resolve(okResponse(otherData))
        unmount()
        client.clear()
      }
    }
  )

  it.each(["like", "comment", "edit", "delete"] as const)(
    "invalidates only the mutated news item's query after %s settles",
    async (operation) => {
      const existing = makeComment(1, "Original")
      const initialCurrent: NewsInteractions = {
        likes_count: 1,
        is_liked: false,
        comments: [existing],
        comments_count: 1,
      }
      const authoritativeCurrent: NewsInteractions = {
        likes_count: 99,
        is_liked: true,
        comments: [existing],
        comments_count: 1,
      }
      const initialOther: NewsInteractions = {
        likes_count: 4,
        is_liked: false,
        comments: [],
        comments_count: 0,
      }

      let currentGets = 0
      let otherGets = 0
      vi.spyOn(api, "get").mockImplementation(async (url) => {
        if (url === `/news/${OTHER_NEWS_ID}/interactions`) {
          otherGets += 1
          return okResponse(initialOther)
        }
        currentGets += 1
        return okResponse(currentGets === 1 ? initialCurrent : authoritativeCurrent)
      })
      vi.spyOn(api, "post").mockResolvedValue(okResponse(makeComment(2, "Created")))
      vi.spyOn(api, "patch").mockResolvedValue(okResponse({ id: existing.id, content: "Edited" }))
      vi.spyOn(api, "delete").mockResolvedValue(okResponse(null))

      const { client, wrapper } = createWrapper()
      const { result, unmount } = renderHook(
        () => ({
          current: useNewsInteraction(NEWS_ID),
          other: useNewsInteraction(OTHER_NEWS_ID),
        }),
        { wrapper }
      )
      try {
        await waitFor(() => {
          expect(result.current.current.commentsStatus).toBe("ready")
          expect(result.current.other.commentsStatus).toBe("ready")
        })
        expect(currentGets).toBe(1)
        expect(otherGets).toBe(1)

        await act(async () => {
          if (operation === "like") await result.current.current.toggleLikeAsync()
          if (operation === "comment") await result.current.current.addComment("Created")
          if (operation === "edit")
            await result.current.current.updateCommentAsync(existing.id, "Edited")
          if (operation === "delete") await result.current.current.deleteCommentAsync(existing.id)
        })

        await waitFor(() => expect(result.current.current.interactions?.likes_count).toBe(99))
        expect(currentGets).toBe(2)
        expect(otherGets).toBe(1)
        expect(client.getQueryState(interactionKey(OTHER_NEWS_ID))?.isInvalidated).toBe(false)
      } finally {
        unmount()
        client.clear()
      }
    }
  )

  it.each(["like", "comment", "edit", "delete"] as const)(
    "skips query invalidation when %s settles after the session has changed",
    async (operation) => {
      const existing = makeComment(1, "Original")
      const initial: NewsInteractions = {
        likes_count: 1,
        is_liked: false,
        comments: [existing],
        comments_count: 1,
      }
      let getCount = 0
      vi.spyOn(api, "get").mockImplementation(async () => {
        getCount += 1
        return okResponse(initial)
      })

      const mutationGate = deferred<AxiosResponse<unknown>>()
      const post = vi.spyOn(api, "post").mockReturnValueOnce(mutationGate.promise)
      const patch = vi.spyOn(api, "patch").mockReturnValueOnce(mutationGate.promise)
      const del = vi.spyOn(api, "delete").mockReturnValueOnce(mutationGate.promise)

      const { client, wrapper } = createWrapper()
      const { result, unmount } = renderHook(() => useNewsInteraction(NEWS_ID), { wrapper })
      try {
        await waitFor(() => expect(result.current.commentsStatus).toBe("ready"))
        expect(getCount).toBe(1)

        let pending!: Promise<unknown>
        act(() => {
          if (operation === "like") pending = result.current.toggleLikeAsync()
          if (operation === "comment") pending = result.current.addComment("Draft")
          if (operation === "edit")
            pending = result.current.updateCommentAsync(existing.id, "Edited")
          if (operation === "delete") pending = result.current.deleteCommentAsync(existing.id)
        })

        const activeSpy = operation === "edit" ? patch : operation === "delete" ? del : post
        await waitFor(() => expect(activeSpy).toHaveBeenCalledOnce())

        act(() => {
          invalidateSessionEpoch()
          const nextUser = makeUser(OTHER_USER_ID, "Other User")
          authFixture.user = nextUser
          useAuthStore.setState({ user: nextUser, loading: false })
        })

        await act(async () => {
          mutationGate.resolve(okResponse({ id: existing.id, content: "Edited" }))
          await pending
        })
        await waitFor(() => expect(client.isMutating()).toBe(0))

        expect(getCount).toBe(1)
        expect(client.getQueryState(interactionKey(NEWS_ID))?.isInvalidated).toBe(false)
      } finally {
        mutationGate.resolve(okResponse({}))
        unmount()
        client.clear()
      }
    }
  )

  it("keeps the polling cadence uninterrupted when loadComments changes from omitted to explicit true", async () => {
    vi.useFakeTimers()
    const initial: NewsInteractions = {
      likes_count: 2,
      is_liked: false,
      comments: [makeComment(1)],
      comments_count: 1,
    }
    const get = vi.spyOn(api, "get").mockResolvedValue(okResponse(initial))
    const client = new QueryClient({
      defaultOptions: { queries: { refetchInterval: 1000 } },
    })
    const wrapper = ({ children }: PropsWithChildren) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    )

    const { rerender, unmount } = renderHook(
      ({ loadComments }: { loadComments?: boolean }) =>
        useNewsInteraction(NEWS_ID, loadComments === undefined ? {} : { loadComments }),
      {
        initialProps: { loadComments: undefined as boolean | undefined },
        wrapper,
      }
    )

    try {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0)
      })
      expect(get).toHaveBeenCalledTimes(1)

      await act(async () => {
        await vi.advanceTimersByTimeAsync(500)
      })
      rerender({ loadComments: true })

      await act(async () => {
        await vi.advanceTimersByTimeAsync(500)
      })
      expect(get).toHaveBeenCalledTimes(2)
    } finally {
      unmount()
      client.clear()
    }
  })

  it("reconciles like state from the server response when loadComments is false", async () => {
    const get = vi.spyOn(api, "get")
    const post = vi.spyOn(api, "post").mockResolvedValueOnce(okResponse({ is_liked: false }))
    const { client, wrapper } = createWrapper()
    const { result, unmount } = renderHook(
      () =>
        useNewsInteraction(NEWS_ID, {
          initialData: { likes_count: 5, comments_count: 2, is_liked: false },
          loadComments: false,
        }),
      { wrapper }
    )
    try {
      expect(result.current.interactions).toMatchObject({
        likes_count: 5,
        comments_count: 2,
        is_liked: false,
      })

      await act(async () => {
        await result.current.toggleLikeAsync()
      })

      await waitFor(() =>
        expect(result.current.interactions).toMatchObject({
          is_liked: false,
          likes_count: 5,
          comments_count: 2,
        })
      )
      expect(post).toHaveBeenCalledOnce()
      expect(post).toHaveBeenCalledWith(`/news/${NEWS_ID}/like`)
      expect(get).not.toHaveBeenCalled()
    } finally {
      unmount()
      client.clear()
    }
  })

  it("keeps the optimistic flip when the server response matches or omits is_liked, and keeps other pending likes", async () => {
    const firstGate = deferred<AxiosResponse<{ is_liked: boolean }>>()
    const secondGate = deferred<AxiosResponse<{ is_liked: boolean }>>()
    const post = vi
      .spyOn(api, "post")
      .mockReturnValueOnce(firstGate.promise)
      .mockReturnValueOnce(secondGate.promise)
    const { client, wrapper } = createWrapper()
    const { result, unmount } = renderHook(
      () =>
        useNewsInteraction(NEWS_ID, {
          initialData: { likes_count: 5, comments_count: 2, is_liked: false },
          loadComments: false,
        }),
      { wrapper }
    )
    try {
      let firstLike!: Promise<boolean | undefined>
      let secondLike!: Promise<boolean | undefined>
      act(() => {
        firstLike = result.current.toggleLikeAsync()
      })
      await waitFor(() => expect(post).toHaveBeenCalledTimes(1))
      act(() => {
        secondLike = result.current.toggleLikeAsync()
      })
      await waitFor(() => expect(post).toHaveBeenCalledTimes(2))

      // Two flips ran (false -> true -> false); resolving the first as true while
      // the second is still in flight keeps the optimistic second tap and removes
      // only the first pending id.
      await act(async () => {
        firstGate.resolve(okResponse({ is_liked: true }))
        await firstLike
      })
      expect(result.current.interactions).toMatchObject({
        is_liked: false,
        likes_count: 5,
        comments_count: 2,
      })
      const afterFirst = client.getQueryData<
        InfiniteData<NewsInteractions & { pendingLikes?: string[] }, unknown>
      >(interactionKey(NEWS_ID))
      expect(afterFirst?.pages[0]?.pendingLikes).toHaveLength(1)

      await act(async () => {
        secondGate.resolve(undefined as never)
        await secondLike
      })
      await waitFor(() =>
        expect(result.current.interactions).toMatchObject({
          is_liked: false,
          likes_count: 5,
          comments_count: 2,
        })
      )
      const afterSecond = client.getQueryData<
        InfiniteData<NewsInteractions & { pendingLikes?: string[] }, unknown>
      >(interactionKey(NEWS_ID))
      expect(afterSecond?.pages[0]?.pendingLikes).toEqual([])

      post.mockResolvedValueOnce({} as AxiosResponse)
      await act(async () => {
        await result.current.toggleLikeAsync()
      })
      await waitFor(() =>
        expect(result.current.interactions).toMatchObject({
          is_liked: true,
          likes_count: 6,
          comments_count: 2,
        })
      )
      const afterThird = client.getQueryData<
        InfiniteData<NewsInteractions & { pendingLikes?: string[] }, unknown>
      >(interactionKey(NEWS_ID))
      expect(afterThird?.pages[0]?.pendingLikes).toEqual([])
    } finally {
      firstGate.resolve(okResponse({ is_liked: true }))
      secondGate.resolve(undefined as never)
      unmount()
      client.clear()
    }
  })

  it("keeps the optimistic second tap during a double-tap race and settles at the confirmed first tap when the second fails", async () => {
    const firstGate = deferred<AxiosResponse<{ is_liked: boolean }>>()
    const secondGate = deferred<AxiosResponse<{ is_liked: boolean }>>()
    const post = vi
      .spyOn(api, "post")
      .mockReturnValueOnce(firstGate.promise)
      .mockReturnValueOnce(secondGate.promise)
    const { client, wrapper } = createWrapper()
    const readPendingLikes = () =>
      client.getQueryData<InfiniteData<NewsInteractions & { pendingLikes?: string[] }, unknown>>(
        interactionKey(NEWS_ID)
      )?.pages[0]?.pendingLikes
    const { result, unmount } = renderHook(
      () =>
        useNewsInteraction(NEWS_ID, {
          initialData: { likes_count: 5, comments_count: 2, is_liked: false },
          loadComments: false,
        }),
      { wrapper }
    )
    try {
      let firstLike!: Promise<boolean | undefined>
      let secondOutcome!: Promise<unknown>
      act(() => {
        firstLike = result.current.toggleLikeAsync()
      })
      await waitFor(() => expect(post).toHaveBeenCalledTimes(1))
      await waitFor(() =>
        expect(result.current.interactions).toMatchObject({
          is_liked: true,
          likes_count: 6,
          comments_count: 2,
        })
      )

      act(() => {
        secondOutcome = result.current.toggleLikeAsync().catch((error: unknown) => error)
      })
      await waitFor(() => expect(post).toHaveBeenCalledTimes(2))
      await waitFor(() =>
        expect(result.current.interactions).toMatchObject({
          is_liked: false,
          likes_count: 5,
          comments_count: 2,
        })
      )

      await act(async () => {
        firstGate.resolve(okResponse({ is_liked: true }))
        await firstLike
      })
      expect(result.current.interactions).toMatchObject({
        is_liked: false,
        likes_count: 5,
        comments_count: 2,
      })
      expect(readPendingLikes()).toHaveLength(1)

      const networkError = new Error("Network Error")
      await act(async () => {
        secondGate.reject(networkError)
        expect(await secondOutcome).toBe(networkError)
      })
      await waitFor(() =>
        expect(result.current.interactions).toMatchObject({
          is_liked: true,
          likes_count: 6,
          comments_count: 2,
        })
      )
      expect(readPendingLikes()).toEqual([])
    } finally {
      firstGate.resolve(okResponse({ is_liked: true }))
      secondGate.resolve(okResponse({ is_liked: false }))
      unmount()
      client.clear()
    }
  })

  it.each([
    { label: "a rejected 500 like request", mode: "reject500" as const },
    { label: "a like response omitting is_liked", mode: "omitIsLiked" as const },
  ])("applies refreshed initialData when loadComments is false after $label", async ({ mode }) => {
    const get = vi.spyOn(api, "get")
    const failure =
      mode === "reject500"
        ? new AxiosError(
            "Request failed with status code 500",
            "ERR_BAD_RESPONSE",
            undefined,
            undefined,
            {
              ...okResponse({}),
              status: 500,
              statusText: "Internal Server Error",
            }
          )
        : undefined
    const post = vi.spyOn(api, "post")
    if (failure) {
      post.mockRejectedValueOnce(failure)
    } else {
      post.mockResolvedValueOnce(okResponse({}))
    }
    const { client, wrapper } = createWrapper()
    const { result, rerender, unmount } = renderHook(
      ({
        initialData,
      }: {
        initialData: { likes_count: number; comments_count: number; is_liked: boolean }
      }) =>
        useNewsInteraction(NEWS_ID, {
          initialData,
          loadComments: false,
        }),
      {
        initialProps: {
          initialData: { likes_count: 5, comments_count: 2, is_liked: false },
        },
        wrapper,
      }
    )
    try {
      let outcome: unknown
      await act(async () => {
        outcome = await result.current.toggleLikeAsync().catch((error: unknown) => error)
      })
      if (failure) {
        expect(outcome).toBe(failure)
      } else {
        expect(outcome).toBeUndefined()
      }

      rerender({
        initialData: { likes_count: 15, comments_count: 4, is_liked: true },
      })

      await waitFor(() =>
        expect(result.current.interactions).toMatchObject({
          likes_count: 15,
          comments_count: 4,
          is_liked: true,
        })
      )
      const page = client.getQueryData<
        InfiniteData<NewsInteractions & { pendingLikes?: string[] }, unknown>
      >(interactionKey(NEWS_ID))?.pages[0]
      expect(page?.pendingLikes).toEqual([])
      expect(get).not.toHaveBeenCalled()
    } finally {
      unmount()
      client.clear()
    }
  })

  it("ignores a server like response when the session changed or pendingLikes was already cleared", async () => {
    const clearedGate = deferred<AxiosResponse<{ is_liked: boolean }>>()
    const mismatchIdGate = deferred<AxiosResponse<{ is_liked: boolean }>>()
    const staleGate = deferred<AxiosResponse<{ is_liked: boolean }>>()
    const post = vi
      .spyOn(api, "post")
      .mockReturnValueOnce(clearedGate.promise)
      .mockReturnValueOnce(mismatchIdGate.promise)
      .mockReturnValueOnce(staleGate.promise)
    const { client, wrapper } = createWrapper()
    const { result, unmount } = renderHook(
      () =>
        useNewsInteraction(NEWS_ID, {
          initialData: { likes_count: 5, comments_count: 2, is_liked: false },
          loadComments: false,
        }),
      { wrapper }
    )
    try {
      let clearedLike!: Promise<boolean | undefined>
      act(() => {
        clearedLike = result.current.toggleLikeAsync()
      })
      await waitFor(() => expect(post).toHaveBeenCalledTimes(1))

      // A refetch replacing the page drops pendingLikes before the like response arrives.
      act(() => {
        client.setQueryData<InfiniteData<NewsInteractions, unknown>>(interactionKey(NEWS_ID), {
          pages: [{ likes_count: 10, comments_count: 2, is_liked: true, comments: [] }],
          pageParams: [{ cursor: "start", requiresCursor: false }],
        })
      })
      await act(async () => {
        clearedGate.resolve(okResponse({ is_liked: false }))
        await clearedLike
      })
      await waitFor(() =>
        expect(result.current.interactions).toMatchObject({
          is_liked: true,
          likes_count: 10,
        })
      )

      let otherIdLike!: Promise<boolean | undefined>
      act(() => {
        otherIdLike = result.current.toggleLikeAsync()
      })
      await waitFor(() => expect(post).toHaveBeenCalledTimes(2))

      // A page holding only another pending like id leaves this page untouched.
      act(() => {
        client.setQueryData<InfiniteData<NewsInteractions & { pendingLikes?: string[] }, unknown>>(
          interactionKey(NEWS_ID),
          {
            pages: [
              {
                likes_count: 11,
                comments_count: 2,
                is_liked: false,
                comments: [],
                pendingLikes: ["other-like"],
              },
            ],
            pageParams: [{ cursor: "start", requiresCursor: false }],
          }
        )
      })
      await act(async () => {
        mismatchIdGate.resolve(okResponse({ is_liked: true }))
        await otherIdLike
      })
      await waitFor(() =>
        expect(result.current.interactions).toMatchObject({
          is_liked: false,
          likes_count: 11,
        })
      )
      const afterMismatch = client.getQueryData<
        InfiniteData<NewsInteractions & { pendingLikes?: string[] }, unknown>
      >(interactionKey(NEWS_ID))
      expect(afterMismatch?.pages[0]?.pendingLikes).toEqual(["other-like"])

      let staleLike!: Promise<boolean | undefined>
      act(() => {
        staleLike = result.current.toggleLikeAsync()
      })
      await waitFor(() => expect(post).toHaveBeenCalledTimes(3))

      act(() => {
        invalidateSessionEpoch()
      })
      await act(async () => {
        staleGate.resolve(okResponse({ is_liked: false }))
        await staleLike
      })
      await waitFor(() =>
        expect(result.current.interactions).toMatchObject({
          is_liked: true,
          likes_count: 12,
        })
      )
    } finally {
      clearedGate.resolve(okResponse({ is_liked: false }))
      mismatchIdGate.resolve(okResponse({ is_liked: true }))
      staleGate.resolve(okResponse({ is_liked: false }))
      unmount()
      client.clear()
    }
  })
})

describe("useNewsInteraction — a failed write takes back only its own change", () => {
  const key = interactionKey(NEWS_ID)
  const serverData = (comments: NewsComment[], count = comments.length): NewsInteractions => ({
    likes_count: 3,
    is_liked: false,
    comments,
    comments_count: count,
  })

  async function openHook(initial: NewsInteractions) {
    const reads = vi.spyOn(api, "get").mockResolvedValue(okResponse(initial))
    const { client, wrapper } = createWrapper()
    const hook = renderHook(() => useNewsInteraction(NEWS_ID), { wrapper })
    await waitFor(() => expect(hook.result.current.commentsStatus).toBe("ready"))
    // From here on reads stay unanswered unless a test answers one, so whatever
    // is shown after a failed write is what the rollback itself left.
    reads.mockReturnValue(new Promise<never>(() => {}))
    return {
      ...hook,
      client,
      reads,
      texts: () => hook.result.current.interactions?.comments.map((comment) => comment.content),
      count: () => hook.result.current.interactions?.comments_count,
      async refetch(data: NewsInteractions) {
        reads.mockResolvedValueOnce(okResponse(data))
        await act(() => client.refetchQueries({ queryKey: key }))
      },
      close() {
        hook.unmount()
        client.clear()
      },
    }
  }

  // Starts a write and returns how to fail it; the request stays pending until then.
  async function startWrite(method: "post" | "patch" | "delete", start: () => Promise<unknown>) {
    const response = deferred<AxiosResponse>()
    const request = vi.spyOn(api, method).mockReturnValueOnce(response.promise)
    const sent = request.mock.calls.length
    let outcome!: Promise<unknown>
    await act(async () => {
      outcome = start().catch((error: unknown) => error)
    })
    await waitFor(() => expect(request.mock.calls.length).toBe(sent + 1))
    return async () => {
      const failure = new Error("Rejected")
      await act(async () => {
        response.reject(failure)
        expect(await outcome).toBe(failure)
        await new Promise((resolve) => setTimeout(resolve, 0))
      })
    }
  }

  it("removes only the failed post while another one is still pending", async () => {
    const view = await openHook(serverData([makeComment(1)]))
    try {
      const failFirst = await startWrite("post", () => view.result.current.addComment("first"))
      await startWrite("post", () => view.result.current.addComment("second"))
      await waitFor(() => expect(view.texts()).toEqual(["Comment 1", "first", "second"]))
      expect(view.count()).toBe(3)

      await failFirst()
      await waitFor(() => expect(view.texts()).toEqual(["Comment 1", "second"]))
      expect(view.count()).toBe(2)
    } finally {
      view.close()
    }
  })

  it("leaves fresh server data alone when the post it replaced fails", async () => {
    const view = await openHook(serverData([makeComment(1)]))
    try {
      const fail = await startWrite("post", () => view.result.current.addComment("draft"))
      await waitFor(() => expect(view.texts()).toEqual(["Comment 1", "draft"]))
      await view.refetch(serverData([makeComment(1), makeComment(2)]))
      // Still being sent, so it stays below the fresh pages, outside their count.
      await waitFor(() => expect(view.texts()).toEqual(["Comment 1", "Comment 2", "draft"]))

      await fail()
      expect(view.texts()).toEqual(["Comment 1", "Comment 2"])
      expect(view.count()).toBe(2)
    } finally {
      view.close()
    }
  })

  it("puts a comment whose deletion failed back in the server's order", async () => {
    // Listed oldest first; the ids run the other way, so only time gives this order.
    const at = (second: number, id: number) => ({
      ...makeComment(id),
      created_at: `2026-08-09T12:00:0${second}Z`,
    })
    const comments = [at(1, 9), at(2, 5), at(3, 1)]
    const view = await openHook(serverData(comments, 7))
    try {
      const fail = await startWrite("delete", () =>
        view.result.current.deleteCommentAsync(comments[1]!.id)
      )
      await waitFor(() => expect(view.texts()).toEqual(["Comment 9", "Comment 1"]))
      expect(view.count()).toBe(6)

      await fail()
      await waitFor(() => expect(view.texts()).toEqual(["Comment 9", "Comment 5", "Comment 1"]))
      expect(view.count()).toBe(7)
    } finally {
      view.close()
    }
  })

  it("does not add a second copy when a refetch already returned the comment", async () => {
    const initial = serverData([makeComment(1), makeComment(2)])
    const view = await openHook(initial)
    try {
      const fail = await startWrite("delete", () =>
        view.result.current.deleteCommentAsync(makeComment(1).id)
      )
      await waitFor(() => expect(view.texts()).toEqual(["Comment 2"]))
      await view.refetch(initial)
      await waitFor(() => expect(view.texts()).toEqual(["Comment 1", "Comment 2"]))

      await fail()
      expect(view.texts()).toEqual(["Comment 1", "Comment 2"])
      expect(view.count()).toBe(2)
    } finally {
      view.close()
    }
  })

  it("keeps the count when the list never held the comment", async () => {
    const view = await openHook(serverData([makeComment(1)], 5))
    try {
      const fail = await startWrite("delete", () =>
        view.result.current.deleteCommentAsync(makeComment(9).id)
      )
      expect(view.count()).toBe(5)

      await fail()
      expect(view.texts()).toEqual(["Comment 1"])
      expect(view.count()).toBe(5)
    } finally {
      view.close()
    }
  })

  it.each(["edit", "like"] as const)(
    "keeps a page loaded during a pending %s when it fails",
    async (write) => {
      // The first comment already says what the draft says: it must not change.
      const initial = serverData([makeComment(1, "draft"), makeComment(2)], 3)
      const view = await openHook(initial)
      try {
        const fail = await startWrite(write === "edit" ? "patch" : "post", () =>
          write === "edit"
            ? view.result.current.updateCommentAsync(makeComment(2).id, "draft")
            : view.result.current.toggleLikeAsync()
        )
        view.reads.mockResolvedValueOnce(okResponse(serverData([makeComment(3)], 3)))
        act(() => view.result.current.loadMoreComments())
        await waitFor(() => expect(view.texts()).toHaveLength(3))

        await fail()
        await waitFor(() =>
          expect(view.result.current.interactions).toEqual(
            serverData([makeComment(1, "draft"), makeComment(2), makeComment(3)], 3)
          )
        )
      } finally {
        view.close()
      }
    }
  )

  // The summary and comments a cache entry would show, whether or not it is on screen.
  const cached = (client: QueryClient, newsId: string) => {
    const pages = client.getQueryData<InfiniteData<NewsInteractions, number>>(
      interactionKey(newsId)
    )!.pages
    const { likes_count, is_liked, comments_count } = pages[0]!
    return {
      likes_count,
      is_liked,
      comments_count,
      comments: pages.flatMap((page) => page.comments),
    }
  }

  // Two articles: each has two comments loaded and one more to ask for.
  async function openArticles() {
    const first = serverData([makeComment(1), makeComment(2)], 3)
    const second = serverData([makeComment(4), makeComment(5)], 3)
    const reads = vi
      .spyOn(api, "get")
      .mockImplementation(async (url) => okResponse(url.includes(OTHER_NEWS_ID) ? second : first))
    const { client, wrapper } = createWrapper()
    const hook = renderHook(({ newsId }) => useNewsInteraction(newsId), {
      wrapper,
      initialProps: { newsId: NEWS_ID },
    })
    await waitFor(() => expect(hook.result.current.commentsStatus).toBe("ready"))
    return {
      ...hook,
      client,
      reads,
      first,
      second,
      async openOther() {
        hook.rerender({ newsId: OTHER_NEWS_ID })
        await waitFor(() => expect(hook.result.current.interactions).toEqual(second))
      },
      close() {
        hook.unmount()
        client.clear()
      },
    }
  }

  it.each(["post", "edit", "delete", "like"] as const)(
    "takes back a failed %s on the article it was sent from, not the one now open",
    async (write) => {
      const view = await openArticles()
      try {
        const hook = () => view.result.current
        const method = write === "edit" ? "patch" : write === "delete" ? "delete" : "post"
        const fail = await startWrite(method, () =>
          write === "post"
            ? hook().addComment("draft")
            : write === "edit"
              ? hook().updateCommentAsync(makeComment(2).id, "draft")
              : write === "delete"
                ? hook().deleteCommentAsync(makeComment(2).id)
                : hook().toggleLikeAsync()
        )
        await view.openOther()

        await fail()
        expect(view.result.current.interactions).toEqual(view.second)
        expect(cached(view.client, OTHER_NEWS_ID)).toEqual(view.second)
        expect(cached(view.client, NEWS_ID)).toEqual(view.first)
        expect(view.client.getQueryState(interactionKey(NEWS_ID))?.isInvalidated).toBe(true)
        expect(view.client.getQueryState(interactionKey(OTHER_NEWS_ID))?.isInvalidated).toBe(false)
      } finally {
        view.close()
      }
    }
  )

  it.each(["left the article", "signed out"] as const)(
    "drops a next page asked for during a refresh when the reader has %s",
    async (leaving) => {
      const view = await openArticles()
      try {
        const refresh = deferred<AxiosResponse<NewsInteractions>>()
        view.reads.mockReturnValueOnce(refresh.promise)
        act(() => {
          void view.client.refetchQueries({ queryKey: interactionKey(NEWS_ID) })
        })
        act(() => view.result.current.loadMoreComments())
        if (leaving === "signed out") act(() => invalidateSessionEpoch())
        else await view.openOther()

        await act(async () => {
          refresh.resolve(okResponse(view.first))
          await new Promise((resolve) => setTimeout(resolve, 0))
        })
        const nextPageReads = view.reads.mock.calls.filter(
          ([, config]) => Number((config?.params as { offset?: number } | undefined)?.offset) > 0
        )
        expect(nextPageReads).toEqual([])
      } finally {
        view.close()
      }
    }
  )

  it("returns to where it started when two pending likes both fail", async () => {
    const view = await openHook(serverData([makeComment(1)]))
    try {
      const failFirst = await startWrite("post", () => view.result.current.toggleLikeAsync())
      const failSecond = await startWrite("post", () => view.result.current.toggleLikeAsync())
      await failFirst()
      await failSecond()

      expect(view.result.current.interactions).toMatchObject({ is_liked: false, likes_count: 3 })
    } finally {
      view.close()
    }
  })

  it("leaves a like the server has confirmed when a later one fails", async () => {
    const view = await openHook(serverData([makeComment(1)]))
    try {
      const first = deferred<AxiosResponse>()
      vi.spyOn(api, "post").mockReturnValueOnce(first.promise)
      let confirmed!: Promise<unknown>
      await act(async () => {
        confirmed = view.result.current.toggleLikeAsync()
      })
      const failSecond = await startWrite("post", () => view.result.current.toggleLikeAsync())
      view.reads.mockResolvedValueOnce(
        okResponse({ ...serverData([makeComment(1)]), is_liked: true, likes_count: 4 })
      )
      await act(async () => {
        first.resolve(okResponse({}))
        await confirmed
      })
      await waitFor(() => expect(view.result.current.interactions?.is_liked).toBe(true))

      await failSecond()
      expect(view.result.current.interactions).toMatchObject({ is_liked: true, likes_count: 4 })
    } finally {
      view.close()
    }
  })

  it("counts a restored comment when the server's lists carry no count", async () => {
    const list = (...comments: NewsComment[]): NewsInteractions => ({
      likes_count: 3,
      is_liked: false,
      comments,
    })
    const view = await openHook(list(makeComment(1), makeComment(2)))
    try {
      const fail = await startWrite("delete", () =>
        view.result.current.deleteCommentAsync(makeComment(2).id)
      )
      await waitFor(() => expect(view.count()).toBe(1))
      // The server did delete it, so a read agrees before the answer is lost.
      await view.refetch(list(makeComment(1)))
      await waitFor(() => expect(view.count()).toBeUndefined())

      await fail()
      await waitFor(() => expect(view.texts()).toEqual(["Comment 1", "Comment 2"]))
      expect(view.count()).toBe(2)
    } finally {
      view.close()
    }
  })

  it("fails a write that cannot be prepared without sending or reading anything", async () => {
    const view = await openHook(serverData([makeComment(1)]))
    try {
      const failure = new Error("No secure random source")
      vi.spyOn(crypto, "randomUUID").mockImplementation(() => {
        throw failure
      })
      const post = vi.spyOn(api, "post")
      const readsSoFar = view.reads.mock.calls.length

      await act(async () => {
        await expect(view.result.current.toggleLikeAsync()).rejects.toBe(failure)
        await new Promise((resolve) => setTimeout(resolve, 0))
      })

      expect(post).not.toHaveBeenCalled()
      expect(view.reads.mock.calls.length).toBe(readsSoFar)
      expect(view.result.current.interactions?.likes_count).toBe(3)
    } finally {
      view.close()
    }
  })

  it("finishes quietly when the cache was cleared during the write", async () => {
    const view = await openHook(serverData([makeComment(1)]))
    try {
      const fail = await startWrite("post", () => view.result.current.addComment("draft"))
      act(() => view.client.removeQueries({ queryKey: key }))

      await fail()
      expect(view.client.getQueryData(key)).toBeUndefined()
    } finally {
      view.close()
    }
  })

  it("reads the list once after a write when no next page is loading", async () => {
    const view = await openHook(serverData([makeComment(1), makeComment(2)], 3))
    try {
      // A next page was asked for earlier and has landed.
      view.reads.mockResolvedValueOnce(okResponse(serverData([makeComment(3)], 3)))
      act(() => view.result.current.loadMoreComments())
      await waitFor(() => expect(view.texts()).toHaveLength(3))
      const readsSoFar = view.reads.mock.calls.length
      view.reads.mockResolvedValue(okResponse(serverData([makeComment(1), makeComment(2)], 3)))

      vi.spyOn(api, "patch").mockResolvedValueOnce(okResponse({}))
      await act(async () => {
        await view.result.current.updateCommentAsync(makeComment(1).id, "edited")
        await new Promise((resolve) => setTimeout(resolve, 0))
      })
      await waitFor(() => expect(view.client.isFetching()).toBe(0))
      // Both loaded pages, once each.
      expect(view.reads.mock.calls.length).toBe(readsSoFar + 2)
    } finally {
      view.close()
    }
  })

  it("leaves running reads alone when the session ended before the write began", async () => {
    const view = await openHook(serverData([makeComment(1)]))
    try {
      const cancel = vi.spyOn(view.client, "cancelQueries")
      const post = vi.spyOn(api, "post")
      // Ends the session after the write is sent and before the hook handles it.
      view.client.getMutationCache().config.onMutate = () => invalidateSessionEpoch()
      let outcome!: Promise<unknown>
      await act(async () => {
        outcome = view.result.current.addComment("draft").catch((error: unknown) => error)
      })

      expect(await outcome).toEqual(new Error("News interaction session changed"))
      expect(cancel).not.toHaveBeenCalled()
      expect(post).not.toHaveBeenCalled()
      expect(view.texts()).toEqual(["Comment 1"])
    } finally {
      view.close()
    }
  })

  it("waits for this article's next page without reading other articles again", async () => {
    const view = await openArticles()
    try {
      await view.openOther()
      view.rerender({ newsId: NEWS_ID })
      await waitFor(() => expect(view.result.current.interactions).toEqual(view.first))
      const otherReads = () =>
        view.reads.mock.calls.filter(([url]) => url.includes(OTHER_NEWS_ID)).length
      const before = otherReads()

      const nextPage = deferred<AxiosResponse<NewsInteractions>>()
      view.reads.mockReturnValueOnce(nextPage.promise)
      act(() => view.result.current.loadMoreComments())
      vi.spyOn(api, "patch").mockResolvedValueOnce(okResponse({}))
      await act(async () => {
        await view.result.current.updateCommentAsync(makeComment(1).id, "edited")
      })
      await act(async () => {
        nextPage.resolve(okResponse(serverData([makeComment(3)], 3)))
        await new Promise((resolve) => setTimeout(resolve, 0))
      })
      await waitFor(() => expect(view.client.isFetching()).toBe(0))

      expect(otherReads()).toBe(before)
    } finally {
      view.close()
    }
  })

  it("leaves the next reader's list alone when the session ends as a deletion starts", async () => {
    const view = await openHook(serverData([makeComment(1)]))
    const cancelGate = deferred<void>()
    try {
      const cancel = vi.spyOn(view.client, "cancelQueries").mockReturnValueOnce(cancelGate.promise)
      const remove = vi.spyOn(api, "delete")
      let outcome!: Promise<unknown>
      act(() => {
        outcome = view.result.current
          .deleteCommentAsync(makeComment(1).id)
          .catch((error: unknown) => error)
      })
      await waitFor(() => expect(cancel).toHaveBeenCalledOnce())
      act(() => {
        invalidateSessionEpoch()
        view.client.setQueryData(key, {
          pages: [serverData([makeComment(1, "Next reader's")])],
          pageParams: [0],
        })
      })
      await act(async () => {
        cancelGate.resolve()
        await outcome
      })

      expect(remove).not.toHaveBeenCalled()
      expect(cached(view.client, NEWS_ID).comments).toEqual([makeComment(1, "Next reader's")])
    } finally {
      cancelGate.resolve()
      view.close()
    }
  })

  // Two comments of five loaded, and a client that retries a failed read once.
  async function openWaiting() {
    const first = serverData([makeComment(1), makeComment(2)], 5)
    const later = serverData([makeComment(3), makeComment(4)], 5)
    const reads = vi.spyOn(api, "get").mockResolvedValue(okResponse(first))
    const client = new QueryClient({
      defaultOptions: { queries: { retry: 1, retryDelay: 0 } },
    })
    const wrapper = ({ children }: PropsWithChildren) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    )
    const hook = renderHook(({ newsId }) => useNewsInteraction(newsId), {
      wrapper,
      initialProps: { newsId: NEWS_ID },
    })
    await waitFor(() => expect(hook.result.current.commentsStatus).toBe("ready"))
    reads.mockImplementation(async (_url, config) =>
      okResponse((config?.params as { offset?: number }).offset ? later : first)
    )
    return {
      ...hook,
      client,
      reads,
      busy: () => hook.result.current.isLoadingMoreComments,
      nextPageReads: () =>
        reads.mock.calls.filter(
          ([, config]) => Number((config?.params as { offset?: number }).offset) > 0
        ).length,
      // A refresh that stays in flight until the test settles it.
      startRefresh() {
        const response = deferred<AxiosResponse<NewsInteractions>>()
        reads.mockReturnValueOnce(response.promise)
        act(() => {
          void client.refetchQueries({ queryKey: key })
        })
        return response
      },
      async turn() {
        await act(() => new Promise((resolve) => setTimeout(resolve, 0)))
      },
      close() {
        onlineManager.setOnline(true)
        hook.unmount()
        client.clear()
      },
    }
  }

  it("asks once for a next page and is busy only until it lands", async () => {
    const view = await openWaiting()
    try {
      const reads = view.reads.mock.calls.length
      act(() => view.result.current.loadMoreComments())
      await waitFor(() => expect(view.result.current.interactions?.comments).toHaveLength(4))
      await waitFor(() => expect(view.busy()).toBe(false))
      expect(view.reads.mock.calls.length).toBe(reads + 1)
    } finally {
      view.close()
    }
  })

  it("does not look busy for a later refresh once the waited page has landed", async () => {
    const view = await openWaiting()
    try {
      const refresh = view.startRefresh()
      act(() => view.result.current.loadMoreComments())
      await waitFor(() => expect(view.busy()).toBe(true))
      await act(async () =>
        refresh.resolve(okResponse(serverData([makeComment(1), makeComment(2)], 5)))
      )
      await waitFor(() => expect(view.nextPageReads()).toBe(1))
      await waitFor(() => expect(view.busy()).toBe(false))

      const later = view.startRefresh()
      await view.turn()
      expect(view.busy()).toBe(false)
      later.resolve(okResponse(serverData([makeComment(1), makeComment(2)], 5)))
    } finally {
      view.close()
    }
  })

  it("does not show another article's button busy while this one waits", async () => {
    const view = await openWaiting()
    try {
      view.startRefresh()
      act(() => view.result.current.loadMoreComments())
      await waitFor(() => expect(view.busy()).toBe(true))

      view.reads.mockReturnValueOnce(new Promise<never>(() => {}))
      view.rerender({ newsId: OTHER_NEWS_ID })
      await view.turn()
      expect(view.busy()).toBe(false)
    } finally {
      view.close()
    }
  })

  it("frees the button when the connection drops, and loads one page for two presses", async () => {
    const view = await openWaiting()
    try {
      const refresh = view.startRefresh()
      act(() => view.result.current.loadMoreComments())
      await waitFor(() => expect(view.busy()).toBe(true))
      // The request fails while offline, so its retry waits for the connection.
      act(() => onlineManager.setOnline(false))
      await act(async () => refresh.reject(new Error("Network Error")))
      await waitFor(() => expect(view.busy()).toBe(false))

      act(() => view.result.current.loadMoreComments())
      await view.turn()
      act(() => onlineManager.setOnline(true))
      await waitFor(() => expect(view.result.current.interactions?.comments).toHaveLength(4))
      await view.turn()
      expect(view.nextPageReads()).toBe(1)
    } finally {
      view.close()
    }
  })

  it("keeps a comment still being sent last, whatever the clocks say", async () => {
    const ahead = { ...makeComment(1), created_at: "2099-01-01T00:00:00Z" }
    const view = await openHook(serverData([ahead]))
    try {
      await startWrite("post", () => view.result.current.addComment("draft"))
      await waitFor(() => expect(view.texts()).toEqual(["Comment 1", "draft"]))
    } finally {
      view.close()
    }
  })

  it("writes nothing for a session that ended before the post was confirmed", async () => {
    const view = await openHook(serverData([makeComment(1)]))
    try {
      const response = deferred<AxiosResponse<NewsComment>>()
      const post = vi.spyOn(api, "post").mockReturnValueOnce(response.promise)
      let outcome!: Promise<unknown>
      await act(async () => {
        outcome = view.result.current.addComment("draft")
      })
      await waitFor(() => expect(post).toHaveBeenCalledOnce())
      act(() => invalidateSessionEpoch())
      await act(async () => {
        response.resolve(okResponse(makeComment(9, "server copy")))
        await outcome
      })

      // The post is left as it was: the server copy was not taken in.
      expect(view.texts()).toEqual(["Comment 1", "draft"])
    } finally {
      view.close()
    }
  })
})
