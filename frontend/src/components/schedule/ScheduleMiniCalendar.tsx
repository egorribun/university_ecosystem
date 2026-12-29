import { useMemo, useState, useCallback, useEffect, useRef } from "react"
import { useTranslation } from "react-i18next"
import { ChevronLeft, ChevronRight } from "lucide-react"
import { cn } from "@/utils/cn"
import { useIsomorphicLayoutEffect } from "@/hooks/useIsomorphicLayoutEffect"
import { useScheduleClock } from "@/hooks/useScheduleClock"
import { useCampusTimezone } from "@/contexts/CampusTimezoneContext"
import { getCampusToday } from "@/utils/campusTimezone"
import { monthDayNumbers } from "@/components/schedule/scheduleUtils"

interface ScheduleMiniCalendarProps {
  /** Days that have lessons (0-based day-of-month) */
  lessonDays?: Set<number>
  /** Current month to display (default: now) */
  month?: Date
  /** Shared instant; standalone calendars own their clock. */
  nowTick?: Date
  /** Currently selected calendar date */
  selectedDate?: Date | null
  onMonthChange?: (date: Date) => void
  /** Called when a day is clicked */
  onDayClick?: (date: Date) => void
  /** Show loading skeleton */
  isLoading?: boolean
  className?: string
}

export function ScheduleMiniCalendar({
  lessonDays = new Set(),
  month,
  nowTick,
  selectedDate,
  onMonthChange,
  onDayClick,
  isLoading = false,
  className,
}: ScheduleMiniCalendarProps) {
  const { t, i18n } = useTranslation(["common"])
  const timeZone = useCampusTimezone()
  const localNow = useScheduleClock(nowTick === undefined)
  // Mark the campus calendar day, the same day the schedule grid treats as
  // today; the browser-local day is only the fallback without a campus zone.
  const today = getCampusToday(nowTick ?? localNow, timeZone)

  // Controlled + uncontrolled month support
  const [internalMonth, setInternalMonth] = useState(() => month ?? today)
  const displayMonth = month ?? internalMonth
  const [focusedDate, setFocusedDate] = useState(() => {
    const initialMonth = month ?? today
    const isCurrentMonth =
      initialMonth.getFullYear() === today.getFullYear() &&
      initialMonth.getMonth() === today.getMonth()
    return new Date(
      initialMonth.getFullYear(),
      initialMonth.getMonth(),
      isCurrentMonth ? today.getDate() : 1
    )
  })
  const gridRef = useRef<HTMLDivElement | null>(null)
  const nextMonthButtonRef = useRef<HTMLButtonElement | null>(null)
  const pendingTodayFocusRef = useRef(false)
  const pendingKeyboardFocusRef = useRef<{ target: Date; origin: Date } | null>(null)

  const year = displayMonth.getFullYear()
  const monthIdx = displayMonth.getMonth()

  // i18n weekday labels (Mon-Sun) — no hardcoded Russian
  const weekdayLabels = useMemo(() => {
    const formatter = new Intl.DateTimeFormat(i18n.language, { weekday: "narrow" })
    // Jan 6 2025 is a Monday — generate Mon→Sun labels
    return Array.from({ length: 7 }, (_, i) => formatter.format(new Date(2025, 0, 6 + i)))
  }, [i18n.language])

  const { days, firstDayOffset } = useMemo(() => {
    // Monday = 0, Sunday = 6
    const firstDay = new Date(year, monthIdx, 1).getDay()
    const offset = firstDay === 0 ? 6 : firstDay - 1 // shift to Monday-start

    return { days: monthDayNumbers(year, monthIdx), firstDayOffset: offset }
  }, [year, monthIdx])

  const todayDate = today.getDate()
  const isCurrentMonth = today.getFullYear() === year && today.getMonth() === monthIdx
  const rovingDay =
    focusedDate.getFullYear() === year && focusedDate.getMonth() === monthIdx
      ? focusedDate.getDate()
      : isCurrentMonth
        ? todayDate
        : 1

  useEffect(() => {
    const pendingFocus = pendingKeyboardFocusRef.current
    if (!pendingFocus) return

    pendingKeyboardFocusRef.current = null
    const { target, origin } = pendingFocus
    const targetMonthIsDisplayed = target.getFullYear() === year && target.getMonth() === monthIdx
    const focusDate = targetMonthIsDisplayed ? target : origin
    if (!targetMonthIsDisplayed) setFocusedDate(origin)

    gridRef.current
      ?.querySelector<HTMLButtonElement>(`[data-calendar-day="${focusDate.getDate()}"]`)
      ?.focus()
  }, [year, monthIdx, focusedDate])

  useIsomorphicLayoutEffect(() => {
    if (!isCurrentMonth || !pendingTodayFocusRef.current) return
    pendingTodayFocusRef.current = false
    gridRef.current?.querySelector<HTMLButtonElement>('[aria-current="date"]')?.focus()
  }, [isCurrentMonth])

  // Locale-aware month label
  const monthLabel = displayMonth.toLocaleDateString(i18n.language, {
    month: "long",
    year: "numeric",
  })

  const changeMonth = useCallback(
    (delta: number) => {
      const next = new Date(year, monthIdx + delta, 1)
      setInternalMonth(next)
      onMonthChange?.(next)
    },
    [year, monthIdx, onMonthChange]
  )

  const handleDayClick = useCallback(
    (day: number) => {
      setFocusedDate(new Date(year, monthIdx, day))
      onDayClick?.(new Date(year, monthIdx, day))
    },
    [year, monthIdx, onDayClick]
  )

  const handleDayKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLButtonElement>, day: number) => {
      const column = (firstDayOffset + day - 1) % 7
      let nextDay: number

      switch (event.key) {
        case "ArrowLeft":
          nextDay = day - 1
          break
        case "ArrowRight":
          nextDay = day + 1
          break
        case "ArrowUp":
          nextDay = day - 7
          break
        case "ArrowDown":
          nextDay = day + 7
          break
        case "Home":
          nextDay = Math.max(1, day - column)
          break
        case "End":
          nextDay = Math.min(days.length, day + 6 - column)
          break
        default:
          return
      }

      event.preventDefault()
      const nextDate = new Date(year, monthIdx, nextDay)
      pendingKeyboardFocusRef.current = {
        target: nextDate,
        origin: new Date(year, monthIdx, day),
      }
      if (nextDate.getMonth() !== monthIdx) {
        const nextMonth = new Date(nextDate.getFullYear(), nextDate.getMonth(), 1)
        setInternalMonth(nextMonth)
        onMonthChange?.(nextMonth)
      }
      setFocusedDate(nextDate)
    },
    [days.length, firstDayOffset, monthIdx, onMonthChange, year]
  )

  // Date formatter for day aria-labels
  const dayFormatter = useMemo(
    () => new Intl.DateTimeFormat(i18n.language, { dateStyle: "long" }),
    [i18n.language]
  )

  return (
    <div className={cn("rounded-xl border border-border-subtle bg-surface p-3", className)}>
      {/* ── Month navigation ──────────────────────────── */}
      <div className="mb-3 flex items-center justify-between gap-1">
        <button
          type="button"
          onClick={() => changeMonth(-1)}
          aria-label={t("common:prev")}
          className="-ml-2 flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center rounded-lg text-text-secondary transition-colors hover:bg-surface-hover hover:text-text-primary focus-visible:ring-2 focus-visible:ring-brand"
        >
          <ChevronLeft size={14} aria-hidden="true" />
        </button>
        <span className="min-w-0 truncate text-center text-sm font-semibold capitalize text-text-primary">
          {monthLabel}
        </span>
        <button
          type="button"
          ref={nextMonthButtonRef}
          onBlur={() => {
            pendingTodayFocusRef.current = false
          }}
          onClick={() => changeMonth(1)}
          aria-label={t("common:next")}
          className="-mr-2 flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center rounded-lg text-text-secondary transition-colors hover:bg-surface-hover hover:text-text-primary focus-visible:ring-2 focus-visible:ring-brand"
        >
          <ChevronRight size={14} aria-hidden="true" />
        </button>
      </div>

      {/* Quick-return to current month when navigated away */}
      {!isCurrentMonth && (
        <div className="mb-2 flex justify-center">
          <button
            type="button"
            onClick={(event) => {
              const currentDay = getCampusToday(new Date(), timeZone)
              if (document.activeElement === event.currentTarget) {
                // Keep focus on a persistent control while the parent commits the month.
                nextMonthButtonRef.current?.focus()
                pendingTodayFocusRef.current = true
                setFocusedDate(currentDay)
              }
              setInternalMonth(currentDay)
              onMonthChange?.(currentDay)
            }}
            className="group/today inline-flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand"
          >
            <span className="rounded-md bg-brand-solid px-2 py-1 text-[0.625rem] font-medium text-on-brand transition-colors group-hover/today:bg-brand-solid-hover">
              {t("common:today")}
            </span>
          </button>
        </div>
      )}

      {/* ── Weekday headers ───────────────────────────── */}
      <div className="mb-1 grid grid-cols-7 gap-0">
        {weekdayLabels.map((label, i) => (
          <div
            key={i}
            className="flex h-6 items-center justify-center text-[0.625rem] font-medium text-text-secondary"
          >
            {label}
          </div>
        ))}
      </div>

      {/* ── Day grid ──────────────────────────────────────────────────
           (a11y/ARIA): added `role="row"` week wrappers (with
          `display: contents` so CSS Grid layout is preserved) + `role="gridcell"`
          on all cells. ARIA grid pattern requires row containers; date-picker
          variant per WAI-ARIA APG. `aria-busy="true"` during loading
          suppresses aria-required-children check while skeleton renders.
          Closes axe `aria-required-children` on monthLabel grid.
      */}
      <div
        ref={gridRef}
        className="grid grid-cols-7 gap-0"
        role="grid"
        aria-label={monthLabel}
        aria-busy={isLoading ? "true" : undefined}
      >
        {isLoading
          ? Array.from({ length: 35 }).map((_, i) => (
              <div
                key={`skel-${i}`}
                className="flex h-11 items-center justify-center"
                role="presentation"
              >
                {/* Flat placeholder, the same pulse as the shared Skeleton. */}
                <div className="h-6 w-6 animate-pulse rounded-full bg-surface-hover motion-reduce:animate-none" />
              </div>
            ))
          : (() => {
              // Build flat cell array (offset + days), then chunk into weeks
              type Cell = { kind: "empty"; key: string } | { kind: "day"; day: number }
              // The weekday columns before the 1st stay empty: six at most,
              // Monday to Saturday, when the month starts on a Sunday.
              const cells: Cell[] = [0, 1, 2, 3, 4, 5]
                .slice(0, firstDayOffset)
                .map((column): Cell => ({ kind: "empty", key: `offset-${column}` }))
                .concat(days.map((day): Cell => ({ kind: "day", day })))
              // Chunk into weeks of 7 (last week may be partial; that's OK
              // per ARIA grid spec — rows can have variable cell counts).
              // A month reaches into six weeks at most.
              const weeks = [0, 7, 14, 21, 28, 35]
                .map((start) => cells.slice(start, start + 7))
                .filter((week) => week.length > 0)
              return weeks.map((week, weekI) => (
                <div
                  key={`week-${weekI}`}
                  role="row"
                  aria-rowindex={weekI + 1}
                  style={{ display: "contents" }}
                >
                  {week.map((cell, colI) => {
                    if (cell.kind === "empty") {
                      return (
                        <div
                          key={cell.key}
                          role="gridcell"
                          aria-colindex={colI + 1}
                          className="h-11"
                        />
                      )
                    }
                    const day = cell.day
                    const isToday = isCurrentMonth && day === todayDate
                    const isSelected =
                      selectedDate != null &&
                      selectedDate.getFullYear() === year &&
                      selectedDate.getMonth() === monthIdx &&
                      selectedDate.getDate() === day
                    const fullDate = new Date(year, monthIdx, day)
                    return (
                      <div
                        key={day}
                        role="gridcell"
                        aria-colindex={colI + 1}
                        aria-selected={isSelected ? "true" : undefined}
                        className="flex items-center justify-center"
                      >
                        <button
                          type="button"
                          className="sched-cal-day min-h-[44px] min-w-[44px] p-1.5 bg-clip-content! after:bottom-2! text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand"
                          data-calendar-day={day}
                          tabIndex={day === rovingDay ? 0 : -1}
                          data-today={isToday ? "true" : undefined}
                          data-has-lessons={lessonDays.has(day) ? "true" : undefined}
                          aria-label={dayFormatter.format(fullDate)}
                          aria-current={isToday ? "date" : undefined}
                          onKeyDown={(event) => handleDayKeyDown(event, day)}
                          onClick={() => handleDayClick(day)}
                        >
                          {day}
                        </button>
                      </div>
                    )
                  })}
                </div>
              ))
            })()}
      </div>
    </div>
  )
}
