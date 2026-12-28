import { useCallback, useMemo } from "react"
import { useTranslation } from "react-i18next"
import { useLanguage, getLocaleForLanguage } from "@/contexts/LanguageContext"
import { useCampusDisplayTimezone } from "@/contexts/CampusTimezoneContext"
import { getCampusDateKey } from "@/utils/campusTimezone"
import { useActivitySummaryQuery } from "@/api/hooks/activity"
import { useURLState } from "@/hooks/useURLState"
import {
  type PeriodKey,
  type AttendanceStats,
  type GradeStats,
  type ParticipationStats,
  PERIOD_VALUES,
  periodDayCount,
  isPeriodKey,
  isGradeScale,
} from "@/features/activity/types"
import {
  toNumber,
  parseAttendanceRecent,
  parseAttendanceDaily,
  parseStreakDays,
  parseGradeRecent,
  parseParticipationRecent,
} from "@/features/activity/parsers"

/**
 * useActivityData.
 *
 * ActivityFeature receives normalized summaries and loading state. Registration
 * trends use complete backend daily aggregates; optional streakDays is an
 * authoritative backend count, never an inference from the capped recent feed.
 *
 * What changed: data fetching + cancellation now flows through TanStack Query
 * (`useActivitySummaryQuery`). Benefits:
 *   - Automatic dedup across hook instances
 *   - Background refetch on window focus / reconnect (default behaviour)
 *   - 60s staleTime — sub-minute refetches are wasteful for summary stats
 *   - AbortSignal handled by query → no manual AbortController bookkeeping
 *   - Cache survives unmount → instant period-switch back to a visited window
 *
 * The translation/parsing layer (toNumber, parseAttendanceRecent, etc.)
 * stays here as `useMemo` derivations — they're UI concerns, not fetch concerns.
 */
/** Items per section the backend returns in `recent` (mirrors analytics_service `_RECENT_LIMIT`). */
const HEATMAP_SECTION_LIMIT = 5
const DATE_ONLY_PATTERN = /^\d{4}-\d{2}-\d{2}$/

const toCampusDayKey = (value: string, timeZone: string | null): string =>
  DATE_ONLY_PATTERN.test(value) ? value : (getCampusDateKey(value, timeZone) ?? value.slice(0, 10))

/** First complete day after a capped boundary, or null for an uncapped section. */
const sectionCoverage = (
  items: readonly { date: string }[] | undefined,
  timeZone: string | null
): string | null => {
  if (!items || items.length < HEATMAP_SECTION_LIMIT) return null
  const oldest = items
    .map((item) => toCampusDayKey(item.date, timeZone))
    .reduce((day, candidate) => (candidate < day ? candidate : day))
  const boundary = new Date(`${oldest}T00:00:00Z`)
  // Preserve the existing malformed-date behavior without introducing a render error.
  if (!Number.isFinite(boundary.getTime())) return oldest
  if (boundary.toISOString().slice(0, 10) !== oldest) return oldest
  boundary.setUTCDate(boundary.getUTCDate() + 1)
  return boundary.toISOString().slice(0, 10)
}

/** Maximum grade of a scale: 100-point, GPA (4.0) or the five-point default. */
const gradeScaleMax = (scale: GradeStats["scale"]) =>
  scale === "100" ? 100 : scale === "gpa" ? 4 : 5

export default function useActivityData() {
  const { t } = useTranslation(["activity", "common"])
  const { language } = useLanguage()
  const locale = getLocaleForLanguage(language)
  const campusTimeZone = useCampusDisplayTimezone()

  // URL-synced period — refresh and share now preserve the selected window.
  // Falls back to "90d" when absent or unrecognised.
  const { params, setParam } = useURLState<{ p?: PeriodKey }>()
  const period: PeriodKey = params.p && isPeriodKey(params.p) ? params.p : "90d"
  const setPeriod = useCallback(
    (next: PeriodKey) => {
      // Keep the URL clean: default value → remove the param.
      setParam("p", next === "90d" ? "" : next)
    },
    [setParam]
  )

  const labelByPeriod = useCallback(
    (p: PeriodKey) =>
      t(`activity:period.labels.${p}`, {
        count: periodDayCount(p),
      }),
    [t]
  )

  const periodOptions = useMemo(
    () =>
      PERIOD_VALUES.map((value) => ({
        value,
        label: t(`activity:period.options.${value}`, {
          count: periodDayCount(value),
        }),
      })),
    [t]
  )

  const separator = t("activity:common.separator")

  const formatDate = useCallback(
    (value?: string | null) => {
      if (!value) return ""
      const date = new Date(value)
      if (Number.isNaN(date.getTime())) return ""
      return date.toLocaleDateString(locale, {
        day: "numeric",
        month: "long",
        year: "numeric",
        // Calendar keys already describe a campus day, not a browser-local instant.
        ...(/^\d{4}-\d{2}-\d{2}$/.test(value) ? { timeZone: "UTC" } : {}),
      })
    },
    [locale]
  )

  const attendanceStatusLabel = useCallback(
    (status: AttendanceStats["recent"][number]["status"]) =>
      t(`activity:sections.attendance.status.${status}`),
    [t]
  )

  // ── Data fetching via TanStack Query ────────────
  const summaryQuery = useActivitySummaryQuery({ period, language })
  const envelope = summaryQuery.data
  const loading = summaryQuery.isFetching
  const hasInitiallyLoaded = summaryQuery.isSuccess

  const attendance = useMemo<AttendanceStats | null>(() => {
    const d = envelope?.attendance
    if (d) {
      const resolvedPeriodKey: PeriodKey = isPeriodKey(d.period_key) ? d.period_key : period
      // The label is phrased for the sentence it ends, in the UI language, from
      // the structured period key. The API's capitalised `period_label` is a
      // standalone caption in the request locale and is not shown.
      const periodLabel = labelByPeriod(resolvedPeriodKey)
      return {
        daily: parseAttendanceDaily(d.daily),
        streakDays: parseStreakDays(d.streak_days),
        percent: toNumber(d.percent),
        present: toNumber(d.present),
        total: toNumber(d.total),
        trend: toNumber(d.trend),
        periodKey: resolvedPeriodKey,
        periodLabel,
        recent: parseAttendanceRecent(d.recent),
      }
    }
    return null
  }, [envelope?.attendance, period, labelByPeriod])

  const grades = useMemo<GradeStats | null>(() => {
    const d = envelope?.grades
    if (d) {
      return {
        average: toNumber(d.average),
        scale: isGradeScale(d.scale) ? d.scale : "5",
        trend: toNumber(d.trend),
        recent: parseGradeRecent(d.recent),
      }
    }
    return null
  }, [envelope?.grades])

  const participation = useMemo<ParticipationStats | null>(() => {
    const d = envelope?.participation
    if (d) {
      return {
        events: toNumber(d.events),
        hours: d.hours != null ? toNumber(d.hours) : undefined,
        groups: d.groups != null ? toNumber(d.groups) : undefined,
        trend: toNumber(d.trend),
        recent: parseParticipationRecent(d.recent),
      }
    }
    return null
  }, [envelope?.participation])

  const availability = {
    attendance: Boolean(envelope?.attendance),
    grades: Boolean(envelope?.grades),
    participation: Boolean(envelope?.participation),
  }
  const hasAnyData = Boolean(
    (attendance &&
      (attendance.present > 0 || attendance.total > 0 || attendance.recent.length > 0)) ||
    (grades && grades.recent.length > 0) ||
    (participation &&
      (participation.events > 0 ||
        (participation.hours ?? 0) > 0 ||
        (participation.groups ?? 0) > 0 ||
        participation.recent.length > 0))
  )
  const isPartial =
    hasInitiallyLoaded &&
    (!availability.attendance || !availability.grades || !availability.participation)

  // ── Chart data derivation (Phase B) ───────────────
  const attendanceTrendData = useMemo(
    () =>
      (attendance?.daily ?? [])
        .map(({ date, registered, total }) => ({
          date,
          value: Math.round((registered / total) * 100),
        }))
        .sort((a, b) => a.date.localeCompare(b.date)),
    [attendance?.daily]
  )

  const gradesBySubject = useMemo(() => {
    const recent = grades?.recent
    if (!grades || !recent?.length) return []
    // One grade scale per sample (AUDIT-2026-10): items without their own max use its maximum.
    const scaleMax = gradeScaleMax(grades.scale)
    const bySubject = new Map<string, { sum: number; count: number; max: number }>()
    for (const item of recent) {
      const prev = bySubject.get(item.course) ?? { sum: 0, count: 0, max: item.max ?? scaleMax }
      bySubject.set(item.course, {
        sum: prev.sum + item.score,
        count: prev.count + 1,
        max: item.max ?? prev.max,
      })
    }
    return [...bySubject.entries()].map(([label, { sum, count, max }]) => ({
      label,
      value: sum / count,
      max,
    }))
  }, [grades])

  // Heatmap data — merge all recent arrays into date→count map
  const heatmapData = useMemo(() => {
    const map = new Map<string, number>()
    const inc = (date: string) => {
      const key = toCampusDayKey(date, campusTimeZone)
      map.set(key, (map.get(key) ?? 0) + 1)
    }
    for (const item of attendance?.recent ?? []) inc(item.date)
    for (const item of grades?.recent ?? []) inc(item.date)
    for (const item of participation?.recent ?? []) inc(item.date)
    return map
  }, [attendance?.recent, grades?.recent, participation?.recent, campusTimeZone])

  // A row cap can truncate the oldest sampled day itself. Only subsequent days
  // are complete; the boundary day and all earlier days must remain unknown.
  const heatmapCoveredFrom = useMemo(() => {
    const coverage = [attendance?.recent, grades?.recent, participation?.recent]
      .map((section) => sectionCoverage(section, campusTimeZone))
      .filter((day): day is string => day !== null)
    return coverage.length > 0
      ? coverage.reduce((latest, day) => (day > latest ? day : latest))
      : null
  }, [attendance?.recent, grades?.recent, participation?.recent, campusTimeZone])

  return {
    t,
    period,
    setPeriod,
    attendance,
    grades,
    participation,
    loading,
    hasInitiallyLoaded,
    hasAnyData,
    availability,
    isPartial,
    isError: summaryQuery.isError,
    error: summaryQuery.error,
    refetch: summaryQuery.refetch,
    periodOptions,
    separator,
    formatDate,
    attendanceStatusLabel,
    attendanceTrendData,
    gradesBySubject,
    heatmapData,
    heatmapCoveredFrom,
  }
}
