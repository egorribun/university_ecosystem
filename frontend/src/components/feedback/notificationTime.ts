import {
  formatCampusDate,
  formatCampusDateTime,
  getCampusDateKey,
  getCampusRelativeDay,
} from "@/utils/campusTimezone"
import { toDate, type DateInput } from "@/utils/date"

export interface NotificationTime {
  /** Machine-readable instant for `<time dateTime>`. */
  iso: string
  /** "5 minutes ago", "yesterday", or a date. */
  relative: string
  /** Full date and time, for the tooltip. */
  absolute: string
}

const MINUTE_MS = 60_000
const HOUR_MS = 60 * MINUTE_MS

/**
 * When a notification arrived, phrased the way a feed reads: `justNow` within
 * the first minute (a server clock slightly ahead included), minutes then
 * hours ago within the same campus day, "yesterday", then the date, with its
 * year once that differs from the current one. Days are those of the campus
 * display zone; without that zone, or for an unreadable instant, there is no
 * label.
 */
export function getNotificationTime(
  createdAt: DateInput,
  now: Date,
  locale: string,
  timeZone: string | null,
  justNow: string
): NotificationTime | null {
  const date = toDate(createdAt)
  const dateKey = getCampusDateKey(date, timeZone)
  const todayKey = getCampusDateKey(now, timeZone)
  if (dateKey === null || todayKey === null) return null

  const absolute = formatCampusDateTime(date, locale, timeZone)
  const iso = date.toISOString()
  const elapsed = now.getTime() - date.getTime()
  const rtf = new Intl.RelativeTimeFormat(locale, { numeric: "auto" })
  const relativeDay = getCampusRelativeDay(date, now, timeZone)

  let relative: string
  if (elapsed < MINUTE_MS) {
    relative = justNow
  } else if (elapsed < HOUR_MS) {
    relative = rtf.format(-Math.floor(elapsed / MINUTE_MS), "minute")
  } else if (relativeDay === "today") {
    relative = rtf.format(-Math.floor(elapsed / HOUR_MS), "hour")
  } else if (relativeDay === "yesterday") {
    relative = rtf.format(-1, "day")
  } else {
    const sameYear = dateKey.slice(0, 4) === todayKey.slice(0, 4)
    relative = formatCampusDate(
      date,
      sameYear
        ? { day: "numeric", month: "long" }
        : { day: "numeric", month: "long", year: "numeric" },
      locale,
      timeZone
    )
  }
  return { iso, relative, absolute }
}
