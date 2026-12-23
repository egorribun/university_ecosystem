/**
 * The sources of the search dialog that the browser answers itself: the pages
 * and settings of the application, the user's own schedule and the campus map.
 * None of them sends the typed text anywhere.
 */
import { useEffect, useMemo, useState } from "react"
import { useQuery } from "@tanstack/react-query"
import { useTranslation } from "react-i18next"
import { pageScheduleQueryOptions } from "@/api/hooks/schedule"
import { ownLessonsQueryOptions } from "@/api/hooks/teacherSchedule"
import { logError } from "@/app/logger"
import { resolveLessonTypeLabel } from "@/components/schedule/scheduleUtils"
import { useScheduleConfig } from "@/hooks/useScheduleConfig"
import { getConfirmedUserId } from "@/stores/authIdentity"
import { useAuthStore } from "@/stores/useAuthStore"
import { getScheduleEntries } from "./scheduleEntries"
import { rankEntries, type SearchGroup } from "./searchItems"
import { getSectionEntries } from "./sectionEntries"

export interface LocalSearch {
  groups: SearchGroup[]
  /** A source has not answered yet. */
  isPending: boolean
  /** The own schedule was never loaded and waits for the network. */
  isPaused: boolean
  /** A source failed to load; `retry` asks for it again. */
  isError: boolean
  retry: () => void
}

export function useLocalSearch(open: boolean, query: string): LocalSearch {
  // `useScheduleConfig` below loads the schedule texts.
  const { t, i18n } = useTranslation(["navigation", "settings", "map", "messenger"])
  const language = i18n.resolvedLanguage ?? i18n.language
  const active = open && query.length >= 2

  // Only a confirmed account has a role and an own schedule.
  const role = useAuthStore((state) => (getConfirmedUserId(state) ? state.user?.role : undefined))
  // A teacher's own lessons are the ones linked to their account.
  const teacherId = useAuthStore((state) =>
    state.user?.role === "teacher" ? getConfirmedUserId(state) : null
  )
  // As on the schedule page, only a student has a group of their own.
  const groupId = useAuthStore((state) =>
    getConfirmedUserId(state) && state.user?.role === "student"
      ? (state.user.group_id ?? null)
      : null
  )

  const schedule = useQuery({
    ...pageScheduleQueryOptions(groupId, false, language),
    // Without a group the answer is an empty list and no request is made.
    enabled: active,
  })
  const taught = useQuery({
    ...ownLessonsQueryOptions(teacherId, language),
    enabled: active && teacherId !== null,
  })
  // A teacher has no group and a student no linked lessons.
  const own = teacherId !== null ? taught : schedule
  const lessons = own.data
  const { normalizeLessons, getDayLabel, weekdayBackend, lessonTypeLabels } = useScheduleConfig()

  const [campus, setCampus] = useState<typeof import("./campusEntries") | null>(null)
  // The query the campus data last failed to load for. Another query is a new
  // search and asks again; the same one waits for `retry`, so nothing loops.
  const [failedQuery, setFailedQuery] = useState<string | null>(null)
  const campusFailed = !campus && failedQuery === query
  // The campus data is a chunk of its own, fetched for the first query that can
  // use it.
  useEffect(() => {
    if (!active || campus || campusFailed) return
    let current = true
    import("./campusEntries").then(setCampus).catch((error: unknown) => {
      logError(error)
      if (current) setFailedQuery(query)
    })
    return () => {
      current = false
    }
  }, [active, campus, campusFailed, query])

  const sectionEntries = useMemo(
    () => (active ? getSectionEntries(t, role) : []),
    [active, role, t]
  )
  const scheduleEntries = useMemo(
    () =>
      active && lessons
        ? getScheduleEntries(normalizeLessons(lessons), {
            weekdays: weekdayBackend,
            day: getDayLabel,
            type: (type, display) => resolveLessonTypeLabel(lessonTypeLabels, type, display),
            parity: (parity) => t(`schedule:parity.${parity}`),
          })
        : [],
    [active, lessons, normalizeLessons, weekdayBackend, getDayLabel, lessonTypeLabels, t]
  )
  const campusEntries = useMemo(
    () => (active && campus ? campus.getCampusEntries(language, t) : []),
    [active, campus, language, t]
  )

  const groups: SearchGroup[] = [
    { id: "sections", items: rankEntries(sectionEntries, query) },
    { id: "schedule", items: rankEntries(scheduleEntries, query) },
    { id: "campus", items: rankEntries(campusEntries, query) },
  ]
  // Without a group or an account to teach with there is no schedule to wait for.
  const ownSchedule = active && (groupId !== null || teacherId !== null)
  return {
    groups: groups.filter((group) => group.items.length > 0),
    isPending: (ownSchedule && own.isLoading) || (active && !campus && !campusFailed),
    isPaused: ownSchedule && own.isPaused && !lessons,
    isError: (ownSchedule && own.isLoadingError) || (active && campusFailed),
    retry: () => {
      setFailedQuery(null)
      if (own.isLoadingError) void own.refetch()
    },
  }
}
