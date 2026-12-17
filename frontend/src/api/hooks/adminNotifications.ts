import {
  queryOptions,
  useQuery,
  type QueryClient,
  type UseQueryOptions,
  type UseQueryResult,
} from "@tanstack/react-query"

import { fetchDeadLetterQueue } from "@/api/notifications"

/**
 * @fileoverview SSR-safe queryOptions factory for the dead-letter queue
 * used by the AdminNotifications page.
 *
 * The queryKey shape is `["admin", "notifications", "dead-letter"]`; mutation
 * paths (retry / purge / invalidate-on-success) invalidate the same key.
 *
 * Topics-related fetches (`fetchAdminUserTopics` + `updateAdminUserTopics`)
 * stay imperative inside the page (they're tied to a user-id input that
 * doesn't fit naturally into a TanStack Query slot; their existing
 * useState-based flow is preserved).
 */

export const adminDeadLetterQueueQueryKey = ["admin", "notifications", "dead-letter"] as const

export type AdminDeadLetterQueueQueryKey =
  | typeof adminDeadLetterQueueQueryKey
  | readonly [...typeof adminDeadLetterQueueQueryKey, AdminDeadLetterQueuePageParams]

export const ADMIN_DEAD_LETTER_PAGE_SIZE = 20
export const ADMIN_DEAD_LETTER_MAX_OFFSET = 10_000
export const ADMIN_DEAD_LETTER_MAX_PAGE_COUNT =
  Math.floor(ADMIN_DEAD_LETTER_MAX_OFFSET / ADMIN_DEAD_LETTER_PAGE_SIZE) + 1

export const getAdminDeadLetterPageCount = (total: number): number =>
  Math.max(
    1,
    Math.min(
      ADMIN_DEAD_LETTER_MAX_PAGE_COUNT,
      Math.ceil(Math.max(0, total) / ADMIN_DEAD_LETTER_PAGE_SIZE)
    )
  )

export const hasNextAdminDeadLetterPage = (
  offset: number,
  loadedCount: number,
  total: number
): boolean =>
  offset + ADMIN_DEAD_LETTER_PAGE_SIZE <= ADMIN_DEAD_LETTER_MAX_OFFSET &&
  offset + loadedCount < total

export type AdminDeadLetterQueuePageParams = { limit: number; offset: number }

export type AdminDeadLetterQueueData = Awaited<ReturnType<typeof fetchDeadLetterQueue>>

/** Activity.ts pattern — staleTime + gcTime only; retry behaviour
 * delegated to QueryClient (preserves previous inline useQuery defaults
 * EXACTLY — the inline pattern had no retry override, so the page's
 * QueryClient default applied. Adding retry here would surface 500-mock
 * errors only after retries complete, breaking findByText timeouts in
 * AdminNotifications.test.tsx). */
const QUERY_STALE_TIME_MS = 30_000
const QUERY_GC_TIME_MS = 5 * 60_000

/**
 * Pure factory for the dead-letter queue. Delegates to existing
 * `fetchDeadLetterQueue()` helper in `@/api/notifications` for fetch
 * semantics (route, error shaping, response normalisation).
 *
 * AbortSignal propagation: `fetchDeadLetterQueue` has the signature
 * `(params?, signal?)` (see `@/api/notifications`) and the queryFn forwards
 * the TanStack Query AbortSignal so route unmounts and refetch-replacement
 * cancel in-flight axios requests cleanly.
 */
export const adminDeadLetterQueueQueryOptions = (params?: AdminDeadLetterQueuePageParams) =>
  queryOptions({
    queryKey:
      !params || (params.offset === 0 && params.limit === ADMIN_DEAD_LETTER_PAGE_SIZE)
        ? adminDeadLetterQueueQueryKey
        : ([...adminDeadLetterQueueQueryKey, params] as const),
    queryFn: async ({ signal }): Promise<AdminDeadLetterQueueData> => {
      return fetchDeadLetterQueue(params, signal)
    },
    staleTime: QUERY_STALE_TIME_MS,
    gcTime: QUERY_GC_TIME_MS,
    meta: { persist: false },
  })

type UseAdminDeadLetterQueueOptions = Omit<
  UseQueryOptions<
    AdminDeadLetterQueueData,
    Error,
    AdminDeadLetterQueueData,
    AdminDeadLetterQueueQueryKey
  >,
  "queryKey" | "queryFn"
>

/**
 * Component-side hook for the dead-letter queue. Thin wrapper around
 * `useQuery(adminDeadLetterQueueQueryOptions())`.
 */
export const useAdminDeadLetterQueueQuery = (
  options?: UseAdminDeadLetterQueueOptions
): UseQueryResult<AdminDeadLetterQueueData, Error> =>
  useQuery({ ...adminDeadLetterQueueQueryOptions(), ...options })

/**
 * Invalidate the dead-letter queue cache after a mutation (retry / purge).
 * Mirrors `invalidateSessions` pattern.
 */
export const invalidateAdminDeadLetterQueue = async (queryClient: QueryClient) => {
  await queryClient.invalidateQueries({ queryKey: adminDeadLetterQueueQueryKey })
}
