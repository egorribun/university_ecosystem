import {
  CancelledError,
  onlineManager,
  useInfiniteQuery,
  useQuery,
  useQueryClient,
  useSuspenseQuery,
  type InfiniteData,
  type QueryClient,
  type UseInfiniteQueryOptions,
  type UseInfiniteQueryResult,
  type UseQueryOptions,
  type UseQueryResult,
  type UseSuspenseQueryResult,
} from "@tanstack/react-query"
import { useMemo, useSyncExternalStore } from "react"
import { useAuthBootstrapQueryGate } from "@/contexts/AuthBootstrapContext"
import * as v from "valibot"

import {
  allEventsApiV1EventsGet,
  myEventsApiV1EventsMyGet,
  myEventsPageApiV1EventsMyPageGet,
} from "@/api/generated/sdk.gen"
import type { AllEventsApiV1EventsGetData } from "@/api/generated/types.gen"
import type { Event } from "@/types/Event"
import type { PaginatedResponse } from "@/types/Pagination"
import type { ResolvedLang } from "@/ssrTheme"
import { StorageItem } from "@/utils/storage"
import { getConfirmedUserId } from "@/stores/authIdentity"
import {
  captureSessionEpoch,
  getBrowserSessionGeneration,
  getSessionEpoch,
} from "@/stores/sessionEpoch"
import { useAuthStore } from "@/stores/useAuthStore"
import { useSessionIdentity } from "@/hooks/useSessionIdentity"
import { hasActiveProfileBootstrap } from "@/hooks/auth/profileBootstrapActivity"
import { pickPrivateListControls, type PrivateListControls } from "./privateListControls"

export const EVENTS_PAGE_SIZE = 12

const getCurrentConfirmedUserId = () => getConfirmedUserId(useAuthStore.getState())

type EventsApiQuery = NonNullable<AllEventsApiV1EventsGetData["query"]>
export type EventsListOrder = NonNullable<EventsApiQuery["order"]>

export type EventsListFilters = {
  language: string
  is_active?: boolean | null
  search?: string
  location?: string
  limit?: number
  order?: EventsListOrder
}

type NormalizedEventsListFilters = {
  language: string
  is_active: boolean | null
  search: string
  location: string
  limit: number
  order?: EventsListOrder
}

const normalizeEventsListFilters = (filters: EventsListFilters): NormalizedEventsListFilters => {
  const normalizeBoolean = (value: boolean | null | undefined) =>
    typeof value === "boolean" ? value : null

  const normalizeLimit = (value: number | undefined) => {
    if (typeof value !== "number") return EVENTS_PAGE_SIZE
    if (!Number.isFinite(value)) return EVENTS_PAGE_SIZE
    if (value <= 0) return EVENTS_PAGE_SIZE
    return Math.floor(value)
  }

  return {
    language: filters.language,
    is_active: normalizeBoolean(filters.is_active ?? null),
    search: filters.search?.trim() ?? "",
    location: filters.location?.trim() ?? "",
    limit: normalizeLimit(filters.limit),
    ...(filters.order ? { order: filters.order } : {}),
  }
}

type EventsListQueryKeyTuple = readonly ["events", "list", NormalizedEventsListFilters]

export type EventsListQueryKey = EventsListQueryKeyTuple

const createEventsListEtagKey = (filters: NormalizedEventsListFilters) => {
  const activity = filters.is_active === null ? "all" : filters.is_active ? "active" : "archive"
  return [
    "events",
    "list",
    filters.language,
    activity,
    ...(filters.order ? [`order=${filters.order}`] : []),
    filters.search,
    filters.location,
    filters.limit,
  ].join(":")
}

export const eventsListQueryKey = (filters: EventsListFilters) => {
  const normalized = normalizeEventsListFilters(filters)
  return ["events", "list", normalized] as EventsListQueryKey
}

const ensurePaginatedResponse = (
  payload: PaginatedResponse<Event> | null | undefined,
  fallbackLimit: number
): PaginatedResponse<Event> => {
  if (!payload || typeof payload !== "object" || !Array.isArray(payload.items)) {
    throw new Error("Invalid events list response")
  }

  const items = payload.items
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

const ensureNumericResponseStatus = (status: unknown, errorMessage: string): number => {
  if (typeof status !== "number" || !Number.isFinite(status)) {
    throw new Error(errorMessage)
  }
  return status
}

const acceptsEventsResponseStatus = (status: number): boolean =>
  (status >= 200 && status < 300) || status === 304

const mergeEventPages = (pages: unknown): Event[] => {
  if (!Array.isArray(pages) || pages.length === 0) {
    return []
  }

  const positions = new Map<string, number>()
  const merged: Event[] = []

  for (const page of pages) {
    if (
      typeof page !== "object" ||
      page === null ||
      Array.isArray(page) ||
      !Array.isArray(page.items)
    ) {
      continue
    }
    for (const item of page.items) {
      if (
        typeof item !== "object" ||
        item === null ||
        Array.isArray(item) ||
        typeof item.id !== "string"
      ) {
        continue
      }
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

const createEventsListQueryFn =
  (
    queryClient: QueryClient,
    normalized: NormalizedEventsListFilters,
    queryKey: EventsListQueryKey,
    owner: string | null
  ) =>
  async ({ pageParam, signal }: { pageParam?: string | null; signal?: AbortSignal }) => {
    const currentEpoch = captureSessionEpoch()
    const ownsSession = () =>
      typeof window === "undefined" ||
      (owner !== null && currentEpoch() && getCurrentConfirmedUserId() === owner)
    if (!ownsSession()) throw new DOMException("Session changed", "AbortError")
    const etagKey = pageParam == null ? createEventsListEtagKey(normalized) : undefined
    const params: EventsApiQuery = {
      limit: normalized.limit,
      search: normalized.search,
      location: normalized.location,
    }
    if (normalized.order) {
      params.order = normalized.order
    }
    if (normalized.is_active !== null) {
      params.is_active = normalized.is_active
    }
    if (pageParam != null) {
      params.cursor = pageParam
    }

    const requestConfig = {
      query: params,
      signal,
      throwOnError: true as const,
      validateStatus: acceptsEventsResponseStatus,
      ...(etagKey ? { etagCacheKey: etagKey } : {}),
    }

    const response = await allEventsApiV1EventsGet(
      requestConfig as Parameters<typeof allEventsApiV1EventsGet>[0]
    )

    if (!ownsSession()) throw new DOMException("Session changed", "AbortError")
    const status = ensureNumericResponseStatus(
      response.status,
      "Unexpected events list response status"
    )

    if (status === 304) {
      const cached = queryClient.getQueryData<unknown>(queryKey)
      if (
        typeof cached !== "object" ||
        cached === null ||
        !("pages" in cached) ||
        !Array.isArray(cached.pages) ||
        cached.pages.length === 0
      ) {
        throw new Error("304 response has no cached events page")
      }
      return ensurePaginatedResponse(cached.pages[0], normalized.limit)
    }
    if (status < 200 || status >= 300) {
      throw new Error("Unexpected events list response status")
    }
    return ensurePaginatedResponse(response.data, normalized.limit)
  }

type UseEventsListQueryOptions = PrivateListControls<
  UseInfiniteQueryOptions<
    PaginatedResponse<Event>,
    Error,
    InfiniteData<PaginatedResponse<Event>, string | null>,
    EventsListQueryKey,
    string | null
  >
>

export type UseEventsListQueryResult = UseInfiniteQueryResult<
  InfiniteData<PaginatedResponse<Event>, string | null>,
  Error
> & {
  events: Event[]
  pagination: PaginatedResponse<Event> | null
  /** Events matching the server-side filters; the server counts them on the first page. */
  total: number | null
  queryKey: EventsListQueryKey
}

export const useEventsListQuery = (
  filters: EventsListFilters,
  options?: UseEventsListQueryOptions
): UseEventsListQueryResult => {
  const queryClient = useQueryClient()
  const { language, is_active, search, location, limit, order } = filters
  const normalized = useMemo(
    () => normalizeEventsListFilters({ language, is_active, search, location, limit, order }),
    [language, is_active, search, location, limit, order]
  )
  const owner = useAuthStore(getConfirmedUserId)
  const epoch = getSessionEpoch()
  // Another tab can replace the session marker without changing this tab's
  // user or epoch: render again so `select` below reads the live session, and
  // capture the marker again so a re-confirmed session shows the list again.
  const [, generation] = useSessionIdentity()
  const { isCurrent: isCurrentSession } = useMemo(
    () => ({ isCurrent: captureSessionEpoch(epoch), generation }),
    [epoch, generation]
  )
  const queryKey = useMemo(() => eventsListQueryKey(normalized), [normalized])
  const { enabled = true, ...rest } = pickPrivateListControls(options)
  const { blocked: bootstrapBlocked, cancelIfBlocked } = useAuthBootstrapQueryGate(
    queryClient,
    queryKey
  )

  const queryFn = useMemo(() => {
    const original = createEventsListQueryFn(queryClient, normalized, queryKey, owner)
    return async (args: Parameters<typeof original>[0]) => {
      cancelIfBlocked()
      return original(args)
    }
  }, [queryClient, normalized, queryKey, owner, cancelIfBlocked])

  // Legacy arrays cannot establish date order or pagination completeness.
  // Explicit-order feeds use their exact persisted React Query pages instead.
  const placeholderData = useMemo(() => {
    if (normalized.order !== undefined) return undefined
    if (!owner || !isCurrentSession() || getCurrentConfirmedUserId() !== owner) return undefined
    const activity =
      normalized.is_active === null ? "all" : normalized.is_active ? "active" : "archive"
    // StorageItem#get is itself fail-closed (including blocked browser storage
    // getters). Keeping this read path free of a second catch makes the
    // persistence contract single-owner and prevents an unexpected adapter
    // implementation from silently bypassing the typed fallback below.
    // Reject ownerless legacy snapshots; they cannot establish who may read them.
    const storage = new StorageItem<Event[]>(
      `events:list:account:${encodeURIComponent(owner)}:${normalized.language}:${activity}`
    )
    const items = storage.get()
    if (!Array.isArray(items) || items.length === 0) return undefined
    return {
      pages: [
        {
          items,
          total: items.length,
          limit: normalized.limit,
          cursor: null,
          next_cursor: null,
          has_more: false,
        },
      ],
      pageParams: [null],
    }
  }, [
    normalized.language,
    normalized.is_active,
    normalized.limit,
    normalized.order,
    owner,
    isCurrentSession,
  ])

  const query = useInfiniteQuery<
    PaginatedResponse<Event>,
    Error,
    InfiniteData<PaginatedResponse<Event>, string | null>,
    EventsListQueryKey,
    string | null
  >({
    ...rest,
    queryKey,
    enabled:
      (typeof window === "undefined" || owner !== null) &&
      enabled &&
      (typeof window === "undefined" || !bootstrapBlocked),
    initialPageParam: null as string | null,
    getNextPageParam: (lastPage: PaginatedResponse<Event>) => lastPage?.next_cursor ?? null,
    queryFn,
    placeholderData,
    // A tab can observe a changed origin-wide session before the auth broadcast
    // arrives. Do not expose its previously warm list through this observer.
    select: (data) => {
      if (!isCurrentSession()) return { pages: [], pageParams: [] }
      return data
    },
  })

  const events = useMemo(() => mergeEventPages(query.data?.pages), [query.data])
  const pagination = lastEventPage(query.data)
  const total = query.data?.pages?.[0]?.total ?? null

  return {
    ...query,
    events,
    pagination,
    total,
    queryKey,
  }
}

export const lastEventPage = (
  data: InfiniteData<PaginatedResponse<Event>, string | null> | undefined
): PaginatedResponse<Event> | null => data?.pages?.[data.pages.length - 1] ?? null

export const prefetchEventsListQuery = (queryClient: QueryClient, filters: EventsListFilters) => {
  const blocked = () =>
    typeof window !== "undefined" &&
    onlineManager.isOnline() &&
    hasActiveProfileBootstrap(queryClient)
  // Imperative route loaders can run before the provider mounts: never wait
  // for it here. Offline-first prefetch and SSR keep their existing behavior.
  if (blocked()) return Promise.resolve()
  const normalized = normalizeEventsListFilters(filters)
  const queryKey = eventsListQueryKey(filters)
  const original = createEventsListQueryFn(
    queryClient,
    normalized,
    queryKey,
    getCurrentConfirmedUserId()
  )
  const queryFn = async (args: Parameters<typeof original>[0]) => {
    // A failed offline-first request may resume on reconnect without calling
    // prefetchEventsListQuery again. Cancel its exact attempt before transport.
    if (blocked()) {
      void queryClient.cancelQueries({ queryKey, exact: true })
      void queryClient.invalidateQueries({ queryKey, exact: true, refetchType: "none" })
      throw new CancelledError({ revert: true })
    }
    return original(args)
  }

  return queryClient.prefetchInfiniteQuery({
    queryKey,
    queryFn,
    initialPageParam: null as string | null,
    getNextPageParam: (lastPage: PaginatedResponse<Event>) => lastPage?.next_cursor ?? null,
  })
}

export type MyEventsQueryParams = {
  language: string
  userId?: string | null
}

type NormalizedMyEventsParams = {
  language: string
  userId: string | null
}

const normalizeMyEventsParams = (params: MyEventsQueryParams): NormalizedMyEventsParams => ({
  language: params.language,
  userId: params.userId ?? null,
})

type MyEventsQueryKeyTuple = readonly ["events", "my", NormalizedMyEventsParams]

type MyEventsQueryKey = MyEventsQueryKeyTuple

const createMyEventsEtagKey = (params: NormalizedMyEventsParams) =>
  ["events", "my", params.language, params.userId ?? "anon"].join(":")

export const myEventsQueryKey = (params: MyEventsQueryParams) => {
  const normalized = normalizeMyEventsParams(params)
  return ["events", "my", normalized] as MyEventsQueryKey
}

type UseMyEventsQueryOptions = Omit<
  UseQueryOptions<Event[], Error, Event[], MyEventsQueryKey>,
  "queryKey" | "queryFn"
>

export type UseMyEventsQueryResult = UseQueryResult<Event[], Error> & {
  queryKey: MyEventsQueryKey
}

export const useMyEventsQuery = (
  params: MyEventsQueryParams,
  options?: UseMyEventsQueryOptions
): UseMyEventsQueryResult => {
  const queryClient = useQueryClient()
  const normalized = normalizeMyEventsParams(params)
  const queryKey: MyEventsQueryKey = ["events", "my", normalized]
  const { enabled = true, ...rest } = options ?? {}
  const effectiveEnabled = enabled && normalized.userId != null

  const placeholderData = useMemo(() => {
    if (typeof window === "undefined" || normalized.userId == null) return undefined
    // StorageItem#get is itself fail-closed (including blocked browser storage
    // getters). Keeping this read path free of a second catch makes the
    // persistence contract single-owner and preserves the typed fallback.
    const storage = new StorageItem<Event[]>(
      `events:my:${normalized.language}:${normalized.userId}`
    )
    const items = storage.get()
    return Array.isArray(items) ? items : undefined
  }, [normalized.language, normalized.userId])

  const query = useQuery<Event[], Error, Event[], MyEventsQueryKey>({
    queryKey,
    enabled: effectiveEnabled,
    placeholderData,
    queryFn: async ({ signal }) => {
      const etagKey = createMyEventsEtagKey(normalized)
      const config = {
        signal,
        throwOnError: true as const,
        validateStatus: acceptsEventsResponseStatus,
        etagCacheKey: etagKey,
      }

      const response = await myEventsApiV1EventsMyGet(
        config as Parameters<typeof myEventsApiV1EventsMyGet>[0]
      )
      const status = ensureNumericResponseStatus(
        response.status,
        "Unexpected my-events response status"
      )

      if (status === 304) {
        const cached = queryClient.getQueryData<unknown>(queryKey)
        if (!Array.isArray(cached)) {
          throw new Error("304 response has no cached my-events data")
        }
        return cached as Event[]
      }
      if (status < 200 || status >= 300) {
        throw new Error("Unexpected my-events response status")
      }
      if (!Array.isArray(response.data)) {
        throw new Error("Invalid my-events response")
      }

      return response.data as Event[]
    },
    ...rest,
  })

  return {
    ...query,
    queryKey,
  }
}

// ---------------------------------------------------------------------------
// Suspense-compatible event query.
//
// Use inside a <Suspense> boundary when offline fallback and conditional
// fetching (enabled) are NOT needed.  `data` is guaranteed defined — no
// loading/error states to handle in the component.
//
// NOTE: useSuspenseQuery does NOT support `enabled`, `placeholderData`, or
// `throwOnError`.  If you need offline fallback, use useMyEventsQuery instead.
// ---------------------------------------------------------------------------

type MySuspenseEventsParams = {
  language: string
  userId: string
}

export type UseSuspenseMyEventsResult = UseSuspenseQueryResult<Event[], Error> & {
  queryKey: MyEventsQueryKey
}

export const useSuspenseMyEventsQuery = (
  params: MySuspenseEventsParams
): UseSuspenseMyEventsResult => {
  const queryClient = useQueryClient()
  const normalized = normalizeMyEventsParams(params)
  const queryKey: MyEventsQueryKey = ["events", "my", normalized]

  const query = useSuspenseQuery<Event[], Error, Event[], MyEventsQueryKey>({
    queryKey,
    queryFn: async ({ signal }) => {
      const etagKey = createMyEventsEtagKey(normalized)
      const config = {
        signal,
        throwOnError: true as const,
        validateStatus: acceptsEventsResponseStatus,
        etagCacheKey: etagKey,
      }

      const response = await myEventsApiV1EventsMyGet(
        config as Parameters<typeof myEventsApiV1EventsMyGet>[0]
      )
      const status = ensureNumericResponseStatus(
        response.status,
        "Unexpected my-events response status"
      )

      if (status === 304) {
        const cached = queryClient.getQueryData<unknown>(queryKey)
        if (!Array.isArray(cached)) {
          throw new Error("304 response has no cached my-events data")
        }
        return cached as Event[]
      }
      if (status < 200 || status >= 300) {
        throw new Error("Unexpected my-events response status")
      }
      if (!Array.isArray(response.data)) {
        throw new Error("Invalid my-events response")
      }

      return response.data as Event[]
    },
  })

  return {
    ...query,
    queryKey,
  }
}

export type MyEventsPageParams = {
  language: ResolvedLang
  sort: "newest_desc" | "popular" | "upcoming"
  cursor: string | null
  category?: "lecture" | "seminar" | "conference" | "workshop" | "social" | "sport" | "other"
  dateRange?: "today" | "week" | "month"
  dateAnchor?: string
  upcomingAfter?: string
}

export type MyEventsPage = {
  items: Event[]
  total: null
  limit: number
  cursor: string | null
  next_cursor: string | null
  has_more: boolean
}

type MyEventsPageKey = readonly [
  "events",
  "my-page-v2",
  { owner: string | null; epoch: number; generation: string | null; params: MyEventsPageParams },
]

const boundedCursor = v.pipe(v.string(), v.minLength(1), v.maxLength(1024))
const optionalEventText = v.optional(v.nullable(v.string()))
const eventTimestamp = v.pipe(
  v.string(),
  v.check((value) => Number.isFinite(Date.parse(value)))
)
const MyEventsPageSchema = v.object({
  items: v.array(
    v.looseObject({
      id: v.pipe(v.string(), v.minLength(1)),
      title: v.string(),
      created_at: eventTimestamp,
      created_by: v.unknown(),
      starts_at: eventTimestamp,
      ends_at: eventTimestamp,
      is_active: v.boolean(),
      is_registered: v.literal(true),
      participant_count: v.pipe(v.number(), v.integer(), v.minValue(0)),
      my_qr_token: v.nullable(v.pipe(v.string(), v.minLength(1))),
      description: optionalEventText,
      description_en: optionalEventText,
      title_en: optionalEventText,
      event_type: optionalEventText,
      event_type_en: optionalEventText,
      location: optionalEventText,
      location_en: optionalEventText,
      speaker: optionalEventText,
      image_url: optionalEventText,
      image_url_optimized: optionalEventText,
    })
  ),
  total: v.null_(),
  limit: v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(100)),
  cursor: v.nullable(boundedCursor),
  next_cursor: v.nullable(boundedCursor),
  has_more: v.boolean(),
})

type MyEventsPageOptions = PrivateListControls<
  UseQueryOptions<MyEventsPage, Error, MyEventsPage | undefined, MyEventsPageKey>
>

/** A single private page; never hydrate it from a legacy complete-list snapshot. */
export const useMyEventsPageQuery = (params: MyEventsPageParams, options?: MyEventsPageOptions) => {
  const owner = useAuthStore(getConfirmedUserId)
  const epoch = getSessionEpoch()
  const generation = getBrowserSessionGeneration()
  // Render again when another tab changes the session marker.
  useSessionIdentity()
  const isCurrentSession = captureSessionEpoch(epoch)
  const ownsSession = () =>
    typeof window !== "undefined" &&
    owner !== null &&
    isCurrentSession() &&
    getCurrentConfirmedUserId() === owner
  const queryKey: MyEventsPageKey = ["events", "my-page-v2", { owner, epoch, generation, params }]
  const { enabled = true, ...rest } = pickPrivateListControls(options)

  return useQuery<MyEventsPage, Error, MyEventsPage | undefined, MyEventsPageKey>({
    ...rest,
    queryKey,
    enabled: typeof window !== "undefined" && owner !== null && enabled,
    queryFn: async ({ signal }) => {
      if (!ownsSession()) throw new DOMException("Session changed", "AbortError")
      const query = {
        limit: EVENTS_PAGE_SIZE,
        sort: params.sort,
        lang: params.language,
        ...(params.cursor === null ? {} : { cursor: params.cursor }),
        ...(params.category ? { category: params.category } : {}),
        ...(params.dateRange ? { date_range: params.dateRange } : {}),
        ...(params.dateAnchor ? { date_anchor: params.dateAnchor } : {}),
        ...(params.upcomingAfter ? { upcoming_after: params.upcomingAfter } : {}),
      }
      // Propagate non-2xx responses as errors rather than resolving `{ data: undefined }`.
      const config = {
        query,
        headers: { "Cache-Control": "no-store", "Accept-Language": params.language },
        signal,
        throwOnError: true,
        validateStatus: (status: number) => status >= 200 && status < 300,
      }
      const response = await myEventsPageApiV1EventsMyPageGet(
        config as unknown as Parameters<typeof myEventsPageApiV1EventsMyPageGet>[0]
      )
      if (!ownsSession()) throw new DOMException("Session changed", "AbortError")
      const status = ensureNumericResponseStatus(
        response.status,
        "Unexpected my-events page status"
      )
      if (status < 200 || status >= 300) throw new Error("Unexpected my-events page status")
      const parsed = v.safeParse(MyEventsPageSchema, response.data)
      if (!parsed.success) throw new Error("Invalid my-events page response")
      const page = parsed.output
      if (
        page.limit !== EVENTS_PAGE_SIZE ||
        page.cursor !== params.cursor ||
        page.items.length > EVENTS_PAGE_SIZE ||
        (page.has_more
          ? page.next_cursor === null || page.next_cursor === params.cursor
          : page.next_cursor !== null)
      ) {
        throw new Error("Invalid my-events page response")
      }
      return page as MyEventsPage
    },
    gcTime: 0,
    meta: { ...rest.meta, persist: false },
    refetchOnMount: "always",
    select: (page) => (ownsSession() ? page : undefined),
  })
}

// ---------------------------------------------------------------------------
// EVENT DETAIL QUERY (factory extraction)
// ---------------------------------------------------------------------------

type EventDetailQueryKey = readonly ["events", "detail", string, ResolvedLang]

export type UseEventDetailQueryResult = UseQueryResult<Event, Error>

const EventDetailResponseSchema = v.looseObject({
  id: v.pipe(v.string(), v.minLength(1)),
  title: v.string(),
  created_at: v.string(),
  created_by: v.unknown(),
  starts_at: v.string(),
  ends_at: v.string(),
  is_active: v.boolean(),
})

const isEventDetailPayload = (value: unknown): value is Event =>
  v.safeParse(EventDetailResponseSchema, value).success

/**
 * Pure query options factory for a single event id and normalized language. Used by both:
 *
 *   - `useEventDetailQuery` (component context, with `enabled: !!id` guard)
 *   - `/events/$id` route loader for SSR pre-fetch via
 *     `queryClient.ensureQueryData(eventDetailQueryOptions(params.id, language))`
 *
 * The same language is part of the cache key and explicit API query so a saved user preference cannot put another locale's response under this entry.
 *
 * Caller is responsible for passing a defined id. The route loader path
 * always has a defined `params.id` (TanStack Router params validation);
 * the hook path handles `undefined` separately via the `enabled` guard.
 *
 * `staleTime: 60_000` matches the prior in-hook config; retry 1 limits
 * SSR loader latency on network blips. Dynamic-imported SDK keeps the
 * detail-route bundle lean — hot path on /events/$id only.
 */
export const eventDetailQueryOptions = (id: string, language: ResolvedLang) => ({
  queryKey: ["events", "detail", id, language] as EventDetailQueryKey,
  queryFn: async ({ signal }: { signal?: AbortSignal }): Promise<Event> => {
    const { getEventApiV1EventsEventIdGet } = await import("@/api/generated/sdk.gen")
    const response = await getEventApiV1EventsEventIdGet({
      path: { event_id: id },
      query: { lang: language },
      signal,
      throwOnError: true,
      validateStatus: (status: number) => status >= 200 && status < 300,
    })
    const status = ensureNumericResponseStatus(
      response.status,
      "Unexpected event detail response status"
    )
    if (status < 200 || status >= 300) {
      throw new Error("Unexpected event detail response status")
    }

    if (!isEventDetailPayload(response.data)) {
      throw new Error("Invalid event detail response")
    }
    return response.data
  },
  staleTime: 60_000,
  retry: 1,
})

export const useEventDetailQuery = (
  id: string | undefined,
  language: ResolvedLang,
  options?: Omit<UseQueryOptions<Event, Error, Event, EventDetailQueryKey>, "queryKey" | "queryFn">
): UseEventDetailQueryResult => {
  const baseOptions = eventDetailQueryOptions(id ?? "", language)
  return useQuery<Event, Error, Event, EventDetailQueryKey>({
    ...baseOptions,
    enabled: !!id,
    ...options,
  })
}

// ---------------------------------------------------------------------------
// EVENT NAVIGATION
// Reads from cached events list to determine prev/next event.
// Pattern source: hooks/useArticleNavigation.ts
// ---------------------------------------------------------------------------

interface EventNav {
  prevId: string | null
  nextId: string | null
  prevTitle: string | null
  nextTitle: string | null
}

function createEventNavigationStore(queryClient: QueryClient, sessionIsCurrent: boolean) {
  const readQueries = () =>
    queryClient.getQueriesData<{
      pages?: Array<{ items?: Event[] }>
    }>({
      queryKey: ["events", "list"],
    })

  let snapshot: ReturnType<typeof readQueries> = []

  const getSnapshot = () => {
    if (!sessionIsCurrent) return snapshot

    const next = readQueries()
    const unchanged =
      next.length === snapshot.length &&
      next.every(([key, data], index) => {
        const previous = snapshot[index]
        return previous?.[0] === key && previous?.[1] === data
      })

    if (!unchanged) snapshot = next
    return snapshot
  }

  const subscribe = (listener: () => void) => {
    if (!sessionIsCurrent) return () => undefined

    return queryClient.getQueryCache().subscribe((event) => {
      const key = event.query.queryKey
      if (key[0] === "events" && key[1] === "list") listener()
    })
  }

  return { getSnapshot, subscribe }
}

export function useEventNavigation(currentId: string): EventNav {
  const queryClient = useQueryClient()
  const [, , currentBrowserSession] = useSessionIdentity()
  const sessionIsCurrent = typeof window === "undefined" || currentBrowserSession !== false

  const store = useMemo(
    () => createEventNavigationStore(queryClient, sessionIsCurrent),
    [queryClient, sessionIsCurrent]
  )

  const queries = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)

  return useMemo(() => {
    const fallback: EventNav = { prevId: null, nextId: null, prevTitle: null, nextTitle: null }
    if (!sessionIsCurrent) return fallback

    const allItems: Event[] = queries.flatMap(
      ([, data]) =>
        data?.pages?.flatMap((page) => page.items ?? new Array<Event>()) ?? new Array<Event>()
    )

    // Deduplicate preserving order
    const seen = new Set<string>()
    const orderedById = new Map<string, Event>()
    for (const item of allItems) {
      if (!seen.has(item.id)) {
        seen.add(item.id)
        orderedById.set(item.id, item)
      }
    }
    const ordered = Array.from(orderedById.values())

    const currentIndex = ordered.findIndex((e) => e.id === currentId)
    if (currentIndex === -1) return fallback

    // `currentIndex` is known to be in bounds above. Indexing with nullish
    // fallback keeps the boundary contract explicit without duplicating
    // arithmetic comparisons that can drift from the array semantics.
    const prev = ordered[currentIndex - 1] ?? null
    const next = ordered[currentIndex + 1] ?? null

    return {
      prevId: prev?.id ?? null,
      nextId: next?.id ?? null,
      prevTitle: prev?.title ?? null,
      nextTitle: next?.title ?? null,
    }
  }, [queries, currentId, sessionIsCurrent])
}
