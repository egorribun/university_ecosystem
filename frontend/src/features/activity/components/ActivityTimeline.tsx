import { memo, useCallback, useMemo, useState } from "react"
import { useTranslation } from "react-i18next"
import { Card } from "@/components/ui/Card"
import { useCampusDisplayTimezone } from "@/contexts/CampusTimezoneContext"
import { getCampusDateKey } from "@/utils/campusTimezone"
import { ActivityTimelineItem } from "./ActivityTimelineItem"
import { compareNewestFirst } from "./timelineOrder"
import type { AttendanceStats, GradeStats, ParticipationStats, TimelineEntry } from "../types"

type ActivityTimelineProps = {
  attendance?: AttendanceStats | null
  grades?: GradeStats | null
  participation?: ParticipationStats | null
  hasInitiallyLoaded: boolean
  attendanceStatusLabel: (status: "present" | "absent" | "late") => string
  formatDate: (date: string) => string
}

const INITIAL_VISIBLE = 10
const LOAD_MORE_COUNT = 10
const DATE_ONLY_PATTERN = /^\d{4}-\d{2}-\d{2}$/

function resolveCampusDateKey(value: string, timeZone: string | null): string | null {
  if (DATE_ONLY_PATTERN.test(value)) return value
  return getCampusDateKey(value, timeZone)
}

function getDateGroup(
  dateStr: string,
  todayStr: string,
  yesterdayStr: string,
  t: (key: string) => string
): string {
  if (dateStr === todayStr) return t("activity:timeline.today")
  if (dateStr === yesterdayStr) return t("activity:timeline.yesterday")
  return dateStr
}

export const ActivityTimeline = memo(function ActivityTimeline({
  attendance,
  grades,
  participation,
  hasInitiallyLoaded,
  attendanceStatusLabel,
  formatDate,
}: ActivityTimelineProps) {
  const { t } = useTranslation(["activity"])
  const [visibleCount, setVisibleCount] = useState(INITIAL_VISIBLE)

  // Merge all recent arrays into a single sorted timeline
  const allEntries = useMemo((): TimelineEntry[] => {
    const entries: TimelineEntry[] = []

    for (const item of attendance?.recent ?? []) {
      entries.push({
        type: "attendance",
        date: item.date,
        course: item.course,
        status: item.status,
      })
    }
    for (const item of grades?.recent ?? []) {
      entries.push({
        type: "grade",
        date: item.date,
        course: item.course,
        score: item.score,
        max: item.max,
      })
    }
    for (const item of participation?.recent ?? []) {
      entries.push({ type: "participation", date: item.date, title: item.title, role: item.role })
    }

    // Sort descending by date
    entries.sort(compareNewestFirst)

    return entries
  }, [attendance?.recent, grades?.recent, participation?.recent])

  const hasMore = visibleCount < allEntries.length

  const campusTimeZone = useCampusDisplayTimezone()

  // Date group helpers — derived in campus timezone when available
  const { todayStr, yesterdayStr } = useMemo(() => {
    const now = new Date()
    const campusToday = getCampusDateKey(now, campusTimeZone)
    if (campusToday) {
      const [y, m, d] = campusToday.split("-").map(Number)
      const prev = new Date(Date.UTC(y!, m! - 1, d! - 1))
      const ys = `${prev.getUTCFullYear()}-${String(prev.getUTCMonth() + 1).padStart(2, "0")}-${String(prev.getUTCDate()).padStart(2, "0")}`
      return { todayStr: campusToday, yesterdayStr: ys }
    }
    const ts = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`
    const prev = new Date(now)
    prev.setDate(prev.getDate() - 1)
    const ys = `${prev.getFullYear()}-${String(prev.getMonth() + 1).padStart(2, "0")}-${String(prev.getDate()).padStart(2, "0")}`
    return { todayStr: ts, yesterdayStr: ys }
  }, [campusTimeZone])

  // Stable key builder — avoids collision when same type+date (A15)
  const getEntryKey = useCallback((entry: TimelineEntry, index: number): string => {
    if (entry.type === "attendance")
      return `att-${entry.date}-${entry.status}-${entry.course ?? ""}-${index}`
    if (entry.type === "grade") return `grd-${entry.date}-${entry.course}-${entry.score}-${index}`
    return `prt-${entry.date}-${entry.title}-${index}`
  }, [])

  // H1: Precompute date groups + stagger indices — no mutable state in render map (React Compiler)
  const visibleItems = useMemo(() => {
    const visible = allEntries.slice(0, visibleCount)
    let lastGroup = ""
    let stagger = 0
    return visible.map((entry, i) => {
      const campusDateKey = resolveCampusDateKey(entry.date, campusTimeZone)
      const dateKey = campusDateKey ?? entry.date.slice(0, 10)
      const displayEntry = campusDateKey ? { ...entry, date: campusDateKey } : entry
      const dateGroup = getDateGroup(dateKey, todayStr, yesterdayStr, t)
      const showDateHeader = dateGroup !== lastGroup
      lastGroup = dateGroup
      return {
        entry: displayEntry,
        key: getEntryKey(entry, i),
        dateKey,
        dateGroup,
        showDateHeader,
        staggerIndex: stagger++,
      }
    })
  }, [allEntries, visibleCount, todayStr, yesterdayStr, t, getEntryKey, campusTimeZone])

  if (!hasInitiallyLoaded) return null

  if (allEntries.length === 0) {
    return (
      <section aria-label={t("activity:a11y.timeline")}>
        <h2 className="mb-4 text-lg font-semibold text-text-primary">
          {t("activity:timeline.title")}
        </h2>
        <Card padding="none" className="p-6 text-center">
          <p className="text-sm text-text-secondary">{t("activity:timeline.noActivity")}</p>
        </Card>
      </section>
    )
  }

  return (
    <section aria-label={t("activity:a11y.timeline")}>
      <h2 className="mb-4 text-lg font-semibold text-text-primary">
        {t("activity:timeline.title")}
      </h2>

      {/* removed `role="feed"` (requires children with
          `role="article"` per ARIA 1.2 `aria-required-children`). This is a
          static date-grouped history, not an infinite-scroll feed; the outer
          `<section aria-label>` preserves the accessible region semantics. */}
      <div className="relative">
        {/* Vertical timeline line */}
        <div className="activity-timeline-line" />

        {visibleItems.map((item) => (
          <div key={item.key}>
            {item.showDateHeader && (
              <div className="relative mb-2 mt-4 pl-10 first:mt-0">
                {/* M4: semantic heading for screen reader section navigation */}
                <h3 className="text-xs font-medium text-text-secondary">
                  {item.dateGroup === item.dateKey ? formatDate(item.dateKey) : item.dateGroup}
                </h3>
              </div>
            )}
            <ActivityTimelineItem
              entry={item.entry}
              formatDate={formatDate}
              attendanceStatusLabel={attendanceStatusLabel}
              staggerIndex={item.staggerIndex}
            />
          </div>
        ))}
      </div>

      {hasMore && (
        <div className="mt-4 flex justify-center">
          <button
            type="button"
            onClick={() => setVisibleCount((c) => c + LOAD_MORE_COUNT)}
            className="min-h-[44px] rounded-lg border border-border-subtle bg-surface px-6 py-2 text-sm font-medium text-text-primary transition-colors hover:bg-surface-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand"
          >
            {t("activity:timeline.showMore")}
          </button>
        </div>
      )}
    </section>
  )
})
