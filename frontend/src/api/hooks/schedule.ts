/**
 * @fileoverview SSR-safe queryOptions factories for the /schedule page.
 *
 * Extracted from `useScheduleData()` (frontend/src/hooks/
 * useScheduleData.ts) so the route loader can call `ensureQueryData()` /
 * `prefetchQuery()` against the same cache keys the runtime hook uses
 * (cache identity preserved pattern).
 *
 * Mirrors the events.ts:261-272 + news.ts factory placement
 * convention. The runtime hook continues to spread the factory result
 * via `useQuery({ ...factory(args) })` so its public API stays
 * unchanged.
 *
 * Usage:
 *
 * ```ts
 * // Loader (server-side prefetch)
 * loader: async ({ context }) =>
 *   Promise.allSettled([
 *     context.queryClient.ensureQueryData(scheduleGroupsQueryOptions()),
 *   ])
 *
 * // Hook (component-side consumer)
 * useQuery(scheduleGroupsQueryOptions())
 * ```
 */
import type { QueryFunctionContext } from "@tanstack/react-query"

import api, { fetchAnonymousGroupSchedule, fetchAnonymousScheduleGroups } from "@/api/client"
import { resolveAcceptLanguage } from "@/api/interceptors/language"
import { defaultQueryRetryDelay, shouldRetryQuery } from "./queryRetry"
import {
  type Lesson,
  type ScheduleGroup,
  scheduleGroupsQueryKey,
  scheduleQueryKey,
  type ActiveScheduleQueryKey,
  type InactiveScheduleQueryKey,
  type ScheduleGroupsQueryKey,
} from "@/components/schedule/scheduleUtils"

export const anonymousScheduleGroupsQueryKey = ["schedule", "anonymous-groups"] as const
export const anonymousScheduleQueryKey = (groupId: string) =>
  ["schedule", "anonymous-group", groupId] as const

type AnonymousScheduleGroupsQueryKey = typeof anonymousScheduleGroupsQueryKey
type AnonymousActiveScheduleQueryKey = ReturnType<typeof anonymousScheduleQueryKey>
type SchedulePageQueryKey =
  | readonly [...ActiveScheduleQueryKey, string]
  | InactiveScheduleQueryKey
  | readonly [...AnonymousActiveScheduleQueryKey, string]

/** Kept in sync with `useScheduleData`'s historical values. */
const QUERY_STALE_TIME_MS = 60_000
const QUERY_GC_TIME_MS = 5 * 60_000

/**
 * Pure factory for the `/groups` query.
 *
 * Used by `useScheduleData()` (runtime) AND the /schedule loader
 * (`routes/_auth/schedule.tsx`, SSR). queryKey + queryFn shape
 * preserved from the prior inline `useQuery` call so existing cache
 * entries hydrate cleanly.
 */
export const scheduleGroupsQueryOptions = (anonymous = false, language = "ru") => ({
  queryKey: (anonymous ? anonymousScheduleGroupsQueryKey : scheduleGroupsQueryKey) as
    ScheduleGroupsQueryKey | AnonymousScheduleGroupsQueryKey,
  queryFn: async ({
    signal,
  }: QueryFunctionContext<ScheduleGroupsQueryKey | AnonymousScheduleGroupsQueryKey>): Promise<
    ScheduleGroup[]
  > => {
    if (anonymous) {
      const response = await fetchAnonymousScheduleGroups({ language, signal })
      if (!response.ok) {
        throw new Error(`Schedule groups request failed with status ${response.status}`)
      }
      const data: unknown = await response.json()
      return Array.isArray(data) ? (data as ScheduleGroup[]) : []
    }
    const res = await api.get("/groups", { signal })
    return Array.isArray(res.data) ? (res.data as ScheduleGroup[]) : []
  },
  staleTime: QUERY_STALE_TIME_MS,
  gcTime: QUERY_GC_TIME_MS,
  networkMode: "online" as const,
  retry: shouldRetryQuery(2),
  retryDelay: defaultQueryRetryDelay,
  meta: anonymous ? { persist: false } : undefined,
})

/**
 * Pure factory for the `/schedule/{groupId}` query.
 *
 * The hook spreads this with `enabled: groupId != null`. SSR loaders
 * SHOULD pass a known-non-null `groupId` (e.g. derived from a
 * future /users/me prefetch) — until then, /schedule SSR prefetches
 * only the groups list (lessons fetch client-side).
 */
export const pageScheduleQueryOptions = (
  groupId: string | null,
  anonymous = false,
  language = "ru"
) => ({
  queryKey: (groupId != null
    ? anonymous
      ? ([...anonymousScheduleQueryKey(groupId), language] as const)
      : ([...scheduleQueryKey(groupId), language] as const)
    : (["schedule", "group", "none"] as const)) as SchedulePageQueryKey,
  queryFn: async ({ signal }: QueryFunctionContext<SchedulePageQueryKey>): Promise<Lesson[]> => {
    if (groupId == null) return []
    if (anonymous) {
      const response = await fetchAnonymousGroupSchedule({ groupId, language, signal })
      if (!response.ok) {
        throw new Error(`Schedule request failed with status ${response.status}`)
      }
      const data: unknown = await response.json()
      return Array.isArray(data) ? (data as Lesson[]) : []
    }
    const res = await api.get(`/schedule/${groupId}`, {
      signal,
      headers: { "Accept-Language": resolveAcceptLanguage(language) },
    })
    return Array.isArray(res.data) ? (res.data as Lesson[]) : []
  },
  enabled: groupId != null,
  staleTime: QUERY_STALE_TIME_MS,
  gcTime: QUERY_GC_TIME_MS,
  networkMode: "online" as const,
  retry: shouldRetryQuery(2),
  retryDelay: defaultQueryRetryDelay,
  meta: anonymous ? { persist: false } : undefined,
})
