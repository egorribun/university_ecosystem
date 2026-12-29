import { useTranslation } from "react-i18next"
import { useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query"

import api, { fetchAnonymousGroupSchedule, type ApiRequestConfig } from "@/api/client"
import { etagCache } from "@/api/interceptors/etagCache"
import { useAnonymousReadMode } from "@/api/hooks/news"
import { resolveLang } from "@/ssrTheme"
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
  string,
]
type AnonymousScheduleQueryKey = readonly [
  "dashboard",
  "anonymous-schedule",
  string | number | null | undefined,
  string,
]
type DashboardScheduleQueryKey = ScheduleQueryKey | AnonymousScheduleQueryKey

const createScheduleQueryKey = (
  role: User["role"] | null | undefined,
  groupId: string | number | null | undefined,
  language: string
): ScheduleQueryKey => ["dashboard", "schedule", role, groupId, language]

const createAnonymousScheduleQueryKey = (
  groupId: string | number | null | undefined,
  language: string
): AnonymousScheduleQueryKey => ["dashboard", "anonymous-schedule", groupId, language]

const ensureLessons = (payload: unknown): DashboardLesson[] => {
  if (!Array.isArray(payload)) {
    return []
  }
  return payload.filter(Boolean) as DashboardLesson[]
}

type DashboardSchedulePlaceholder = (previous: DashboardLesson[] | undefined) => DashboardLesson[]

const emptyDashboardSchedulePlaceholder: DashboardSchedulePlaceholder = () => []
const keepDashboardSchedulePlaceholder: DashboardSchedulePlaceholder = (previous) => previous ?? []

// Exported for forward-compat with /dashboard SSR loader.
// Doesn't yet prefetch schedule server-side (loader has only role
// from JWT, not groupId — needs /users/me prefetch first to derive groupId).
//  may add /users/me to loader for full schedule SSR.
export const createScheduleQueryOptions = (
  queryClient: QueryClient,
  role: User["role"] | null | undefined,
  groupId: string | number | null | undefined,
  anonymous = false,
  language = "ru"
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
        const requestConfig: ApiRequestConfig = {
          signal,
          validateStatus: (status: number) => status === 304 || (status >= 200 && status < 300),
          etagCacheKey: etagKey,
        }
        const response = await api.get<DashboardLesson[]>(`/schedule/${groupId}`, requestConfig)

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
    placeholderData: anonymous
      ? emptyDashboardSchedulePlaceholder
      : keepDashboardSchedulePlaceholder,
    meta: anonymous ? { persist: false } : undefined,
  }
}

export const useDashboardSchedule = (
  role: User["role"] | null | undefined,
  groupId: string | number | null | undefined
) => {
  const queryClient = useQueryClient()
  const { anonymous } = useAnonymousReadMode()
  const { i18n: translation } = useTranslation()
  const resolvedLanguage =
    globalThis.__ssrLangGetter__?.() ??
    (translation?.language
      ? resolveLang(translation.language.split(/[-_]/)[0]?.toLowerCase())
      : resolveLoaderLang())
  const queryOptions = createScheduleQueryOptions(
    queryClient,
    role,
    groupId,
    anonymous,
    resolvedLanguage
  )

  return useQuery(queryOptions)
}
