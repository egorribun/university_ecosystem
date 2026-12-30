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
import type { StoryItem } from "@/types/Story"

const DASHBOARD_STORIES_QUERY_KEYS: Record<
  ResolvedLang,
  readonly ["dashboard", "stories", ResolvedLang]
> = {
  ru: ["dashboard", "stories", "ru"],
  en: ["dashboard", "stories", "en"],
}

export type DashboardStoriesQueryKey = (typeof DASHBOARD_STORIES_QUERY_KEYS)[ResolvedLang]

export const createDashboardStoriesQueryKey = (language: ResolvedLang): DashboardStoriesQueryKey =>
  DASHBOARD_STORIES_QUERY_KEYS[language]

const createDashboardStoriesEtagKey = (language: ResolvedLang) => `dashboard:stories:${language}`

export type DashboardStory = Pick<
  StoryItem,
  | "id"
  | "created_at"
  | "expires_at"
  | "is_active"
  | "published_at"
  | "short_text"
  | "title"
  | "cover_url"
  | "cover_url_optimized"
  | "cta_url"
>

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const optionalStringOrNull = (value: unknown): value is string | null | undefined =>
  value === undefined || value === null || typeof value === "string"

const readDashboardStory = (value: unknown): DashboardStory | undefined => {
  if (!isRecord(value)) return undefined
  const {
    id,
    created_at: createdAt,
    expires_at: expiresAt,
    is_active: isActive,
    published_at: publishedAt,
    short_text: shortText,
    title,
    cover_url: coverUrl,
    cover_url_optimized: coverUrlOptimized,
    cta_url: ctaUrl,
  } = value
  if (
    typeof id !== "string" ||
    typeof createdAt !== "string" ||
    typeof expiresAt !== "string" ||
    typeof isActive !== "boolean" ||
    typeof publishedAt !== "string" ||
    typeof shortText !== "string" ||
    typeof title !== "string" ||
    !optionalStringOrNull(coverUrl) ||
    !optionalStringOrNull(coverUrlOptimized) ||
    !optionalStringOrNull(ctaUrl)
  ) {
    return undefined
  }

  const story: DashboardStory = {
    id,
    created_at: createdAt,
    expires_at: expiresAt,
    is_active: isActive,
    published_at: publishedAt,
    short_text: shortText,
    title,
  }
  if (coverUrl !== undefined) story.cover_url = coverUrl
  if (coverUrlOptimized !== undefined) story.cover_url_optimized = coverUrlOptimized
  if (ctaUrl !== undefined) story.cta_url = ctaUrl
  return story
}

/** Validate and project stories onto the dashboard UI contract. */
export function projectDashboardStories(value: unknown): DashboardStory[] | undefined {
  if (!Array.isArray(value)) return undefined
  const stories: DashboardStory[] = []
  for (const item of value) {
    const story = readDashboardStory(item)
    if (story) stories.push(story)
  }
  return stories
}

const createStoriesQueryFn = (
  queryClient: QueryClient,
  language: ResolvedLang
): QueryFunction<DashboardStory[], DashboardStoriesQueryKey> => {
  const queryKey = createDashboardStoriesQueryKey(language)
  const etagKey = createDashboardStoriesEtagKey(language)
  return async ({ signal }) => {
    try {
      const config: ApiRequestConfig = {
        params: { lang: language },
        signal,
        validateStatus: (status: number) => status === 304 || (status >= 200 && status < 300),
        etagCacheKey: etagKey,
      }
      const response = await api.get<StoryItem[]>("/api/v1/stories", config)

      if (response.status === 304) {
        const previous = projectDashboardStories(queryClient.getQueryData(queryKey))
        if (previous) return previous
        etagCache.delete(etagKey)
        throw new Error("Received 304 Not Modified without cached dashboard stories")
      }

      return projectDashboardStories(response.data) ?? []
    } catch (error) {
      if (signal.aborted) throw error
      const fallback = projectDashboardStories(queryClient.getQueryData(queryKey))
      if (fallback) return fallback
      throw error
    }
  }
}

export const createDashboardStoriesQueryOptions = (
  queryClient: QueryClient,
  language: ResolvedLang = resolveLoaderLang()
) => {
  const queryKey = createDashboardStoriesQueryKey(language)
  const queryFn = createStoriesQueryFn(queryClient, language)

  return {
    queryKey,
    queryFn,
    placeholderData: (previous: DashboardStory[] | undefined) => previous ?? [],
    staleTime: 2 * 60_000,
    gcTime: 30 * 60_000,
  } as const
}

export const useDashboardStories = () => {
  const queryClient = useQueryClient()
  const { i18n: activeI18n } = useTranslation()
  const resolvedLanguage =
    globalThis.__ssrLangGetter__?.() ??
    (activeI18n?.language ? resolveLang(activeI18n.language) : resolveLoaderLang())

  const queryOptions = useMemo(
    () => createDashboardStoriesQueryOptions(queryClient, resolvedLanguage),
    [queryClient, resolvedLanguage]
  )

  return useQuery(queryOptions)
}

export const prefetchDashboardStories = (
  queryClient: QueryClient,
  language: ResolvedLang = resolveLoaderLang()
) => queryClient.prefetchQuery(createDashboardStoriesQueryOptions(queryClient, language))
