import { onlineManager, QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query"
import { act, cleanup, renderHook, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { useLayoutEffect, type PropsWithChildren } from "react"
import { createRoot } from "react-dom/client"

import type { NewsItem } from "@/api/news"
import {
  acceptBrowserSessionGeneration,
  getSessionEpoch,
  hasStaleBrowserSessionBinding,
  invalidateSessionEpoch,
  rotateBrowserSession,
} from "@/stores/sessionEpoch"
import { useAuthStore } from "@/stores/useAuthStore"
import { isReleased } from "@/tests/helpers/garbageCollection"
import type { UserState } from "@/types/Auth"
import type { PaginatedResponse } from "@/types/Pagination"

const apiRequests = vi.hoisted(() => ({ news: vi.fn() }))
vi.mock("@/api/generated/sdk.gen", () => ({
  newsListApiV1NewsGet: apiRequests.news,
}))

import {
  anonymousNewsListQueryKey,
  newsDetailQueryOptions,
  newsListQueryKey,
  useAnonymousReadMode,
  useNewsListQuery,
} from "../news"

const generationStorageKey = "ecosystem.session.generation.v1"
const filters = { language: "en", limit: 12 }
const accountAKey = "news:list:account:account-a:en"
const accountBKey = "news:list:account:account-b:en"
const accountAItem = {
  id: "00000000-0000-4000-8000-000000000002",
  title: "Private A",
  content: "Private A article",
  created_at: "2026-01-15T10:00:00.000Z",
  image_url_optimized: null,
  likes_count: 0,
  comments_count: 0,
  is_liked: true,
} as NewsItem
const accountBItem = {
  id: "00000000-0000-4000-8000-000000000003",
  title: "Private B",
  content: "Private B article",
  created_at: "2026-01-15T10:00:00.000Z",
  image_url_optimized: null,
  likes_count: 0,
  comments_count: 0,
  is_liked: false,
} as NewsItem
const publicItem = {
  id: "00000000-0000-4000-8000-000000000001",
  title: "Public",
  content: "Public article",
  created_at: "2026-01-15T10:00:00.000Z",
  image_url_optimized: null,
  likes_count: 0,
  comments_count: 0,
  is_liked: false,
} as NewsItem

const page = <T,>(items: T[]): PaginatedResponse<T> => ({
  items,
  total: items.length,
  limit: 12,
  cursor: null,
  next_cursor: null,
  has_more: false,
})
const infinite = (item: NewsItem) => ({
  pages: [page([item])],
  pageParams: [null],
})
const publicResponse = () =>
  ({ ok: true, status: 200, json: async () => page([publicItem]) }) as Response
const wrapperFor = (client: QueryClient) => {
  function QueryClientWrapper({ children }: PropsWithChildren) {
    return <QueryClientProvider client={client}>{children}</QueryClientProvider>
  }

  return QueryClientWrapper
}
const seedAccountA = () => {
  window.localStorage.setItem(
    generationStorageKey,
    JSON.stringify({ nonce: "generation-a", hash: "hash-a" })
  )
  acceptBrowserSessionGeneration()
  invalidateSessionEpoch()
  useAuthStore.setState({
    user: { id: "account-a" } as UserState,
    loading: false,
  })
}
const publishGeneration = (nonce: string, hash: string | null) => {
  const newValue = JSON.stringify({ nonce, hash })
  window.localStorage.setItem(generationStorageKey, newValue)
  window.dispatchEvent(
    new StorageEvent("storage", {
      key: generationStorageKey,
      newValue,
      storageArea: window.localStorage,
    })
  )
}
const makeClient = () =>
  new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  })

// A bare root: Testing Library keeps its mounted roots until the test ends, which
// would hold the client whether or not the feed let go of it.
function mountAndUnmountFeed(): WeakRef<object> {
  const client = makeClient()
  client.setQueryData(newsListQueryKey(filters), infinite(accountAItem))
  const root = createRoot(document.createElement("div"))
  function Feed() {
    useNewsListQuery(filters, { enabled: false })
    return null
  }
  act(() => {
    root.render(
      <QueryClientProvider client={client}>
        <Feed />
      </QueryClientProvider>
    )
  })
  act(() => root.unmount())
  return new WeakRef(client)
}

beforeEach(() => {
  window.localStorage.clear()
  rotateBrowserSession()
  const rotatedSnapshot = JSON.parse(window.localStorage.getItem(generationStorageKey) ?? "null")
  expect(rotatedSnapshot).toMatchObject({ nonce: expect.any(String), hash: null })
  expect(rotatedSnapshot.nonce).not.toBe("")
  window.localStorage.clear()
  acceptBrowserSessionGeneration()
  expect(hasStaleBrowserSessionBinding()).toBe(false)
  window.document.cookie = "session_cookie=; Max-Age=0; path=/"
  apiRequests.news.mockReset()
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => publicResponse())
  )
  seedAccountA()
})

afterEach(() => {
  cleanup()
  useAuthStore.setState({ user: null, loading: true })
  window.localStorage.clear()
  window.document.cookie = "session_cookie=; Max-Age=0; path=/"
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe("anonymous news during a stale cross-tab session", () => {
  it("uses a credentialless public key during logout-inflight without reading or replacing account A data", async () => {
    window.localStorage.setItem(accountAKey, JSON.stringify([accountAItem]))
    window.document.cookie = "session_cookie=old-account-a; path=/"
    expect(window.document.cookie).toContain("old-account-a")
    const client = makeClient()
    const authenticatedKey = newsListQueryKey(filters)
    const anonymousKey = anonymousNewsListQueryKey(filters)
    client.setQueryData(authenticatedKey, infinite(accountAItem))
    const fetchSpy = vi.mocked(fetch)
    const { result, rerender } = renderHook(
      ({ enabled }: { enabled: boolean }) => useNewsListQuery(filters, { enabled }),
      { initialProps: { enabled: false }, wrapper: wrapperFor(client) }
    )
    expect(result.current.news).toEqual([accountAItem])

    const accountRead = vi.spyOn(Storage.prototype, "getItem")
    const accountWrite = vi.spyOn(Storage.prototype, "setItem")
    accountRead.mockClear()
    accountWrite.mockClear()
    act(() => publishGeneration("logout-inflight", null))
    await waitFor(() => expect(result.current.queryKey).toEqual(anonymousKey))
    expect(result.current.news).toEqual([])

    rerender({ enabled: true })
    await waitFor(() => expect(result.current.news).toEqual([publicItem]))

    expect(result.current.queryKey).toEqual(anonymousKey)
    expect(client.getQueryData(authenticatedKey)).toEqual(infinite(accountAItem))
    expect(client.getQueryData(anonymousKey)).toEqual({
      pages: [page([publicItem])],
      pageParams: [null],
    })
    expect(client.getQueryCache().find({ queryKey: anonymousKey })?.meta?.persist).toBe(false)
    expect(apiRequests.news).not.toHaveBeenCalled()
    expect(fetchSpy).toHaveBeenCalledTimes(1)
    expect(fetchSpy.mock.calls[0]?.[1]).toMatchObject({
      credentials: "omit",
      cache: "no-store",
    })
    expect(accountRead.mock.calls.filter(([key]) => key === accountAKey)).toEqual([])
    expect(accountWrite.mock.calls.filter(([key]) => key === accountAKey)).toEqual([])
    accountRead.mockRestore()
    accountWrite.mockRestore()
    expect(window.localStorage.getItem(accountAKey)).toBe(JSON.stringify([accountAItem]))
  })

  it("finishes a pending credentialless stale feed in only its anonymous cache after generation acceptance", async () => {
    apiRequests.news.mockResolvedValue({
      status: 200,
      data: page([accountAItem]),
    })
    let requestSignal: AbortSignal | undefined
    let resolvePublicResponse: ((response: Response) => void) | undefined
    const fetchSpy = vi.fn<typeof fetch>((_input, init) => {
      requestSignal = init?.signal ?? undefined
      return new Promise<Response>((resolve) => {
        resolvePublicResponse = resolve
      })
    })
    vi.stubGlobal("fetch", fetchSpy)
    window.localStorage.setItem(
      generationStorageKey,
      JSON.stringify({ nonce: "generation-b", hash: "hash-b" })
    )
    expect(hasStaleBrowserSessionBinding()).toBe(true)

    const client = makeClient()
    const authenticatedKey = newsListQueryKey(filters)
    const anonymousKey = anonymousNewsListQueryKey(filters)
    const { result, rerender } = renderHook(() => useNewsListQuery(filters), {
      wrapper: wrapperFor(client),
    })
    await waitFor(() => expect(fetchSpy).toHaveBeenCalledOnce())
    expect(result.current.queryKey).toEqual(anonymousKey)
    expect(requestSignal?.aborted).toBe(false)

    acceptBrowserSessionGeneration()
    rerender()
    await waitFor(() => expect(result.current.queryKey).toEqual(authenticatedKey))
    expect(requestSignal?.aborted).toBe(false)
    await waitFor(() => expect(apiRequests.news).toHaveBeenCalledOnce())

    const resolve = resolvePublicResponse
    if (!resolve) throw new Error("public News feed request was not pending")
    resolve(
      new Response(JSON.stringify(page([publicItem])), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })
    )
    await waitFor(() => expect(client.getQueryData(anonymousKey)).toEqual(infinite(publicItem)))

    expect(client.getQueryData(authenticatedKey)).toEqual(infinite(accountAItem))
    expect(apiRequests.news).toHaveBeenCalledOnce()
  })

  it("discards a pending credentialless response after a local epoch rotation", async () => {
    const latePublicItem = {
      ...publicItem,
      id: "00000000-0000-4000-8000-000000000004",
      title: "Late public result",
      content: "Late public article",
    }
    let requestInit: RequestInit | undefined
    let resolvePublicResponse: ((response: Response) => void) | undefined
    let responseSettled = false
    const fetchSpy = vi.fn<typeof fetch>((_input, init) => {
      requestInit = init
      return new Promise<Response>((resolve) => {
        resolvePublicResponse = resolve
      })
    })
    vi.stubGlobal("fetch", fetchSpy)
    window.localStorage.setItem(
      generationStorageKey,
      JSON.stringify({ nonce: "generation-b", hash: "hash-b" })
    )
    expect(hasStaleBrowserSessionBinding()).toBe(true)
    const client = makeClient()
    const anonymousKey = anonymousNewsListQueryKey(filters)
    const authenticatedKey = newsListQueryKey(filters)
    client.setQueryData(anonymousKey, infinite(publicItem), { updatedAt: 0 })
    const requestEpoch = getSessionEpoch()
    const { result, rerender } = renderHook(
      ({ enabled }: { enabled: boolean }) => useNewsListQuery(filters, { enabled }),
      { initialProps: { enabled: true }, wrapper: wrapperFor(client) }
    )
    const settlePublicResponse = () => {
      if (responseSettled || !resolvePublicResponse) return false
      responseSettled = true
      resolvePublicResponse(
        new Response(JSON.stringify(page([latePublicItem])), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      )
      return true
    }

    try {
      await waitFor(() => expect(fetchSpy).toHaveBeenCalledOnce())
      expect(result.current.queryKey).toEqual(anonymousKey)
      expect(requestInit).toMatchObject({ credentials: "omit", cache: "no-store" })

      rerender({ enabled: false })
      rotateBrowserSession()
      expect(getSessionEpoch()).not.toBe(requestEpoch)
      expect(hasStaleBrowserSessionBinding()).toBe(false)
      rerender({ enabled: false })
      await waitFor(() => expect(result.current.queryKey).toEqual(authenticatedKey))

      settlePublicResponse()
      await waitFor(() =>
        expect(client.getQueryState(anonymousKey)?.error?.name).toBe("AbortError")
      )
      expect(client.getQueryState(anonymousKey)?.error?.message).toBe("Session changed")
      expect(client.getQueryData(anonymousKey)).toEqual(infinite(publicItem))
      expect(fetchSpy).toHaveBeenCalledOnce()
      expect(apiRequests.news).not.toHaveBeenCalled()
    } finally {
      const releasedPendingResponse = settlePublicResponse()
      if (releasedPendingResponse) {
        await waitFor(() => expect(client.getQueryState(anonymousKey)?.fetchStatus).toBe("idle"))
      }
    }
  })

  it("uses the public cache and credentialless route when no account is confirmed", async () => {
    useAuthStore.setState({ user: null, loading: false })
    const client = makeClient()
    const anonymousKey = anonymousNewsListQueryKey(filters)

    const { result } = renderHook(() => useNewsListQuery(filters), {
      wrapper: wrapperFor(client),
    })
    await waitFor(() => expect(result.current.news).toEqual([publicItem]))

    expect(result.current.queryKey).toEqual(anonymousKey)
    expect(client.getQueryCache().find({ queryKey: anonymousKey })?.meta?.persist).toBe(false)
    expect(apiRequests.news).not.toHaveBeenCalled()
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(vi.mocked(fetch).mock.calls[0]?.[1]).toMatchObject({
      credentials: "omit",
      cache: "no-store",
    })
  })

  it("does not send the successor account cookie or contaminate either account cache", async () => {
    window.localStorage.setItem(accountAKey, JSON.stringify([accountAItem]))
    window.localStorage.setItem(accountBKey, JSON.stringify([accountBItem]))
    window.document.cookie = "session_cookie=successor-account-b; path=/"
    expect(window.document.cookie).toContain("successor-account-b")
    const client = makeClient()
    const authenticatedKey = newsListQueryKey(filters)
    const anonymousKey = anonymousNewsListQueryKey(filters)
    client.setQueryData(authenticatedKey, infinite(accountAItem))

    const accountRead = vi.spyOn(Storage.prototype, "getItem")
    const accountWrite = vi.spyOn(Storage.prototype, "setItem")
    accountRead.mockClear()
    accountWrite.mockClear()
    publishGeneration("generation-b", "hash-b")

    const { result, rerender } = renderHook(
      ({ enabled }: { enabled: boolean }) => useNewsListQuery(filters, { enabled }),
      { initialProps: { enabled: false }, wrapper: wrapperFor(client) }
    )
    expect(result.current.queryKey).toEqual(anonymousKey)
    rerender({ enabled: true })
    await waitFor(() => expect(result.current.news).toEqual([publicItem]))

    expect(result.current.queryKey).toEqual(anonymousKey)
    expect(client.getQueryData(authenticatedKey)).toEqual(infinite(accountAItem))
    expect(client.getQueryData(anonymousKey)).toEqual({
      pages: [page([publicItem])],
      pageParams: [null],
    })
    expect(client.getQueryCache().find({ queryKey: anonymousKey })?.meta?.persist).toBe(false)
    expect(apiRequests.news).not.toHaveBeenCalled()
    expect(fetch).toHaveBeenCalledTimes(1)
    const call = vi.mocked(fetch).mock.calls[0]
    expect(call?.[1]).toMatchObject({ credentials: "omit", cache: "no-store" })
    const headers = new Headers(call?.[1]?.headers)
    expect(headers.has("Cookie")).toBe(false)
    expect(headers.has("Authorization")).toBe(false)
    expect(
      accountRead.mock.calls.filter(([key]) => key === accountAKey || key === accountBKey)
    ).toEqual([])
    expect(
      accountWrite.mock.calls.filter(([key]) => key === accountAKey || key === accountBKey)
    ).toEqual([])
    accountRead.mockRestore()
    accountWrite.mockRestore()
    expect(window.localStorage.getItem(accountAKey)).toBe(JSON.stringify([accountAItem]))
    expect(window.localStorage.getItem(accountBKey)).toBe(JSON.stringify([accountBItem]))
  })
})

describe("news session-epoch fences", () => {
  it("hides an account snapshot when the browser generation changes during its scoped read", async () => {
    window.localStorage.setItem(accountAKey, JSON.stringify([accountAItem]))
    const client = makeClient()
    const accountKey = newsListQueryKey(filters)
    const anonymousKey = anonymousNewsListQueryKey(filters)
    client.setQueryData(accountKey, infinite(accountAItem))

    const nextGeneration = JSON.stringify({
      nonce: "generation-b",
      hash: "hash-b",
    })
    const originalGetItem = Storage.prototype.getItem
    const originalSetItem = Storage.prototype.setItem
    let published = false
    const storageRead = vi.spyOn(Storage.prototype, "getItem").mockImplementation(function (
      this: Storage,
      key: string
    ) {
      const value = originalGetItem.call(this, key)
      if (!published && key === accountAKey) {
        published = true
        // Another tab can publish a new shared generation while this tab is
        // reading its owner-scoped offline snapshot, before the storage event
        // task updates the hook's anonymous-mode subscription.
        originalSetItem.call(this, generationStorageKey, nextGeneration)
      }
      return value
    })
    const storageWrite = vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (
      this: Storage,
      key: string,
      value: string
    ) {
      return originalSetItem.call(this, key, value)
    })
    const exposedNewsIds: string[][] = []
    const selectedNewsIds: string[][] = []
    const selectedData: unknown[] = []
    try {
      const { result } = renderHook(
        () => {
          const feed = useNewsListQuery(filters, { enabled: false })
          selectedData.push(feed.data)
          exposedNewsIds.push(feed.news.map((item) => item.id))
          selectedNewsIds.push(
            feed.data?.pages.flatMap((newsPage) => newsPage.items.map((item) => item.id)) ?? []
          )
          return feed
        },
        { wrapper: wrapperFor(client) }
      )

      expect(published).toBe(true)
      expect(hasStaleBrowserSessionBinding()).toBe(true)
      expect(result.current.news).toEqual([])
      // The first render read the snapshot while the marker changed, so it selected nothing.
      expect(selectedData[0]).toEqual({ pages: [], pageParams: [] })
      expect(exposedNewsIds.every((ids) => !ids.includes(accountAItem.id))).toBe(true)
      expect(selectedNewsIds.every((ids) => !ids.includes(accountAItem.id))).toBe(true)
      expect(storageWrite.mock.calls.filter(([key]) => key === accountAKey)).toEqual([])

      act(() => {
        window.dispatchEvent(
          new StorageEvent("storage", {
            key: generationStorageKey,
            newValue: nextGeneration,
            storageArea: window.localStorage,
          })
        )
      })
      await waitFor(() => expect(result.current.queryKey).toEqual(anonymousKey))

      expect(result.current.news).toEqual([])
      expect(exposedNewsIds.every((ids) => !ids.includes(accountAItem.id))).toBe(true)
      expect(selectedNewsIds.every((ids) => !ids.includes(accountAItem.id))).toBe(true)
      expect(client.getQueryData(accountKey)).toEqual(infinite(accountAItem))
      expect(client.getQueryData(anonymousKey)).toBeUndefined()
      expect(window.localStorage.getItem(accountAKey)).toBe(JSON.stringify([accountAItem]))
      expect(storageWrite.mock.calls.filter(([key]) => key === accountAKey)).toEqual([])
      expect(apiRequests.news).not.toHaveBeenCalled()
      expect(fetch).not.toHaveBeenCalled()
    } finally {
      storageRead.mockRestore()
      storageWrite.mockRestore()
    }
  })
  it("keeps an inactive anonymous refetch fenced until a verified rotation", async () => {
    publishGeneration("remote-generation", "remote-hash")
    const storageWrite = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("blocked", "SecurityError")
    })
    rotateBrowserSession()
    storageWrite.mockRestore()
    expect(hasStaleBrowserSessionBinding()).toBe(true)

    const originalGetItem = Storage.prototype.getItem
    const storageRead = vi.spyOn(Storage.prototype, "getItem").mockImplementation(function (
      this: Storage,
      key: string
    ) {
      if (key === generationStorageKey) throw new DOMException("blocked", "SecurityError")
      return originalGetItem.call(this, key)
    })
    let restoreStorageRead: (() => void) | undefined = () => storageRead.mockRestore()
    const wasOnline = onlineManager.isOnline()
    onlineManager.setOnline(true)
    try {
      const client = makeClient()
      const anonymousKey = anonymousNewsListQueryKey(filters)
      const { result, rerender } = renderHook(
        ({ enabled }: { enabled: boolean }) => useNewsListQuery(filters, { enabled }),
        { initialProps: { enabled: true }, wrapper: wrapperFor(client) }
      )

      await waitFor(() => expect(result.current.news).toEqual([publicItem]))
      expect(result.current.queryKey).toEqual(anonymousKey)
      expect(hasStaleBrowserSessionBinding()).toBe(true)
      expect(fetch).toHaveBeenCalledTimes(1)
      expect(apiRequests.news).not.toHaveBeenCalled()

      // Keep the cached query successful and observed until after the session
      // fence changes. Moving a paused pending query would correctly cancel
      // and revert it before its captured query function could run.
      rerender({ enabled: false })
      acceptBrowserSessionGeneration()
      expect(hasStaleBrowserSessionBinding()).toBe(true)
      storageRead.mockRestore()
      restoreStorageRead = undefined
      const epochBeforeVerifiedRotation = getSessionEpoch()
      rotateBrowserSession()
      expect(getSessionEpoch()).not.toBe(epochBeforeVerifiedRotation)
      acceptBrowserSessionGeneration()
      expect(hasStaleBrowserSessionBinding()).toBe(false)
      rerender({ enabled: false })
      expect(result.current.queryKey).toEqual(newsListQueryKey(filters))
      vi.mocked(fetch).mockClear()

      await expect(
        client.refetchQueries(
          { queryKey: anonymousKey, exact: true, type: "all" },
          { throwOnError: true }
        )
      ).rejects.toMatchObject({ name: "AbortError" })
      expect(client.getQueryState(anonymousKey)?.error?.name).toBe("AbortError")
      expect(client.getQueryData(anonymousKey)).toEqual({
        pages: [page([publicItem])],
        pageParams: [null],
      })
      expect(fetch).not.toHaveBeenCalled()
      expect(apiRequests.news).not.toHaveBeenCalled()
      expect(client.getQueryCache().find({ queryKey: anonymousKey })?.meta?.persist).toBe(false)
    } finally {
      onlineManager.setOnline(wasOnline)
      restoreStorageRead?.()
    }
  })

  it("aborts the captured anonymous owner after same-account generation renewal", async () => {
    const generationA = JSON.stringify({ nonce: "generation-a", hash: "hash-a" })
    const generationB = JSON.stringify({ nonce: "generation-b", hash: "hash-b" })
    window.localStorage.setItem(accountAKey, JSON.stringify([accountAItem]))
    window.localStorage.setItem(accountBKey, JSON.stringify([accountBItem]))
    window.document.cookie = "session_cookie=account-a-renewal; path=/"
    expect(window.localStorage.getItem(generationStorageKey)).toBe(generationA)

    const client = makeClient()
    const accountKey = newsListQueryKey(filters)
    const anonymousKey = anonymousNewsListQueryKey(filters)
    client.setQueryData(accountKey, infinite(accountAItem))
    client.setQueryData(anonymousKey, infinite(publicItem))
    const requestEpoch = getSessionEpoch()
    const originalGetItem = Storage.prototype.getItem
    const originalSetItem = Storage.prototype.setItem
    let generationReadCount = 0
    let publishedSuccessor = false
    const generationReads: Array<string | null> = []
    const storageRead = vi.spyOn(Storage.prototype, "getItem").mockImplementation(function (
      this: Storage,
      key: string
    ) {
      if (this === window.localStorage && key === generationStorageKey) {
        generationReadCount += 1
        if (generationReadCount === 3) {
          publishedSuccessor = true
          // Keep the owner selector's two reads on G1; the stale snapshot sees G2.
          originalSetItem.call(this, key, generationB)
        }
      }
      const value = originalGetItem.call(this, key)
      if (
        this === window.localStorage &&
        key === generationStorageKey &&
        generationReadCount <= 4
      ) {
        generationReads.push(value)
      }
      return value
    })
    const accountWrite = vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (
      this: Storage,
      key: string,
      value: string
    ) {
      return originalSetItem.call(this, key, value)
    })
    let acceptedEpoch: number | undefined
    let refetchOutcome: Promise<{ error: unknown | null }> | undefined
    const renderedKeys: unknown[] = []
    let unmount: (() => void) | undefined

    try {
      const rendered = renderHook(
        () => {
          const query = useNewsListQuery(filters)
          renderedKeys.push(query.queryKey)
          useLayoutEffect(() => {
            acceptBrowserSessionGeneration()
            acceptedEpoch = getSessionEpoch()
            refetchOutcome = client
              .refetchQueries(
                { queryKey: anonymousKey, exact: true, type: "all" },
                { throwOnError: true }
              )
              .then(
                () => ({ error: null }),
                (error: unknown) => ({ error })
              )
          }, [])
          return query
        },
        { wrapper: wrapperFor(client) }
      )
      unmount = rendered.unmount

      expect(publishedSuccessor).toBe(true)
      expect(generationReads.slice(0, 4)).toEqual([
        generationA,
        generationA,
        generationB,
        generationB,
      ])
      expect(renderedKeys[0]).toEqual(anonymousKey)
      expect(acceptedEpoch).toBe(requestEpoch)
      expect(hasStaleBrowserSessionBinding()).toBe(false)
      if (!refetchOutcome) throw new Error("public anonymous refetch did not start")
      const outcome = await refetchOutcome
      expect(outcome.error).toMatchObject({ name: "AbortError", message: "Session changed" })

      expect(client.getQueryState(anonymousKey)?.error?.name).toBe("AbortError")
      expect(client.getQueryData(anonymousKey)).toEqual(infinite(publicItem))
      expect(client.getQueryCache().find({ queryKey: anonymousKey })?.meta?.persist).toBe(false)
      expect(client.getQueryData(accountKey)).toEqual(infinite(accountAItem))
      expect(storageRead.mock.calls.filter(([key]) => key === accountBKey)).toEqual([])
      expect(accountWrite.mock.calls.filter(([key]) => key === accountBKey)).toEqual([])
      expect(fetch).not.toHaveBeenCalled()
      expect(apiRequests.news).not.toHaveBeenCalled()
    } finally {
      storageRead.mockRestore()
      accountWrite.mockRestore()
      unmount?.()
    }

    expect(window.localStorage.getItem(accountAKey)).toBe(JSON.stringify([accountAItem]))
    expect(window.localStorage.getItem(accountBKey)).toBe(JSON.stringify([accountBItem]))
  })
  it("hides a warm account list when its refresh loses the captured browser generation", async () => {
    const client = makeClient()
    const accountKey = newsListQueryKey(filters)
    client.setQueryData(accountKey, infinite(accountAItem), { updatedAt: 0 })
    let resolveResponse:
      ((value: { status: number; data: PaginatedResponse<NewsItem> }) => void) | undefined
    apiRequests.news.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveResponse = resolve
        })
    )

    const { result } = renderHook(() => useNewsListQuery(filters), {
      wrapper: wrapperFor(client),
    })
    await waitFor(() => expect(apiRequests.news).toHaveBeenCalledOnce())

    expect(result.current.news).toEqual([accountAItem])
    act(() => {
      // A different tab can publish the new generation before this tab handles
      // its storage event. The request must still reject its captured session.
      window.localStorage.setItem(
        generationStorageKey,
        JSON.stringify({ nonce: "generation-b", hash: "hash-b" })
      )
    })
    const resolve = resolveResponse
    if (!resolve) throw new Error("account news refresh was not pending")
    await act(async () => resolve({ status: 200, data: page([accountBItem]) }))

    await waitFor(() => {
      expect(client.getQueryState(accountKey)?.error?.name).toBe("AbortError")
      expect(result.current.queryKey).toEqual(anonymousNewsListQueryKey(filters))
      expect(result.current.news).toEqual([publicItem])
    })
    expect(client.getQueryData(accountKey)).toEqual(infinite(accountAItem))
    expect(client.getQueryData(anonymousNewsListQueryKey(filters))).toEqual({
      pages: [page([publicItem])],
      pageParams: [null],
    })
    expect(
      client.getQueryCache().find({ queryKey: anonymousNewsListQueryKey(filters) })?.meta?.persist
    ).toBe(false)
    expect(apiRequests.news).toHaveBeenCalledOnce()
    expect(fetch).toHaveBeenCalledTimes(1)
    const anonymousCall = vi.mocked(fetch).mock.calls[0]
    expect(anonymousCall?.[1]).toMatchObject({
      credentials: "omit",
      cache: "no-store",
    })
    expect(new Headers(anonymousCall?.[1]?.headers).has("Cookie")).toBe(false)
    expect(new Headers(anonymousCall?.[1]?.headers).has("Authorization")).toBe(false)
  })
})

describe("news feed after another tab replaces the session marker", () => {
  it.each([
    ["without a further render", false],
    ["with a later render", true],
  ])(
    "keeps the account feed hidden until the same account re-confirms its session, then shows it again (%s)",
    async (_label, renderAfterConfirmation) => {
      const client = makeClient()
      const authenticatedKey = newsListQueryKey(filters)
      client.setQueryData(authenticatedKey, infinite(accountAItem))
      const { result, rerender } = renderHook(() => useNewsListQuery(filters), {
        wrapper: wrapperFor(client),
      })
      expect(result.current.news).toEqual([accountAItem])

      // The other tab signs the same account in again: a new marker, no logout broadcast here.
      await act(async () => publishGeneration("generation-b", "hash-b"))
      await waitFor(() =>
        expect(result.current.queryKey).toEqual(anonymousNewsListQueryKey(filters))
      )
      await waitFor(() => expect(result.current.news).toEqual([publicItem]))
      rerender()
      expect(result.current.news).not.toContainEqual(accountAItem)

      // This tab re-confirms the account and binds to the new marker.
      await act(async () => acceptBrowserSessionGeneration())
      if (renderAfterConfirmation) rerender()
      await waitFor(() => expect(result.current.news).toEqual([accountAItem]))
      expect(result.current.queryKey).toEqual(authenticatedKey)
    }
  )

  it("does not render again for storage events that leave the session identity unchanged", async () => {
    const client = makeClient()
    client.setQueryData(newsListQueryKey(filters), infinite(accountAItem))
    let renders = 0
    const { result } = renderHook(
      () => {
        renders += 1
        return useNewsListQuery(filters)
      },
      { wrapper: wrapperFor(client) }
    )
    expect(result.current.news).toEqual([accountAItem])
    await act(async () => Promise.resolve())
    const settled = renders

    await act(async () => {
      window.dispatchEvent(new StorageEvent("storage", { key: "unrelated-key", newValue: "x" }))
      // The marker is the one this tab is already bound to.
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: generationStorageKey,
          newValue: window.localStorage.getItem(generationStorageKey),
          storageArea: window.localStorage,
        })
      )
      await Promise.resolve()
    })
    expect(renders).toBe(settled)
  })

  it("re-reads the session marker only for its own key or a storage clear", async () => {
    const client = makeClient()
    const authenticatedKey = newsListQueryKey(filters)
    client.setQueryData(authenticatedKey, infinite(accountAItem))
    const { result } = renderHook(() => useNewsListQuery(filters, { enabled: false }), {
      wrapper: wrapperFor(client),
    })
    expect(result.current.queryKey).toEqual(authenticatedKey)

    // Another tab replaced the marker; the browser has not announced it yet.
    window.localStorage.setItem(
      generationStorageKey,
      JSON.stringify({ nonce: "generation-b", hash: "hash-b" })
    )
    expect(hasStaleBrowserSessionBinding()).toBe(true)
    await act(async () => {
      window.dispatchEvent(new StorageEvent("storage", { key: "unrelated-key", newValue: "x" }))
      await Promise.resolve()
    })
    expect(result.current.queryKey).toEqual(authenticatedKey)

    // A storage clear can drop any key, so it re-reads the marker right away.
    act(() => {
      window.dispatchEvent(new StorageEvent("storage", { key: null }))
    })
    expect(result.current.queryKey).toEqual(anonymousNewsListQueryKey(filters))
  })

  it("hides the offline snapshot of a failed account request when the marker changes while reading it", async () => {
    window.localStorage.setItem(accountAKey, JSON.stringify([accountAItem]))
    const client = makeClient()
    await client
      .fetchInfiniteQuery({
        queryKey: newsListQueryKey(filters),
        queryFn: () => Promise.reject(new Error("offline")),
        initialPageParam: null,
        getNextPageParam: () => undefined,
      })
      .catch(() => undefined)
    expect(client.getQueryState(newsListQueryKey(filters))?.status).toBe("error")

    const originalGetItem = Storage.prototype.getItem
    const originalSetItem = Storage.prototype.setItem
    let published = false
    const storageRead = vi.spyOn(Storage.prototype, "getItem").mockImplementation(function (
      this: Storage,
      key: string
    ) {
      const value = originalGetItem.call(this, key)
      if (!published && key === accountAKey) {
        published = true
        // Another tab publishes a new generation while this tab reads the snapshot.
        originalSetItem.call(
          this,
          generationStorageKey,
          JSON.stringify({ nonce: "generation-b", hash: "hash-b" })
        )
      }
      return value
    })
    const exposedNewsIds: string[][] = []
    try {
      renderHook(
        () => {
          const feed = useNewsListQuery(filters, { enabled: false })
          exposedNewsIds.push(feed.news.map((item) => item.id))
          return feed
        },
        { wrapper: wrapperFor(client) }
      )

      expect(published).toBe(true)
      expect(exposedNewsIds.length).toBeGreaterThan(0)
      expect(exposedNewsIds.flat()).toEqual([])
    } finally {
      storageRead.mockRestore()
    }
  })

  it("lets go of the QueryClient once the feed has unmounted", async () => {
    expect(await isReleased(mountAndUnmountFeed())).toBe(true)
  })

  it("does not store the feed of an account that another account replaced before the write", () => {
    const client = makeClient()
    client.setQueryData(newsListQueryKey(filters), infinite(accountAItem))

    renderHook(
      () => {
        const feed = useNewsListQuery(filters, { enabled: false })
        // Layout effects run before the feed's own effect of the same commit.
        useLayoutEffect(() => {
          useAuthStore.setState({ user: { id: "account-b" } as UserState, loading: false })
        }, [])
        return feed
      },
      { wrapper: wrapperFor(client) }
    )

    expect(window.localStorage.getItem(accountAKey)).toBeNull()
  })

  it("rejects a 304 fallback to account A's persisted snapshot if account B takes over before reading it", async () => {
    window.localStorage.setItem(accountAKey, JSON.stringify([accountAItem]))
    apiRequests.news.mockResolvedValueOnce({ status: 304, data: undefined })
    const client = makeClient()
    const accountKey = newsListQueryKey(filters)
    const { result } = renderHook(() => useNewsListQuery(filters, { enabled: false }), {
      wrapper: wrapperFor(client),
    })
    const getQueryDataSpy = vi.spyOn(client, "getQueryData").mockImplementationOnce(() => {
      useAuthStore.setState({ user: { id: "account-b" } as UserState, loading: false })
      return undefined
    })

    try {
      let refetchResult: Awaited<ReturnType<typeof result.current.refetch>> | undefined
      await act(async () => {
        refetchResult = await result.current.refetch()
      })

      expect(apiRequests.news).toHaveBeenCalledOnce()
      expect(getQueryDataSpy).toHaveBeenCalledWith(accountKey)
      expect(refetchResult?.isError).toBe(true)
      expect(refetchResult?.error).toBeInstanceOf(Error)
      expect(refetchResult?.error?.message).toBe(
        "News response was not modified without an available cached page"
      )
      expect(client.getQueryState(accountKey)?.status).toBe("error")
      expect(client.getQueryData(accountKey)).toBeUndefined()
      expect(result.current.news).toEqual([])
    } finally {
      getQueryDataSpy.mockRestore()
    }
  })
})

describe("anonymous news detail session isolation", () => {
  const id = "00000000-0000-4000-8000-000000000001"
  const accountDetail = {
    id,
    title: "Account A article",
    content: "Private account interaction state",
    created_at: "2026-10-18T00:00:00Z",
    image_url_optimized: null,
    likes_count: 19,
    comments_count: 4,
    is_liked: true,
  } as NewsItem
  const publicDetail = {
    id,
    title: "Public article",
    content: "Public body",
    created_at: "2026-10-18T00:00:00Z",
    image_url_optimized: null,
    likes_count: 2,
    comments_count: 1,
    is_liked: false,
  } as NewsItem

  it("selects a credentialless detail key after a stale session and preserves the account cache", async () => {
    const accountKey = ["news", id, "en"] as const
    const client = makeClient()
    client.setQueryData(accountKey, accountDetail)
    publishGeneration("logout-inflight-detail", null)
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify(publicDetail), { status: 200 }))
    )

    const { result } = renderHook(
      () => {
        const { anonymous } = useAnonymousReadMode()
        return useQuery(newsDetailQueryOptions(id, "en", anonymous))
      },
      { wrapper: wrapperFor(client) }
    )
    await waitFor(() => expect(result.current.data?.title).toBe("Public article"))

    const anonymousKey = ["news", "anonymous-detail", id, "en"] as const
    expect(result.current.data?.is_liked).toBe(false)
    expect(result.current.data?.likes_count).toBe(2)
    expect(client.getQueryData(accountKey)).toEqual(accountDetail)
    expect(client.getQueryData(anonymousKey)).toEqual(publicDetail)
    expect(client.getQueryCache().find({ queryKey: anonymousKey })?.meta?.persist).toBe(false)
    expect(fetch).toHaveBeenCalledTimes(1)
    const call = vi.mocked(fetch).mock.calls[0]
    expect(call?.[0]).toBeInstanceOf(URL)
    expect(String(call?.[0])).toBe(`${window.location.origin}/api/v1/news/${id}`)
    expect(call?.[1]).toMatchObject({ credentials: "omit", cache: "no-store" })
    expect(new Headers(call?.[1]?.headers).has("Cookie")).toBe(false)
    expect(new Headers(call?.[1]?.headers).has("Authorization")).toBe(false)
    expect(apiRequests.news).not.toHaveBeenCalled()
  })
})
