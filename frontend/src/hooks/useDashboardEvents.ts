import { useMemo } from "react"
import { useTranslation } from "react-i18next"
import {
  useQuery,
  useQueryClient,
  type QueryClient,
  type QueryFunction,
} from "@tanstack/react-query"

import api, { type ApiRequestConfig } from "@/api/client"
import { etagCache } from "@/api/interceptors/etagCache"
import { resolveLang, type ResolvedLang } from "@/ssrTheme"
import { resolveLoaderLang } from "@/utils/loaderLang"
import type { Event } from "@/types/Event"
import type { PaginatedResponse } from "@/types/Pagination"

/** Snapshots stored before the end was kept lack `ends_at`; such an event counts as one instant. */
export type DashboardEvent = Pick<Event, "id" | "title" | "starts_at" | "location"> &
  Partial<Pick<Event, "ends_at">>
export type DashboardEventsSnapshot = { items: DashboardEvent[] }

export const dashboardEventsQueryKey = ["dashboard", "events"] as const

const DASHBOARD_EVENTS_QUERY_KEYS: Record<
  ResolvedLang,
  readonly ["dashboard", "events", ResolvedLang]
> = {
  ru: ["dashboard", "events", "ru"],
  en: ["dashboard", "events", "en"],
}

export type DashboardEventsQueryKey = (typeof DASHBOARD_EVENTS_QUERY_KEYS)[ResolvedLang]

export const createDashboardEventsQueryKey = (language: ResolvedLang): DashboardEventsQueryKey =>
  DASHBOARD_EVENTS_QUERY_KEYS[language]

const createDashboardEventsEtagKey = (language: ResolvedLang) => `dashboard:events:${language}`

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const toDashboardEvent = (event: DashboardEvent): DashboardEvent => ({
  id: event.id,
  title: event.title,
  starts_at: event.starts_at,
  ...(event.ends_at === undefined ? {} : { ends_at: event.ends_at }),
  ...(event.location === undefined ? {} : { location: event.location }),
})

/** Validate and project cached or serialized data onto the dashboard display contract. */
export function projectDashboardEventsSnapshot(
  value: unknown
): DashboardEventsSnapshot | undefined {
  if (!isRecord(value) || !Array.isArray(value.items)) return undefined

  const items: DashboardEvent[] = []
  for (const item of value.items) {
    if (!isRecord(item)) return undefined
    const { id, title, starts_at: startsAt, ends_at: endsAt, location } = item
    if (
      typeof id !== "string" ||
      typeof title !== "string" ||
      typeof startsAt !== "string" ||
      (endsAt !== undefined && typeof endsAt !== "string") ||
      (location !== undefined && location !== null && typeof location !== "string")
    ) {
      return undefined
    }
    items.push({
      id,
      title,
      starts_at: startsAt,
      ...(endsAt === undefined ? {} : { ends_at: endsAt }),
      ...(location === undefined ? {} : { location }),
    })
  }

  return { items }
}

const ensureEventList = (payload: PaginatedResponse<Event> | null | undefined): Event[] => {
  if (!payload) {
    return []
  }
  const items = Array.isArray(payload.items) ? payload.items : []
  return items.filter(Boolean)
}

const sortEventsByStart = (items: Event[]): Event[] => {
  return [...items]
    .filter((event) => Boolean(event.starts_at))
    .sort((a, b) => String(a.starts_at).localeCompare(String(b.starts_at)))
    .slice(0, 30)
}

const getSafePrevious = (queryClient: QueryClient, queryKey: DashboardEventsQueryKey) =>
  projectDashboardEventsSnapshot(queryClient.getQueryData(queryKey))

const createEventsQueryFn = (
  queryClient: QueryClient,
  language: ResolvedLang
): QueryFunction<DashboardEventsSnapshot, DashboardEventsQueryKey> => {
  const queryKey = createDashboardEventsQueryKey(language)
  const etagKey = createDashboardEventsEtagKey(language)
  return async ({ signal }) => {
    try {
      const config: ApiRequestConfig = {
        params: { is_active: true, limit: 50, lang: language },
        signal,
        validateStatus: (status: number) => status === 304 || (status >= 200 && status < 300),
        etagCacheKey: etagKey,
      }
      const response = await api.get<PaginatedResponse<Event>>("/events", config)

      if (response.status === 304) {
        const previous = getSafePrevious(queryClient, queryKey)
        if (previous) return previous
        etagCache.delete(etagKey)
        throw new Error("Received 304 Not Modified without cached dashboard events")
      }

      const items = sortEventsByStart(ensureEventList(response.data)).map(toDashboardEvent)
      return { items }
    } catch (error) {
      if (signal.aborted) throw error
      const fallback = getSafePrevious(queryClient, queryKey)
      if (fallback) return fallback
      throw error
    }
  }
}

export const createDashboardEventsQueryOptions = (
  queryClient: QueryClient,
  language: ResolvedLang = resolveLoaderLang()
) => {
  const queryKey = createDashboardEventsQueryKey(language)
  const queryFn = createEventsQueryFn(queryClient, language)

  return {
    queryKey,
    queryFn,
    select: (snapshot: DashboardEventsSnapshot) => snapshot.items,
    placeholderData: (previous: DashboardEventsSnapshot | undefined) => previous,
    staleTime: 2 * 60_000,
    gcTime: 30 * 60_000,
  } as const
}

export const useDashboardEvents = (language?: ResolvedLang) => {
  const queryClient = useQueryClient()
  const { i18n: activeI18n } = useTranslation()
  const resolvedLanguage =
    language ??
    globalThis.__ssrLangGetter__?.() ??
    (activeI18n?.language ? resolveLang(activeI18n.language) : resolveLoaderLang())

  const queryOptions = useMemo(
    () => createDashboardEventsQueryOptions(queryClient, resolvedLanguage),
    [queryClient, resolvedLanguage]
  )

  return useQuery(queryOptions)
}

/** Marks the dashboard's events widget stale after an event is created, changed or deleted. */
export const invalidateDashboardEvents = (queryClient: QueryClient) =>
  queryClient.invalidateQueries({ queryKey: dashboardEventsQueryKey })

export const prefetchDashboardEvents = (queryClient: QueryClient, language?: ResolvedLang) =>
  queryClient.prefetchQuery(createDashboardEventsQueryOptions(queryClient, language))
