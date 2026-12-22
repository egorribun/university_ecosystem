/**
 * The sources of the search dialog that the browser answers itself: the pages
 * and settings of the application, the user's own schedule and the campus map.
 * None of them sends the typed text anywhere.
 */
import { useEffect, useMemo, useState } from "react"
import { useQuery } from "@tanstack/react-query"
import { useTranslation } from "react-i18next"
import { pageScheduleQueryOptions } from "@/api/hooks/schedule"
import { logError } from "@/app/logger"
import { resolveLessonTypeLabel } from "@/components/schedule/scheduleUtils"
import { useScheduleConfig } from "@/hooks/useScheduleConfig"
import { getConfirmedUserId } from "@/stores/authIdentity"
import { useAuthStore } from "@/stores/useAuthStore"
import { getScheduleEntries } from "./scheduleEntries"
import { rankEntries, type SearchGroup } from "./searchItems"
import { getSectionEntries } from "./sectionEntries"

export function useLocalSearch(open: boolean, query: string): SearchGroup[] {
  // `useScheduleConfig` below loads the schedule texts.
  const { t, i18n } = useTranslation(["navigation", "settings", "map", "messenger"])
  const language = i18n.resolvedLanguage ?? i18n.language
  const active = open && query.length >= 2

  // Only a confirmed account has a role and an own schedule.
  const role = useAuthStore((state) => (getConfirmedUserId(state) ? state.user?.role : undefined))
  // As on the schedule page, only a student has a group of their own.
  const groupId = useAuthStore((state) =>
    getConfirmedUserId(state) && state.user?.role === "student"
      ? (state.user.group_id ?? null)
      : null
  )

  const { data: lessons } = useQuery({
    ...pageScheduleQueryOptions(groupId, false, language),
    // Without a group the answer is an empty list and no request is made.
    enabled: active,
  })
  const { normalizeLessons, getDayLabel, weekdayBackend, lessonTypeLabels } = useScheduleConfig()

  const [campus, setCampus] = useState<typeof import("./campusEntries") | null>(null)
  // The campus data is a chunk of its own, fetched for the first query that can
  // use it. A repeated import answers from the module cache.
  useEffect(() => {
    if (active) import("./campusEntries").then(setCampus).catch(logError)
  }, [active])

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
  return groups.filter((group) => group.items.length > 0)
}
