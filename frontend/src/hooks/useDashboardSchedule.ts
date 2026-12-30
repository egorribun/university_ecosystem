import { useTranslation } from "react-i18next"
import { useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query"

import api, { fetchAnonymousGroupSchedule } from "@/api/client"
import { etagCache } from "@/api/interceptors/etagCache"
import { useAnonymousReadMode } from "@/api/hooks/news"
import { resolveLang, type ResolvedLang } from "@/ssrTheme"
import { resolveLoaderLang } from "@/utils/loaderLang"
import type { User } from "@/types/User"

export type DashboardLesson = {
  id: string /*: was `number` — API ScheduleOut returns string */
  subject: string
  teacher: string | null
  room: string | null
  lesson_type: string
  /** The server's localized name for lesson_type. */
  lesson_type_display?: string | null
  weekday: string
  start_time: string
  end_time: string
  parity: "odd" | "even" | "both"
}

type ScheduleQueryKey = readonly [
  "dashboard",
  "schedule",
  User["role"] | null | undefined,
  string | number | null | undefined,
  ResolvedLang,
]
type AnonymousScheduleQueryKey = readonly [
  "dashboard",
  "anonymous-schedule",
  string | number | null | undefined,
  ResolvedLang,
]
type DashboardScheduleQueryKey = ScheduleQueryKey | AnonymousScheduleQueryKey

const createScheduleQueryKey = (
  role: User["role"] | null | undefined,
  groupId: string | number | null | undefined,
  language: ResolvedLang
): ScheduleQueryKey => ["dashboard", "schedule", role, groupId, language]

const createAnonymousScheduleQueryKey = (
  groupId: string | number | null | undefined,
  language: ResolvedLang
): AnonymousScheduleQueryKey => ["dashboard", "anonymous-schedule", groupId, language]

const ensureLessons = (payload: unknown): DashboardLesson[] => {
  if (!Array.isArray(payload)) {
    return []
  }
  return payload.filter(Boolean) as DashboardLesson[]
}

type DashboardSchedulePlaceholder = (previous: DashboardLesson[] | undefined) => DashboardLesson[]

const emptyDashboardSchedulePlaceholder: DashboardSchedulePlaceholder = () => []

// Exported for forward-compat with /dashboard SSR loader.
// Doesn't yet prefetch schedule server-side (loader has only role
// from JWT, not groupId — needs /users/me prefetch first to derive groupId).
//  may add /users/me to loader for full schedule SSR.
export const createScheduleQueryOptions = (
  queryClient: QueryClient,
  role: User["role"] | null | undefined,
  groupId: string | number | null | undefined,
  anonymous = false,
  language: ResolvedLang = resolveLoaderLang()
) => {
  const queryKey: DashboardScheduleQueryKey = anonymous
    ? createAnonymousScheduleQueryKey(groupId, language)
    : createScheduleQueryKey(role, groupId, language)

  return {
    queryKey,
    queryFn: async ({ signal }: { signal?: AbortSignal }) => {
      if (role !== "student" || !groupId) {
        return [] as DashboardLesson[]
      }

      const previous = queryClient.getQueryData<DashboardLesson[]>(queryKey)
      if (anonymous) {
        if (typeof groupId !== "string") return []
        const response = await fetchAnonymousGroupSchedule({ groupId, language, signal })
        if (!response.ok) {
          throw new Error(`Schedule request failed with status ${response.status}`)
        }
        return ensureLessons(await response.json())
      }

      const etagKey = `schedule:group:${groupId}:${language}`
      try {
        const response = await api.get<DashboardLesson[]>(`/schedule/${groupId}`, {
          signal,
          headers: { "Accept-Language": language },
          validateStatus: (status: number) => status === 304 || (status >= 200 && status < 300),
          etagCacheKey: etagKey,
        } as Parameters<typeof api.get>[1])

        if (response.status === 304) {
          if (previous) return previous
          etagCache.delete(etagKey)
          throw new Error("Received 304 Not Modified without cached dashboard schedule")
        }

        return ensureLessons(response.data)
      } catch (error) {
        if (signal?.aborted) {
          throw error
        }
        if (previous) {
          return previous
        }
        throw error
      }
    },
    enabled: role === "student" && Boolean(groupId),
    staleTime: 60_000,
    gcTime: 10 * 60_000,
    placeholderData: emptyDashboardSchedulePlaceholder,
    meta: anonymous ? { persist: false } : undefined,
  }
}

export const useDashboardSchedule = (
  role: User["role"] | null | undefined,
  groupId: string | number | null | undefined
) => {
  const queryClient = useQueryClient()
  const { anonymous } = useAnonymousReadMode()
  const { i18n: activeI18n } = useTranslation()
  const resolvedLanguage =
    globalThis.__ssrLangGetter__?.() ??
    (activeI18n.language ? resolveLang(activeI18n.language) : resolveLoaderLang())
  const queryOptions = createScheduleQueryOptions(
    queryClient,
    role,
    groupId,
    anonymous,
    resolvedLanguage
  )

  return useQuery(queryOptions)
}
