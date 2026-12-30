import { useRef, useMemo, useCallback, useEffect, useState } from "react"
import { useTranslation } from "react-i18next"
import { m } from "framer-motion"
import useMediaQuery from "@/hooks/useMediaQuery"
import { Badge } from "@/components/ui/Badge"
import { DayColumn } from "@/components/schedule/DayColumn"
import { useScheduleData } from "@/hooks/useScheduleData"
import { useSchedulePage } from "@/contexts/SchedulePageContext"
import {
  buildLessonsByDay,
  type LessonTypeLabelResolver,
} from "@/components/schedule/scheduleUtils"
import {
  useHiddenWeekdays,
  useScheduleDisplayPreferences,
  useScheduleUIActions,
  useWeekOffset,
} from "@/stores/scheduleUIStore"
import { useSwipe } from "@/hooks/useSwipe"
import { cn } from "@/utils/cn"
import { reducedMotionInitial, reducedMotionTransition } from "@/utils/reducedMotion"

/**
 * ScheduleMobileView — Swipeable day carousel for mobile viewports.
 *
 * Renders horizontally-scrollable day chips (tab bar); the selected chip is
 * the solid brand badge. Supports left/right swipe gestures (via useSwipe)
 * for week navigation with directional slide animation, arrow-key tab
 * switching for a11y, and delegates each day's content to DayColumn.
 * Only one day visible at a time.
 */
type ScheduleMobileViewProps = Pick<
  ReturnType<typeof useScheduleData>,
  | "schedule"
  | "weekdayBackend"
  | "weekdayLabels"
  | "weekdayShort"
  | "hasToday"
  | "todayIdx"
  | "getDayLabel"
  | "rawSchedule"
  | "refresh"
  | "user"
  | "conflictedIds"
  | "currentLesson"
  | "currentProgress"
> & {
  isOnline: boolean
  onDeleteLesson: (id: string) => void
  getLessonTypeColor: (type?: string | null) => string
  getLessonTypeLabel: LessonTypeLabelResolver
  /** All today's lessons are past */
  todayComplete?: boolean
}

export function ScheduleMobileView({
  schedule,
  weekdayBackend,
  weekdayLabels,
  weekdayShort,
  hasToday,
  todayIdx,
  getDayLabel,
  rawSchedule,
  refresh,
  user,
  conflictedIds,
  isOnline,
  onDeleteLesson,
  getLessonTypeColor,
  getLessonTypeLabel,
  currentLesson,
  currentProgress,
  todayComplete,
}: ScheduleMobileViewProps) {
  const { t } = useTranslation(["schedule"])
  const { openDialog, setAddDay } = useSchedulePage()
  const { compactMode } = useScheduleDisplayPreferences()
  const prefersReduced = useMediaQuery("(prefers-reduced-motion: reduce)")
  const { nextWeek, previousWeek } = useScheduleUIActions()
  const weekOffset = useWeekOffset()
  const dayCardRefs = useRef<(HTMLDivElement | null)[]>([])
  const pendingDayScrollRef = useRef<number | null>(null)
  const hiddenWeekdays = useHiddenWeekdays()
  const visibleDayIndices = useMemo(
    () =>
      weekdayBackend.map((_, index) => index).filter((index) => !hiddenWeekdays.includes(index)),
    [weekdayBackend, hiddenWeekdays]
  )
  const [pickedDayIdx, setActiveDayIdx] = useState<number | null>(() =>
    hasToday && todayIdx >= 0 ? todayIdx : null
  )
  const selectedDayIdx = pickedDayIdx ?? (hasToday && todayIdx >= 0 ? todayIdx : 0)
  // A view that opens on another week takes today's tab once this week is shown.
  if (pickedDayIdx === null && hasToday && todayIdx >= 0) setActiveDayIdx(selectedDayIdx)
  const activeDayIdx = visibleDayIndices.includes(selectedDayIdx)
    ? selectedDayIdx
    : (visibleDayIndices[0] ?? -1)

  /* ── Week swipe direction tracking ────
     React-safe derived state pattern: setState during render is allowed
     when conditional (React docs: "Adjusting state during rendering").
     This ensures direction is correct on the FIRST frame — unlike useEffect
     which fires after paint, causing wrong-direction flicker. ──────────── */
  const [swipeDir, setSwipeDir] = useState<1 | -1>(1)
  const [prevWeek, setPrevWeek] = useState(weekOffset)

  if (weekOffset > prevWeek) {
    setSwipeDir(1) // content slides left → new week from right
    setPrevWeek(weekOffset)
  } else if (weekOffset < prevWeek) {
    setSwipeDir(-1) // content slides right → new week from left
    setPrevWeek(weekOffset)
  }

  // The week change itself sets the slide direction above, on the same render.
  const swipeHandlers = useSwipe({
    onSwipeLeft: nextWeek,
    onSwipeRight: previousWeek,
  })

  const lessonsByDay = useMemo(
    () => buildLessonsByDay(schedule, weekdayBackend),
    [schedule, weekdayBackend]
  )

  /* ── Scroll to day section (immediately if already mounted, or after DayColumn mounts) ── */
  const scrollToDay = useCallback(
    (idx: number) => {
      if (idx === activeDayIdx) {
        setActiveDayIdx(idx)
        dayCardRefs.current[idx]?.scrollIntoView({
          behavior: prefersReduced ? "instant" : "smooth",
          block: "start",
        })
        return
      }
      pendingDayScrollRef.current = idx
      setActiveDayIdx(idx)
    },
    [activeDayIdx, prefersReduced]
  )

  useEffect(() => {
    const behavior: ScrollBehavior = prefersReduced ? "instant" : "smooth"
    const activeDay = weekdayBackend[activeDayIdx]
    const activeTab = activeDay ? document.getElementById(`day-tab-${activeDay}`) : null
    activeTab?.scrollIntoView({ behavior, block: "nearest", inline: "nearest" })
    if (pendingDayScrollRef.current === activeDayIdx) {
      pendingDayScrollRef.current = null
      dayCardRefs.current[activeDayIdx]?.scrollIntoView({ behavior, block: "start" })
    }
  }, [activeDayIdx, prefersReduced, weekdayBackend])

  // Arrow key navigation between day tabs
  const handleTabKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
        e.preventDefault()
        const tabs = e.currentTarget.querySelectorAll<HTMLElement>('[role="tab"]')
        const current = document.activeElement
        const idx = Array.from(tabs).indexOf(current as HTMLElement)
        if (idx < 0) return
        const next =
          e.key === "ArrowRight" ? (idx + 1) % tabs.length : (idx - 1 + tabs.length) % tabs.length
        tabs[next]?.focus()
        const dayIndex = visibleDayIndices[next]
        if (dayIndex !== undefined) scrollToDay(dayIndex)
      }
    },
    [scrollToDay, visibleDayIndices]
  )

  // Keep the selected panel visible throughout the short directional entrance.
  const slideX = 16

  return (
    // The swipe handlers carry the pan-y touch-action the week swipe needs.
    <div className="mt-2 flex w-full flex-col gap-4" {...swipeHandlers}>
      {/* ── Day navigation chips ── */}
      {/* Scroll fade masks on edges */}
      {visibleDayIndices.length > 0 && (
        <div className="relative sched-chip-scroll">
          {/* eslint-disable-next-line jsx-a11y/interactive-supports-focus -- focus managed via child tab buttons */}
          <div
            role="tablist"
            aria-label={t("schedule:title.default")}
            className="scrollbar-hide flex gap-2 overflow-x-auto px-3 pb-2"
            onKeyDown={handleTabKeyDown}
          >
            {visibleDayIndices.map((i) => {
              const day = weekdayBackend[i]!
              // buildLessonsByDay initializes an entry for every weekdayBackend item.
              const count = lessonsByDay.get(day)!.length
              const isToday = hasToday && i === todayIdx
              const isActive = i === activeDayIdx
              return (
                <Badge
                  key={day}
                  id={`day-tab-${day}`}
                  as="button"
                  role="tab"
                  aria-controls={`day-panel-${day}`}
                  aria-selected={isActive}
                  tabIndex={isActive ? 0 : -1}
                  variant={isActive ? "solid" : "outline"}
                  tone={isActive ? "primary" : "default"}
                  // Day tabs are controls that borrow the pill shape, so the
                  // label keeps the body size rather than the small chip size.
                  // The solid primary variant paints the selected tab itself (fill and
                  // inverse text), and the switch crossfades through transition-colors.
                  className={cn(
                    "shrink-0 text-base font-medium transition-colors duration-fast",
                    !isActive &&
                      "border-border-subtle bg-surface text-text-primary hover:bg-surface-hover",
                    isToday && !isActive && "ring-1 ring-brand"
                  )}
                  onClick={() => scrollToDay(i)}
                >
                  <span className="flex items-center gap-0.5">
                    {weekdayShort[i] ?? getDayLabel(day)}
                    {count > 0 && (
                      <sup className={cn("text-[0.625rem] font-medium", !isActive && "opacity-70")}>
                        {count}
                      </sup>
                    )}
                  </span>
                </Badge>
              )
            })}
          </div>
        </div>
      )}

      {/* Only the selected day mounts its expensive DayColumn. */}
      {activeDayIdx >= 0 && (
        <>
          {weekdayBackend.map((day, i) =>
            i === activeDayIdx ? null : (
              <div
                key={day}
                id={`day-panel-${day}`}
                role="tabpanel"
                aria-labelledby={visibleDayIndices.includes(i) ? `day-tab-${day}` : undefined}
                hidden
              />
            )
          )}
          <m.div
            key={`${weekOffset}-${weekdayBackend[activeDayIdx]!}`}
            initial={reducedMotionInitial(prefersReduced, { x: swipeDir * slideX })}
            animate={{ x: 0 }}
            transition={reducedMotionTransition(prefersReduced, {
              type: "spring",
              stiffness: 260,
              damping: 26,
              mass: 0.9,
            })}
          >
            {(() => {
              const activeDay = weekdayBackend[activeDayIdx]!
              const activeLabel = weekdayLabels[activeDayIdx] ?? activeDay
              return (
                <DayColumn
                  ref={(el) => {
                    dayCardRefs.current[activeDayIdx] = el
                  }}
                  day={activeDay}
                  label={activeLabel}
                  lessons={lessonsByDay.get(activeDay)!}
                  isToday={hasToday && activeDayIdx === todayIdx}
                  isOnline={isOnline}
                  hasSchedule={rawSchedule.length > 0}
                  userRole={user?.role}
                  userId={user?.id}
                  conflictedIds={conflictedIds}
                  compact={compactMode}
                  currentLessonId={hasToday ? currentLesson?.id : undefined}
                  currentProgress={hasToday ? currentProgress : 0}
                  dayComplete={hasToday && activeDayIdx === todayIdx && todayComplete}
                  onAdd={() => {
                    setAddDay(activeDay)
                    openDialog("add")
                  }}
                  onLessonDelete={onDeleteLesson}
                  onOpenLesson={(lesson) => openDialog("details", lesson)}
                  onRetry={refresh}
                  getLessonTypeColor={getLessonTypeColor}
                  getLessonTypeLabel={getLessonTypeLabel}
                />
              )
            })()}
          </m.div>
        </>
      )}
      {visibleDayIndices.length === 0 && weekdayBackend.length > 0 && (
        <p role="status" className="text-center text-text-secondary">
          {t("schedule:empty.allFiltered")}
        </p>
      )}
    </div>
  )
}
