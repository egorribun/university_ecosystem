import { memo, useCallback, useMemo } from "react"

import { Link, useRouter } from "@tanstack/react-router"
import { useTranslation } from "react-i18next"
import { Badge } from "@/components/ui/Badge"
import { Button } from "@/components/ui/Button"
import { Card } from "@/components/ui/Card"
import { ProgressBar } from "@/components/ui/ProgressBar"
import { Skeleton } from "@/components/ui/Skeleton"
import { NoConnection } from "@/components/feedback/OfflineFallback"
import { useOnlineStatus } from "@/hooks/useOnlineStatus"
import { cn } from "@/utils/cn"
import { useDashboardSchedule, type DashboardLesson } from "@/hooks/useDashboardSchedule"
import { useScheduleConfig } from "@/hooks/useScheduleConfig"
import { resolveLessonTypeLabel } from "@/components/schedule/scheduleUtils"
import { useCampusTimezone } from "@/contexts/CampusTimezoneContext"
import { getCampusClockParts } from "@/utils/campusTimezone"
import { fmtTime, nowParity, parseMinutes } from "@/utils/scheduleUtils"

interface ScheduleCardProps {
  userRole?: string | null
  userGroupId?: string | number | null
  time: Date
}

type LessonBounds = { start: number; end: number }
type LessonTimeFields = Pick<DashboardLesson, "start_time" | "end_time">

const ENGLISH_WEEK_DAYS = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
]

const readWeekdayArray = (value: unknown, fallback: string[]): string[] =>
  Array.isArray(value) && value.length === 7 ? (value as string[]) : fallback

/**
 * Return a lesson's validated half-open interval.
 *
 * Dashboard payloads come from a remote API, so malformed or inverted times
 * must never be treated as a current/next lesson (or used for progress math).
 * Keep this guard local to the card because the card derives its own schedule
 * view instead of using the full schedule page's time hook.
 */
const getLessonBounds = (lesson: LessonTimeFields | null): LessonBounds | null => {
  // `parseMinutes` accepts optional values and treats missing fields as invalid.
  // Passing the payload through preserves that contract without manufacturing a
  // sentinel time string that could be mistaken for a real schedule value.
  const start = parseMinutes(lesson?.start_time)
  // Keep malformed end times as NaN so the strict comparison below rejects
  // them without a redundant nullable guard (NaN is never greater than start).
  const end = parseMinutes(lesson?.end_time) ?? Number.NaN
  return start !== null && end > start ? { start, end } : null
}

const lessonStartsAfter = (lesson: LessonTimeFields, threshold: number): boolean =>
  (getLessonBounds(lesson)?.start ?? Number.NaN) > threshold

export function findNextLesson<T extends LessonTimeFields>(
  todayLessons: readonly T[],
  currentLesson: T | null,
  minutesNow: number
): T | null {
  return (
    todayLessons.find((lesson) =>
      lessonStartsAfter(lesson, getLessonBounds(currentLesson)?.end ?? minutesNow)
    ) ?? null
  )
}

export function calculateLessonProgress(bounds: LessonBounds | null, minutesNow: number): number {
  if (bounds === null) return 0
  const span = bounds.end - bounds.start
  const passed = Math.min(Math.max(0, minutesNow - bounds.start), span)
  return Math.round((passed / span) * 100)
}

/**
 * Keep the lesson list hidden while its initial query is loading and when the
 * current day has no valid lessons.  This explicit predicate makes the two
 * states independently testable instead of relying on an unreachable JSX
 * short-circuit combination.
 */
export function shouldRenderLessonList(loading: boolean, lessonCount: number): boolean {
  if (loading) return false
  return lessonCount > 0
}

export const ScheduleCard = memo(function ScheduleCard({
  userRole,
  userGroupId,
  time,
}: ScheduleCardProps) {
  const { t } = useTranslation(["dashboard", "common"])
  // Lesson types arrive as backend values ("lecture", "Практика", ...); the
  // schedule namespace owns their localized labels and aliases.
  const { lessonTypeLabels } = useScheduleConfig()
  const router = useRouter()
  const shouldLoadSchedule = userRole === "student" && Boolean(userGroupId)
  const dashboardScheduleQuery = useDashboardSchedule(
    (userRole as "student" | "teacher" | "admin" | null) ?? null,
    userGroupId ?? null
  )
  const schedule: DashboardLesson[] = useMemo(
    () => dashboardScheduleQuery.data ?? [],
    [dashboardScheduleQuery.data]
  )
  const isOnline = useOnlineStatus()
  const offline =
    !isOnline &&
    shouldLoadSchedule &&
    schedule.length === 0 &&
    (dashboardScheduleQuery.isPlaceholderData || dashboardScheduleQuery.data === undefined)
  const loadingSched =
    shouldLoadSchedule && !offline
      ? Boolean(
          (dashboardScheduleQuery.isLoading || dashboardScheduleQuery.isPlaceholderData) &&
          schedule.length === 0
        )
      : false
  const scheduleQueryFailed = shouldLoadSchedule && !offline && dashboardScheduleQuery.isError

  // Use the schedule page's campus calendar and clock for parity, day and
  // time, so "today" here is the day the schedule grid marks. The browser's
  // local clock is only the fallback while the campus zone is unavailable.
  const timeZone = useCampusTimezone()
  const campusClock = getCampusClockParts(time, timeZone)
  const parity = nowParity(time, timeZone)
  const todayIndex = campusClock?.weekday ?? time.getDay()

  // These arrays are tiny and are intentionally read on every render.  Keeping
  // them derived from the current translator avoids stale weekday maps when a
  // locale changes in-place (i18next may retain the same `t` function).
  const weekDaysDisplay = readWeekdayArray(
    t("dashboard:weekDays.display", { returnObjects: true }) as unknown,
    ENGLISH_WEEK_DAYS
  )

  const weekDaysRaw = readWeekdayArray(
    t("dashboard:weekDays.raw", { returnObjects: true }) as unknown,
    weekDaysDisplay
  )

  const weekdayIndex = useMemo(() => {
    const map = new Map<string, number>()
    // i18n display/raw names (e.g. Russian: "воскресенье" → 0)
    weekDaysDisplay.forEach((name, index) => {
      map.set(name.toLowerCase(), index)
    })
    weekDaysRaw.forEach((name, index) => {
      map.set(name.toLowerCase(), index)
    })
    // English backend names — API lessons are Monday-Saturday; index 0 stays Sunday for getDay().
    const englishDays = ENGLISH_WEEK_DAYS.map((name) => name.toLowerCase())
    englishDays.forEach((name, index) => {
      map.set(name, index)
    })
    return map
  }, [weekDaysDisplay, weekDaysRaw])

  const todayLessons = useMemo(
    () =>
      schedule
        .filter((l) => {
          const normalized = (l.weekday ?? "").toLowerCase()
          const lessonIndex = weekdayIndex.get(normalized)
          return (l.parity === "both" || l.parity === parity) && lessonIndex === todayIndex
        })
        .sort((a, b) => fmtTime(a.start_time).localeCompare(fmtTime(b.start_time))),
    [schedule, parity, todayIndex, weekdayIndex]
  )

  const minutesNow = campusClock
    ? campusClock.hour * 60 + campusClock.minute
    : time.getHours() * 60 + time.getMinutes()
  const currentLesson = useMemo(() => {
    return (
      todayLessons.find((l) => {
        const bounds = getLessonBounds(l)
        return bounds !== null && minutesNow >= bounds.start && minutesNow < bounds.end
      }) || null
    )
  }, [todayLessons, minutesNow])

  const nextLesson = useMemo(
    () => findNextLesson(todayLessons, currentLesson, minutesNow),
    [todayLessons, currentLesson, minutesNow]
  )

  const currentProgress = useMemo(
    () => calculateLessonProgress(getLessonBounds(currentLesson), minutesNow),
    [currentLesson, minutesNow]
  )

  // The status is marked on the lesson's own row rather than repeated in a
  // separate row above the list. Before the first lesson the next lesson is
  // the first row, so a separate "Next" row only duplicated it (and truncated
  // its title). While a lesson runs, only the current one is marked.
  const nextLessonToDisplay = currentLesson === null ? nextLesson : null

  const warmScheduleRoute = useCallback(() => {
    void router.preloadRoute({ to: "/schedule" }).catch(() => undefined)
  }, [router])

  return (
    <Card
      className="refetch-shimmer p-6 md:p-7"
      padding="none"
      aria-busy={loadingSched}
      data-refetching={dashboardScheduleQuery.isFetching && !dashboardScheduleQuery.isLoading}
    >
      <div className="relative z-base space-y-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 className="font-semibold" style={{ fontSize: "clamp(1.35rem, 2.5vw, 1.75rem)" }}>
            {t("dashboard:todaySchedule")}
          </h2>
          <div className="flex items-center gap-2">
            <Button
              as={Link}
              to="/schedule"
              size="sm"
              variant="outline"
              className="whitespace-nowrap px-5"
              aria-label={t("dashboard:aria.openFullSchedule")}
              onPointerDown={warmScheduleRoute}
            >
              {t("dashboard:fullSchedule")}
            </Button>
          </div>
        </div>

        {loadingSched && (
          <div className="space-y-3" role="presentation">
            {[1, 2, 3].map((i) => (
              <div
                key={i}
                className="flex flex-col gap-2 rounded-lg bg-(--bg-surface-hover) px-4 py-3 opacity-medium"
              >
                <div className="flex items-center gap-2">
                  <Skeleton width={80} height={18} />
                  <Skeleton width={120} height={20} />
                </div>
                <Skeleton width="60%" height={14} />
              </div>
            ))}
          </div>
        )}

        {offline && <NoConnection onRetry={() => void dashboardScheduleQuery.refetch()} />}

        {scheduleQueryFailed && (
          <p role="alert" className="text-sm text-(--error-text)">
            {t("common:statuses.error")}
          </p>
        )}

        {/* Only a student with a group has a schedule here; for anyone else
            "no classes" would be a claim about lessons nobody looked up. */}
        {!shouldLoadSchedule && (
          <p className="text-sm text-(--text-secondary)">{t("dashboard:scheduleInFullView")}</p>
        )}

        {shouldLoadSchedule &&
          !offline &&
          !loadingSched &&
          todayLessons.length === 0 &&
          (!scheduleQueryFailed || dashboardScheduleQuery.data !== undefined) && (
            <p className="text-sm text-(--text-secondary)">{t("dashboard:noClasses")}</p>
          )}

        {/* Always list view on dashboard — timeline removed (too cramped for card width) */}
        {shouldRenderLessonList(loadingSched, todayLessons.length) ? (
          <ul className="space-y-2.5">
            {todayLessons.map((l) => {
              const isCurrent = l === currentLesson
              const isNext = l === nextLessonToDisplay
              const teacher = l.teacher?.trim() ?? ""
              const room = l.room?.trim() ?? ""
              const metaLabel =
                teacher && room
                  ? t("dashboard:lessonMeta", { teacher, room })
                  : teacher
                    ? teacher
                    : room
                      ? t("dashboard:lessonRoom", { room })
                      : ""
              return (
                <li
                  key={l.id}
                  className="px-0 py-0"
                  data-lesson-status={isCurrent ? "now" : isNext ? "next" : undefined}
                >
                  <div
                    className={cn(
                      "w-full rounded-lg border bg-surface px-4 py-3.5 text-left",
                      isCurrent ? "border-brand" : "border-border-subtle",
                      "flex flex-col gap-2 sm:gap-2.5",
                      "cursor-default"
                    )}
                  >
                    <div className="flex w-full items-center justify-between gap-3">
                      <span
                        className="text-base font-semibold leading-tight text-text-primary line-clamp-2"
                        title={l.subject}
                      >
                        {l.subject}
                      </span>
                      <span className="shrink-0 text-sm font-medium tabular-nums text-brand">
                        {fmtTime(l.start_time)}–{fmtTime(l.end_time)}
                      </span>
                    </div>
                    <div className="flex flex-wrap items-center gap-2 text-sm text-(--text-secondary)">
                      {/* Sentence-case status at the badge's medium weight:
                          a label, not an uppercase eyebrow. */}
                      {isCurrent ? (
                        <Badge size="sm" tone="primary" label={t("dashboard:now")} />
                      ) : isNext ? (
                        <Badge
                          size="sm"
                          variant="outline"
                          tone="primary"
                          label={t("dashboard:next")}
                        />
                      ) : null}
                      <Badge
                        size="sm"
                        tone="default"
                        variant="outline"
                        label={resolveLessonTypeLabel(
                          lessonTypeLabels,
                          l.lesson_type,
                          l.lesson_type_display
                        )}
                      />
                      {metaLabel ? <span className="opacity-heavy">{metaLabel}</span> : null}
                    </div>
                    {isCurrent ? (
                      <ProgressBar
                        value={currentProgress}
                        className="h-2"
                        ariaLabel={t("common:ariaCurrentLessonProgress")}
                      />
                    ) : null}
                  </div>
                </li>
              )
            })}
          </ul>
        ) : null}
      </div>
    </Card>
  )
})
