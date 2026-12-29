/**
 * General-purpose schedule utilities.
 * Used by dashboard components and useClock.
 *
 * `parseMinutes` re-exported from canonical source
 * to eliminate duplication with components/schedule/scheduleUtils.ts.
 */

import { getCampusClockParts } from "@/utils/campusTimezone"

export { parseMinutes } from "@/components/schedule/scheduleUtils"

export const pad = (n: number) => String(n).padStart(2, "0")

export const fmtTime = (s?: string) =>
  !s ? "" : s.length >= 16 && s[10] === "T" ? s.slice(11, 16) : s.slice(0, 5)

const DAY_MS = 86_400_000
const WEEK_MS = 7 * DAY_MS

/**
 * The Monday of the calendar week of `date`, read from its local fields, as a UTC
 * midnight: whole weeks apart whatever the clock changes of a time zone.
 */
export const calendarWeekStart = (date: Date) =>
  Date.UTC(date.getFullYear(), date.getMonth(), date.getDate() - ((date.getDay() + 6) % 7))

/** The Monday of the week `weekOffset` weeks from the week of `today`. */
export const offsetWeekStart = (today: Date, weekOffset: number) =>
  calendarWeekStart(today) + weekOffset * WEEK_MS

/** How many weeks the week of `date` lies from the week of `today`. */
export const weekOffsetOfDate = (date: Date, today: Date) =>
  (calendarWeekStart(date) - calendarWeekStart(today)) / WEEK_MS

/**
 * ISO-8601 week number of a Gregorian calendar date (`month` counts from 0), as
 * Python's ``date.isocalendar()`` reports it: weeks start on Monday and week 1
 * holds the year's first Thursday. No time zone is involved.
 */
const isoWeekOfCalendarDate = (year: number, month: number, day: number): number => {
  const thursday = new Date(0)
  thursday.setUTCFullYear(year, month, day)
  thursday.setUTCHours(0, 0, 0, 0)
  thursday.setUTCDate(thursday.getUTCDate() + 3 - ((thursday.getUTCDay() + 6) % 7))
  const yearStart = new Date(0)
  yearStart.setUTCFullYear(thursday.getUTCFullYear(), 0, 1)
  yearStart.setUTCHours(0, 0, 0, 0)
  return Math.floor((thursday.getTime() - yearStart.getTime()) / DAY_MS / 7) + 1
}

/** ISO-8601 week number of the selected calendar date, read in the campus zone when given. */
export const isoWeekNumber = (date: Date, timeZone?: string | null): number => {
  const campusClock = timeZone ? getCampusClockParts(date, timeZone) : null
  if (!campusClock)
    return isoWeekOfCalendarDate(date.getFullYear(), date.getMonth(), date.getDate())
  const [campusYear, campusMonth, campusDay] = campusClock.dateKey.split("-").map(Number)
  return isoWeekOfCalendarDate(campusYear!, campusMonth! - 1, campusDay!)
}

const weekParity = (week: number) => (week % 2 === 0 ? "even" : "odd")

/** Campus ISO parity when configured; existing callers retain the local-calendar default. */
export const nowParity = (date: Date = new Date(), timeZone?: string | null) =>
  weekParity(isoWeekNumber(date, timeZone))

/** ISO parity of a calendar date given as year, 0-based month and day, in any host zone. */
export const calendarDateParity = (year: number, month: number, day: number) =>
  weekParity(isoWeekOfCalendarDate(year, month, day))

/** ISO parity of a UTC-midnight week start returned by `calendarWeekStart` or `offsetWeekStart`. */
export const weekStartParity = (weekStart: number) => {
  const monday = new Date(weekStart)
  return calendarDateParity(monday.getUTCFullYear(), monday.getUTCMonth(), monday.getUTCDate())
}

/** Whether `offset` weeks from `today` gives a representable calendar week. */
export const isValidWeekOffset = (offset: number, today: Date = new Date()): boolean => {
  if (!Number.isSafeInteger(offset)) return false
  const weekStart = offsetWeekStart(today, offset)
  const monday = new Date(weekStart)
  const sunday = new Date(weekStart + 6 * DAY_MS)
  return (
    !Number.isNaN(sunday.getTime()) &&
    Number.isFinite(
      isoWeekOfCalendarDate(monday.getUTCFullYear(), monday.getUTCMonth(), monday.getUTCDate())
    )
  )
}
