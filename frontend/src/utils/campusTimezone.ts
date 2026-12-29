import { formatDate, toDate, type DateInput } from "@/utils/date"

type CalendarDateParts = { year: number; month: number; day: number }
type CampusDateRange = "today" | "week" | "month" | ""
type CampusClockParts = {
  dateKey: string
  weekday: number
  hour: number
  minute: number
  second: number
}

// Building an Intl.DateTimeFormat is expensive and markers call these helpers on
// every render. The campus uses one zone, so a single slot per shape suffices.
function cachedFormatter(
  options: Omit<Intl.DateTimeFormatOptions, "timeZone">
): (timeZone: string) => Intl.DateTimeFormat {
  let slot: { timeZone: string; formatter: Intl.DateTimeFormat } | null = null
  return (timeZone) => {
    if (slot?.timeZone !== timeZone) {
      slot = { timeZone, formatter: new Intl.DateTimeFormat("en-CA", { ...options, timeZone }) }
    }
    return slot.formatter
  }
}

const getClockFormatter = cachedFormatter({
  calendar: "gregory",
  day: "2-digit",
  hour: "2-digit",
  hourCycle: "h23",
  minute: "2-digit",
  month: "2-digit",
  numberingSystem: "latn",
  second: "2-digit",
  year: "numeric",
})

const readNumericPart = (parts: Intl.DateTimeFormatPart[], type: string): number =>
  Number(parts.find((part) => part.type === type)!.value)

const toDateKey = (year: number, month: number, day: number): string =>
  `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`

const getCalendarParts = (date: Date, timeZone: string): CalendarDateParts => {
  const parts = getClockFormatter(timeZone).formatToParts(date)
  return {
    year: readNumericPart(parts, "year"),
    month: readNumericPart(parts, "month"),
    day: readNumericPart(parts, "day"),
  }
}

/** Calendar and clock fields of an actual instant, independent of the host timezone. */
export function getCampusClockParts(
  input: DateInput,
  timeZone: string | null
): CampusClockParts | null {
  const date = toDate(input)
  if (!timeZone || Number.isNaN(date.getTime())) return null
  try {
    const parts = getClockFormatter(timeZone).formatToParts(date)
    const read = (type: string) => readNumericPart(parts, type)
    const year = read("year")
    const month = read("month")
    const day = read("day")
    const utcDate = new Date(0)
    utcDate.setUTCFullYear(year, month - 1, day)
    utcDate.setUTCHours(0, 0, 0, 0)
    return {
      dateKey: toDateKey(year, month, day),
      weekday: utcDate.getUTCDay(),
      hour: read("hour"),
      minute: read("minute"),
      second: read("second"),
    }
  } catch {
    return null
  }
}

/**
 * "Today" for month grids that read local Date fields: a local-midnight Date
 * whose year/month/day are the instant's campus calendar date, so the grid
 * marks the same day as the campus schedule. Without a campus zone the
 * instant itself is returned and its browser-local fields remain the fallback.
 */
export function getCampusToday(input: DateInput, timeZone: string | null): Date {
  const date = toDate(input)
  const clock = getCampusClockParts(date, timeZone)
  if (clock === null) return date
  const [year, month, day] = clock.dateKey.split("-").map(Number)
  return new Date(year!, month! - 1, day!)
}

/** Returns the Gregorian YYYY-MM-DD date of an instant in the configured campus zone. */
export function getCampusDateKey(input: DateInput, timeZone: string | null): string | null {
  const date = toDate(input)
  if (!timeZone || Number.isNaN(date.getTime())) return null
  try {
    const { year, month, day } = getCalendarParts(date, timeZone)
    return toDateKey(year, month, day)
  } catch {
    return null
  }
}

/** Format an event instant only when the authoritative campus zone is available. */
export function formatCampusDate(
  input: DateInput,
  options: Intl.DateTimeFormatOptions,
  locale: string,
  timeZone: string | null
): string {
  return timeZone ? formatDate(input, { ...options, timeZone }, locale) : ""
}

// Times read on the 24-hour clock in every language; English alone would
// otherwise switch to AM and PM.
const LONG_DATE_TIME_OPTIONS: Intl.DateTimeFormatOptions = {
  year: "numeric",
  month: "long",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
}

/** Long date and time of an instant (news articles and comments) in the given zone. */
export function formatCampusDateTime(
  input: DateInput,
  locale: string,
  timeZone: string | null
): string {
  return formatCampusDate(input, LONG_DATE_TIME_OPTIONS, locale, timeZone)
}

/** Whether an instant falls on the same or the previous calendar day as `now` in the zone. */
export function getCampusRelativeDay(
  input: DateInput,
  now: DateInput,
  timeZone: string | null
): "today" | "yesterday" | null {
  const day = getCampusDateKey(input, timeZone)
  const today = getCampusDateKey(now, timeZone)
  if (today === null) return null
  if (day === today) return "today"
  return day === shiftCampusDateKey(today, -1) ? "yesterday" : null
}

export function shiftCampusDateKey(dateKey: string, days: number): string {
  const [year, month, day] = dateKey.split("-").map(Number)
  const shifted = new Date(Date.UTC(year!, month! - 1, day! + days))
  const shiftedYear = String(shifted.getUTCFullYear()).padStart(4, "0")
  const shiftedMonth = String(shifted.getUTCMonth() + 1).padStart(2, "0")
  const shiftedDay = String(shifted.getUTCDate()).padStart(2, "0")
  return `${shiftedYear}-${shiftedMonth}-${shiftedDay}`
}

/** Calendar-date boundaries are half-open, independent of host zone and DST day length. */
export function getCampusDateRangeKeys(
  range: CampusDateRange,
  now: Date,
  timeZone: string | null
): [string, string] | null {
  const today = getCampusDateKey(now, timeZone)
  if ((range !== "today" && range !== "week" && range !== "month") || !today || !timeZone) {
    return null
  }

  if (range === "today") return [today, shiftCampusDateKey(today, 1)]

  if (range === "week") {
    const [year, month, day] = today.split("-").map(Number)
    const dayOfWeek = new Date(Date.UTC(year!, month! - 1, day!)).getUTCDay()
    const mondayOffset = dayOfWeek === 0 ? -6 : 1 - dayOfWeek
    const start = shiftCampusDateKey(today, mondayOffset)
    return [start, shiftCampusDateKey(start, 7)]
  }

  const [year, month] = today.split("-").map(Number)
  const start = `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-01`
  const nextMonth = new Date(Date.UTC(year!, month!, 1))
  const nextYear = String(nextMonth.getUTCFullYear()).padStart(4, "0")
  const nextMonthNumber = String(nextMonth.getUTCMonth() + 1).padStart(2, "0")
  const end = `${nextYear}-${nextMonthNumber}-01`
  return [start, end]
}
