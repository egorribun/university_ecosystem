/**
 * @fileoverview News list infinite-query hook + query-key factory.
 *
 * The news feed uses cursor-based pagination (server returns
 * `next_cursor` in the page payload) and per-language ETag caching.
 * On a 304 Not Modified response the queryFn falls back to the cached
 * first page from TanStack Query's cache, so a soft refetch never
 * re-renders empty pages.
 *
 * Query key shape: ``["news", "list", { language, limit }]``
 * ``newsListQueryKey()`` is the canonical factory; never hand-write
 * keys, otherwise cache invalidation across components misses.
 *
 * Filters are NORMALISED before keying (limit defaulted to
 * NEWS_PAGE_SIZE, NaN/negative values clamped). This means
 * ``useNewsListQuery({ language, limit: undefined })`` and
 * ``useNewsListQuery({ language, limit: 12 })`` share the same cache.
 *
 * Cache layers (outermost first):
 *  1. ``placeholderData`` from ``StorageItem("news:list:account:<userId>:<lang>")``
 *     — populated by the news detail/list pages on a successful load,
 *     served on cold mount in offline mode so the user sees something
 *     before the network resolves.
 *  2. TanStack Query's in-memory cache (``staleTime: 30_000``) — keeps
 *     subsequent mounts within 30 s from refetching, matches the news
 *     interaction query so likes/bookmarks don't trigger a list reload.
 *  3. Server-side ETag cache key ``"news:list:<language>:<limit>"``
 *     — only the first page (``pageParam == null``) participates;
 *     subsequent cursor pages bypass the ETag layer because their
 *     payloads are unique by cursor.
 */
import * as v from "valibot"
import {
  useInfiniteQuery,
  useQueryClient,
  type InfiniteData,
  type QueryClient,
  type UseInfiniteQueryOptions,
  type UseInfiniteQueryResult,
} from "@tanstack/react-query"
import { useEffect, useMemo, useSyncExternalStore } from "react"

import { newsListApiV1NewsGet } from "@/api/generated/sdk.gen"
import { fetchAnonymousNewsPage } from "@/api/client"
import { fetchAnonymousNewsItem, fetchNewsItem, parseNewsList, type NewsItem } from "@/api/news"
import { ensureValidResponse } from "@/api/validation"
import type { PaginatedResponse } from "@/types/Pagination"
import { StorageItem } from "@/utils/storage"
import { getConfirmedUserId } from "@/stores/authIdentity"
import {
  captureSessionEpoch,
  getBrowserSessionGeneration,
  getSessionEpoch,
  hasStaleBrowserSessionBinding,
  subscribeSessionIdentity,
} from "@/stores/sessionEpoch"
import { useAuthStore } from "@/stores/useAuthStore"
import { pickPrivateListControls, type PrivateListControls } from "./privateListControls"

/** Server-side default page size; mirror this in tests + msw handlers. */
export const NEWS_PAGE_SIZE = 12

const getCurrentConfirmedUserId = () => getConfirmedUserId(useAuthStore.getState())

export type NewsListFilters = {
  language: string
  limit?: number
}

type NormalizedNewsListFilters = {
  language: string
  limit: number
}

/**
 * Normalise the caller-provided page size before it participates in a query
 * key or request.  Keeping this as a pure named helper makes the boundary
 * contract explicit for both consumers and mutation tests.
 */
export const normalizeNewsListLimit = (value: number | undefined): number => {
  if (typeof value === "number" && Number.isFinite(value) && value >= 1) {
    return Math.floor(value)
  }
  return NEWS_PAGE_SIZE
}

const normalizeNewsListFilters = (filters: NewsListFilters): NormalizedNewsListFilters => {
  return {
    language: filters.language,
    limit: normalizeNewsListLimit(filters.limit),
  }
}

type AuthenticatedNewsListQueryKey = readonly ["news", "list", NormalizedNewsListFilters]
type AnonymousNewsListQueryKey = readonly ["news", "anonymous-list", NormalizedNewsListFilters]

export type NewsListQueryKey = AuthenticatedNewsListQueryKey | AnonymousNewsListQueryKey

const createNewsListEtagKey = (filters: NormalizedNewsListFilters) => {
  return ["news", "list", filters.language, filters.limit].join(":")
}

/**
 * Canonical TanStack Query key factory for the news list.
 *
 * Always use this factory rather than hand-rolling the tuple — it
 * normalises ``filters.limit`` so callers passing ``undefined`` and
 * callers passing the explicit page size land on the same cache entry.
 *
 * @param filters - Per-call filters: ``language`` is required, ``limit``
 *   defaults to ``NEWS_PAGE_SIZE``.
 * @returns Tuple ``["news", "list", normalized]`` suitable for
 *   ``queryClient.invalidateQueries({ queryKey })`` etc.
 */
export const newsListQueryKey = (filters: NewsListFilters) => {
  const normalized = normalizeNewsListFilters(filters)
  return ["news", "list", normalized] as AuthenticatedNewsListQueryKey
}

/** A separate cache identity for public responses fetched without credentials. */
export const anonymousNewsListQueryKey = (filters: NewsListFilters) => {
  const normalized = normalizeNewsListFilters(filters)
  return ["news", "anonymous-list", normalized] as AnonymousNewsListQueryKey
}

const paginatedNewsResponseSchema = v.object({
  items: v.unknown(),
  has_more: v.boolean(),
  next_cursor: v.optional(v.nullable(v.string())),
})

const parsePaginatedNewsResponse = (
  payload: unknown,
  fallbackLimit: number
): PaginatedResponse<NewsItem> => {
  const page = ensureValidResponse(paginatedNewsResponseSchema, payload, "GET /api/v1/news")
  const items = parseNewsList(page.items)

  return {
    items,
    total: items.length,
    limit: fallbackLimit,
    cursor: null,
    next_cursor: page.next_cursor ?? null,
    has_more: page.has_more,
  }
}
const ensurePaginatedResponse = (
  payload: PaginatedResponse<NewsItem> | null | undefined,
  fallbackLimit: number
): PaginatedResponse<NewsItem> | null => {
  if (!payload) return null

  const rawItems = Array.isArray(payload.items) ? payload.items : null
  if (!rawItems) return null

  let items: NewsItem[]
  try {
    items = parseNewsList(rawItems)
  } catch {
    return null
  }

  const total = typeof payload.total === "number" ? payload.total : items.length
  const limit = typeof payload.limit === "number" ? payload.limit : fallbackLimit

  return {
    items,
    total,
    limit,
    cursor: payload.cursor ?? null,
    next_cursor: payload.next_cursor ?? null,
    has_more: Boolean(payload.has_more),
  }
}

const readPersistedNewsPage = (
  language: string,
  limit: number,
  owner: string | null
): PaginatedResponse<NewsItem> | null => {
  if (typeof window === "undefined" || !owner || getCurrentConfirmedUserId() !== owner) return null
  // Never adopt the legacy shared entry: its is_liked values have no owner.
  const persistedItems = new StorageItem<unknown>(
    `news:list:account:${encodeURIComponent(owner)}:${language}`
  ).get()
  if (!Array.isArray(persistedItems) || persistedItems.length === 0) return null

  let items: NewsItem[]
  try {
    items = parseNewsList(persistedItems)
  } catch {
    // localStorage is an untrusted cache; malformed snapshots are not offline data.
    return null
  }
  return {
    items,
    total: items.length,
    limit,
    cursor: null,
    next_cursor: null,
    has_more: false,
  }
}

const mergeNewsPages = (pages: PaginatedResponse<NewsItem>[] | undefined): NewsItem[] => {
  if (!pages?.length) {
    return []
  }

  const positions = new Map<string, number>()
  const merged: NewsItem[] = []

  for (const page of pages) {
    for (const item of page.items) {
      const existingIndex = positions.get(item.id)
      if (existingIndex != null) {
        merged[existingIndex] = item
      } else {
        positions.set(item.id, merged.length)
        merged.push(item)
      }
    }
  }

  return merged
}

/**
 * Return the cursor for the next news page, treating an absent page as the
 * terminal state.  TanStack Query normally supplies a page object here, but
 * keeping the guard explicit makes the pagination contract safe for hydrated
 * or manually seeded cache data as well.
 */
export const getNewsNextPageParam = (
  lastPage: PaginatedResponse<NewsItem> | null | undefined
): string | null => {
  if (!lastPage) return null
  return lastPage.next_cursor ?? null
}

/**
 * Resolve the latest cached page without exposing an undefined array access
 * to callers.  The wider element type is intentional: persisted or manually
 * seeded query data can contain a nullish tail even though API responses are
 * validated before normal use.
 */
export const getLatestNewsPage = (
  pages: readonly (PaginatedResponse<NewsItem> | null | undefined)[] | undefined
): PaginatedResponse<NewsItem> | null => {
  if (!pages || pages.length === 0) return null
  return pages[pages.length - 1] ?? null
}

const createNewsListQueryFn =
  (
    queryClient: QueryClient,
    normalized: NormalizedNewsListFilters,
    queryKey: NewsListQueryKey,
    owner: string | null,
    anonymous = false,
    capturedSessionEpoch = typeof window === "undefined" ? null : getSessionEpoch()
  ) =>
  async (queryContext: { pageParam?: string | null; signal?: AbortSignal }) => {
    const { pageParam } = queryContext
    if (anonymous) {
      const assertUnchangedLocalEpoch = () => {
        if (capturedSessionEpoch !== null && getSessionEpoch() !== capturedSessionEpoch) {
          throw new DOMException("Session changed", "AbortError")
        }
      }
      assertUnchangedLocalEpoch()
      // Anonymous reads cover both an unconfirmed account and a stale session
      // generation observed from another tab. The transport omits cookies and
      // avoids Axios even if a successor account cookie exists.
      if (owner !== null && !hasStaleBrowserSessionBinding()) {
        throw new DOMException("Session changed", "AbortError")
      }
      const response = await fetchAnonymousNewsPage({
        language: normalized.language,
        limit: normalized.limit,
        cursor: pageParam,
        signal: hasStaleBrowserSessionBinding() ? undefined : queryContext.signal,
      })
      assertUnchangedLocalEpoch()
      if (!response.ok) throw new Error(`News request failed with status ${response.status}`)
      return parsePaginatedNewsResponse(response.data, normalized.limit)
    }

    const { signal } = queryContext
    const currentEpoch = captureSessionEpoch()
    const ownsSession = () =>
      typeof window === "undefined" ||
      (owner !== null && currentEpoch() && getCurrentConfirmedUserId() === owner)
    if (!ownsSession()) throw new DOMException("Session changed", "AbortError")
    const etagKey = pageParam == null ? createNewsListEtagKey(normalized) : undefined
    const params: Record<string, unknown> = {
      limit: normalized.limit,
    }
    if (pageParam != null) {
      params.cursor = pageParam
    }

    const requestConfig = {
      query: params,
      signal,
      // The generated client returns AxiosError values when throwOnError is
      // omitted. Let TanStack Query enter its error state so the persisted
      // offline snapshot can be selected instead of silently normalising the
      // transport failure into an empty successful page.
      throwOnError: true,
      validateStatus: (status: number) => status >= 200 && status < 400,
      ...(etagKey ? { etagCacheKey: etagKey } : {}),
    }

    const response = await newsListApiV1NewsGet(
      requestConfig as Parameters<typeof newsListApiV1NewsGet>[0]
    )

    if (!ownsSession()) throw new DOMException("Session changed", "AbortError")

    if (response.status === 304) {
      const cached =
        queryClient.getQueryData<InfiniteData<PaginatedResponse<NewsItem>, string | null>>(queryKey)
      const cachedPage = ensurePaginatedResponse(cached?.pages?.[0], normalized.limit)
      if (cachedPage) return cachedPage

      const persistedPage = readPersistedNewsPage(normalized.language, normalized.limit, owner)
      const fallbackPage = ensurePaginatedResponse(persistedPage, normalized.limit)
      if (fallbackPage) return fallbackPage
      throw new Error("News response was not modified without an available cached page")
    }

    return parsePaginatedNewsResponse(response.data, normalized.limit)
  }

type UseNewsListQueryOptions = PrivateListControls<
  UseInfiniteQueryOptions<
    PaginatedResponse<NewsItem>,
    Error,
    InfiniteData<PaginatedResponse<NewsItem>, string | null>,
    NewsListQueryKey,
    string | null
  >
>

export type UseNewsListQueryResult = UseInfiniteQueryResult<
  InfiniteData<PaginatedResponse<NewsItem>, string | null>,
  Error
> & {
  news: NewsItem[]
  pagination: PaginatedResponse<NewsItem> | null
  queryKey: NewsListQueryKey
}

/**
 * Infinite-query hook for the paginated news feed.
 *
 * Wraps ``@tanstack/react-query``'s ``useInfiniteQuery`` with the
 * project's cursor pagination + ETag + offline placeholder logic so
 * callers don't need to remember any of the wiring. Also flattens
 * ``query.data.pages`` into a deduplicated ``news`` array (last write
 * wins per ``id``) and exposes the latest page payload as ``pagination``
 * for cursor + total + has_more without indexing into ``pages``.
 *
 * @param filters - ``language`` is the i18n locale used for both the
 *   ETag cache key and the offline placeholder localStorage key.
 *   ``limit`` is optional; defaults to ``NEWS_PAGE_SIZE`` (12).
 * @param options - Timing, enabled/retry/refetch, error presentation,
 *   notification, and pagination controls. Data sources, transformations,
 *   and query identity are owned by this hook. ``enabled`` defaults to true.
 * @returns The full ``useInfiniteQuery`` result extended with:
 *   - ``news``: flattened, deduplicated array of ``NewsItem`` across
 *     all loaded pages (memoised on ``query.data``).
 *   - ``pagination``: the last loaded page's ``PaginatedResponse``,
 *     or ``null`` while still loading.
 *   - ``queryKey``: the canonical key for use with
 *     ``queryClient.invalidateQueries()`` etc.
 *
 * @example
 * const { news, fetchNextPage, hasNextPage, queryKey } =
 *   useNewsListQuery({ language: i18n.language })
 * // …
 * await queryClient.invalidateQueries({ queryKey })
 */
const SESSION_GENERATION_STORAGE_KEY = "ecosystem.session.generation.v1"

const subscribeToSessionGeneration = (onChange: () => void) => {
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === SESSION_GENERATION_STORAGE_KEY) onChange()
  }
  window.addEventListener("storage", onStorage)
  // This tab accepting the new marker (same-tab transitions) is no storage event.
  const unsubscribeIdentity = subscribeSessionIdentity(onChange)
  return () => {
    window.removeEventListener("storage", onStorage)
    unsubscribeIdentity()
  }
}

const getStaleSessionSnapshot = () =>
  typeof window !== "undefined" && hasStaleBrowserSessionBinding()

/** Re-render on cross-tab generation changes, then read the shared fence live. */
const useStaleBrowserSessionBinding = (): boolean =>
  useSyncExternalStore(subscribeToSessionGeneration, getStaleSessionSnapshot, () => false)

/** The marker this tab sees. Unlike useSessionIdentity, an epoch change alone does not re-render. */
const useBrowserSessionGeneration = (): string | null =>
  useSyncExternalStore(subscribeSessionIdentity, getBrowserSessionGeneration, () => null)

const subscribeToClientHydration = () => () => undefined
const getClientHydrationSnapshot = () => typeof window !== "undefined"
const getServerHydrationSnapshot = () => false

/** Hold the server snapshot for the hydration render, then use the live browser state. */
const useClientHydrated = (): boolean =>
  useSyncExternalStore(
    subscribeToClientHydration,
    getClientHydrationSnapshot,
    getServerHydrationSnapshot
  )

/** Resolve public-read mode after auth settles or a stale session is observed. */
export const useAnonymousReadMode = () => {
  const owner = useAuthStore(getConfirmedUserId)
  const loading = useAuthStore((state) => state.loading)
  const staleSessionBinding = useStaleBrowserSessionBinding()
  const clientHydrated = useClientHydrated()
  return {
    owner,
    // During the first client hydration, keep the request-scoped SSR cache
    // identity. An unresolved auth bootstrap cannot make a credentialed read;
    // it switches to the credentialless public path only after settling.
    // A rotated browser session is different: hide old data immediately.
    anonymous: clientHydrated && (staleSessionBinding || (!loading && owner === null)),
  }
}

export const useNewsListQuery = (
  filters: NewsListFilters,
  options?: UseNewsListQueryOptions
): UseNewsListQueryResult => {
  const queryClient = useQueryClient()
  const normalized = normalizeNewsListFilters(filters)
  const { owner, anonymous } = useAnonymousReadMode()
  const epoch = getSessionEpoch()
  // The session check binds to the marker it was captured under. Capture it
  // again when the marker changes, so a session this tab re-confirms under a
  // new marker shows its feed again.
  const generation = useBrowserSessionGeneration()
  const { isCurrent: isCurrentSession } = useMemo(
    () => ({ isCurrent: captureSessionEpoch(epoch), generation }),
    [epoch, generation]
  )
  const queryKey = anonymous ? anonymousNewsListQueryKey(filters) : newsListQueryKey(filters)
  const { enabled = true, ...rest } = pickPrivateListControls(options)

  // The query closure is cheap and must follow the normalized filter object on
  // every render. Keeping it direct also avoids a stale placeholder/query
  // contract when a caller changes locale or page size in place.
  const queryFn = createNewsListQueryFn(queryClient, normalized, queryKey, owner, anonymous)

  // Read once per locale/page-size pair. SSR can hydrate an already-created
  // query with an empty/error result, in which case TanStack Query does not
  // apply `placeholderData`; the same snapshot is therefore also used below
  // as the final offline fallback.
  const persistedPage = useMemo(
    () =>
      !anonymous && isCurrentSession()
        ? readPersistedNewsPage(normalized.language, normalized.limit, owner)
        : null,
    [anonymous, normalized.language, normalized.limit, owner, isCurrentSession]
  )

  // Read from localStorage as fallback for offline mode
  const placeholderData = persistedPage
    ? {
        pages: [persistedPage],
        pageParams: [null],
      }
    : undefined

  const query = useInfiniteQuery<
    PaginatedResponse<NewsItem>,
    Error,
    InfiniteData<PaginatedResponse<NewsItem>, string | null>,
    NewsListQueryKey,
    string | null
  >({
    staleTime: 30_000,
    ...rest,
    queryKey,
    enabled: (anonymous || typeof window === "undefined" || owner !== null) && enabled,
    initialPageParam: null as string | null,
    getNextPageParam: getNewsNextPageParam,
    queryFn,
    placeholderData,
    meta: anonymous ? { ...rest.meta, persist: false } : rest.meta,
    // A tab can observe a changed origin-wide session before the auth broadcast
    // arrives. Do not expose its previously warm list through this observer.
    select: (data) => {
      if (!anonymous && !isCurrentSession()) return { pages: [], pageParams: [] }
      const fallbackData = persistedPage
        ? { pages: [persistedPage], pageParams: [null] }
        : { pages: [], pageParams: [] }
      if (!Array.isArray(data.pages)) return fallbackData

      const pages: PaginatedResponse<NewsItem>[] = []
      for (const page of data.pages) {
        const normalizedPage = ensurePaginatedResponse(page, normalized.limit)
        if (!normalizedPage) return fallbackData
        pages.push(normalizedPage)
      }
      return { ...data, pages }
    },
  })

  const news = useMemo(() => {
    if (!anonymous && !isCurrentSession()) return []
    const liveNews = mergeNewsPages(query.data?.pages)
    if (liveNews.length > 0 || !query.isError) return liveNews
    return persistedPage?.items ?? []
  }, [anonymous, persistedPage, query.data, query.isError, isCurrentSession])
  let pagination: PaginatedResponse<NewsItem> | null = null
  const queryData = query.data
  if (queryData) {
    pagination = getLatestNewsPage(queryData.pages)
  }

  useEffect(() => {
    if (
      anonymous ||
      !query.isSuccess ||
      query.isPlaceholderData ||
      !owner ||
      !isCurrentSession() ||
      getCurrentConfirmedUserId() !== owner
    )
      return
    new StorageItem<NewsItem[]>(
      `news:list:account:${encodeURIComponent(owner)}:${normalized.language}`
    ).set(news)
  }, [
    anonymous,
    news,
    normalized.language,
    query.isPlaceholderData,
    query.isSuccess,
    owner,
    isCurrentSession,
  ])

  return {
    ...query,
    news,
    pagination,
    queryKey,
  }
}

/**
 * Pre-fetch the first page of the news feed into the given QueryClient
 * for server-side rendering loaders. Mirrors `prefetchEventsListQuery`
 * (events.ts:261-272) — same cursor-pagination shape (`initialPageParam:
 * null`, `getNextPageParam: lastPage?.next_cursor ?? null`) so the SSR
 * pre-fetched page is the same identity that `useNewsListQuery` reads
 * on the client (per-request QueryClient via SsrRoot,).
 *
 * First page only — `prefetchInfiniteQuery` defaults to `pages: 1`.
 * Multi-page prefetch is possible via `{ pages: 2 }` but adds
 * 200-400ms per extra page to server-time, with diminishing LCP
 * return; sticks with first-page-only for the LCP-perf balance.
 *
 * Reuses `createNewsListQueryFn` (the same closure useNewsListQuery
 * builds inside `useMemo`) so ETag cache key resolution + 304-fallback
 * behaviour is shared across SSR + client paths.
 */
export const prefetchNewsListQuery = (queryClient: QueryClient, filters: NewsListFilters) => {
  const normalized = normalizeNewsListFilters(filters)
  const queryKey = newsListQueryKey(filters)
  const queryFn = createNewsListQueryFn(
    queryClient,
    normalized,
    queryKey,
    getCurrentConfirmedUserId()
  )

  return queryClient.prefetchInfiniteQuery({
    queryKey,
    queryFn,
    initialPageParam: null as string | null,
    getNextPageParam: getNewsNextPageParam,
  })
}

// ---------------------------------------------------------------------------
// NEWS DETAIL QUERY (factory extraction)
//
// Pulled out of `pages/NewsDetail.tsx`'s inline `useQuery` + local `fetchNews`
// helper so the same options shape is shared across:
//   - The component (`useQuery({ ...newsDetailQueryOptions(id, language) })`)
//   - The /news/$id route loader (`queryClient.ensureQueryData(...)`) for SSR
//     pre-fetch into the per-request QueryClient (SsrRoot).
//
// Query key includes language because the article body has `title`/`content`
// + locale fallbacks (`title_en`/`content_en`) — different language requests
// could resolve to different displayed content even when the underlying
// resource id is the same. Matches the prior in-component key shape so
// existing cache entries continue to hit.
// ---------------------------------------------------------------------------

const fetchNewsDetail = async (
  id: string,
  language: string,
  signal?: AbortSignal
): Promise<NewsItem> => {
  const response = await fetchNewsItem(id, { language, signal })
  if (response.status === 304) throw new Error("Not modified")
  if (!response.data) throw new Error("Item not found")
  return response.data
}

const fetchAnonymousNewsDetail = (id: string, language: string, signal?: AbortSignal) =>
  fetchAnonymousNewsItem(id, { language, signal })

export const newsDetailQueryOptions = (id: string, language: string, anonymous = false) => ({
  queryKey: anonymous
    ? (["news", "anonymous-detail", id, language] as const)
    : (["news", id, language] as const),
  queryFn: ({ signal }: { signal?: AbortSignal }) =>
    anonymous
      ? fetchAnonymousNewsDetail(id, language, signal)
      : fetchNewsDetail(id, language, signal),
  staleTime: 60_000,
  retry: 1,
  meta: anonymous ? { persist: false } : undefined,
})
