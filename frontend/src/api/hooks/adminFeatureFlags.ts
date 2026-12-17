import {
  queryOptions,
  useQuery,
  type QueryFunctionContext,
  type UseQueryOptions,
  type UseQueryResult,
} from "@tanstack/react-query"

import api from "@/api/client"
import type { FeatureFlag } from "@/types/Admin"

/**
 * @fileoverview SSR-safe queryOptions factory for the /admin/feature-flags
 * page. Closes long-standing deferral.
 *
 * Mirrors events.ts + schedule.ts + users.ts + sessions.ts
 * placement convention (`frontend/src/api/hooks/<name>.ts`).
 *
 * Before: AdminFeatureFlags.tsx consumed `GET /admin/feature-flags` via
 * raw `api.get` inside `useCallback fetchFlags` + `useState/useEffect`.
 * The API is intentionally read-only: flag definitions are managed through
 * the reviewed GitOps workflow, not optimistic browser mutations.
 *
 * Cache identity: `adminFeatureFlagsQueryKey = ["admin", "feature-flags"]`.
 */

export const adminFeatureFlagsQueryKey = ["admin", "feature-flags"] as const

export type AdminFeatureFlagsQueryKey = typeof adminFeatureFlagsQueryKey

/** Activity.ts pattern — staleTime + gcTime only; retry behaviour
 * delegated to QueryClient (matches previous inline useQuery defaults). */
const QUERY_STALE_TIME_MS = 30_000
const QUERY_GC_TIME_MS = 5 * 60_000

/**
 * Pure factory for the `GET /admin/feature-flags` query.
 */
export const adminFeatureFlagsQueryOptions = () =>
  queryOptions({
    queryKey: adminFeatureFlagsQueryKey,
    queryFn: async ({
      signal,
    }: QueryFunctionContext<AdminFeatureFlagsQueryKey>): Promise<FeatureFlag[]> => {
      const { data } = await api.get<FeatureFlag[]>("/admin/feature-flags", { signal })
      return Array.isArray(data) ? data : []
    },
    staleTime: QUERY_STALE_TIME_MS,
    gcTime: QUERY_GC_TIME_MS,
    meta: { persist: false },
  })

type UseAdminFeatureFlagsOptions = Omit<
  UseQueryOptions<FeatureFlag[], Error, FeatureFlag[], AdminFeatureFlagsQueryKey>,
  "queryKey" | "queryFn"
>

/**
 * Component-side hook for the feature-flags list. Thin wrapper around
 * `useQuery(adminFeatureFlagsQueryOptions())`.
 */
export const useAdminFeatureFlagsQuery = (
  options?: UseAdminFeatureFlagsOptions
): UseQueryResult<FeatureFlag[], Error> =>
  useQuery({ ...adminFeatureFlagsQueryOptions(), ...options })

export type { FeatureFlag }
