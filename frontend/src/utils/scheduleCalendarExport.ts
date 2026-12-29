import {
  getEndTimeStr,
  getTimeStr,
  type Lesson,
  type WeekdayConfig,
} from "@/components/schedule/scheduleUtils"
import { getCampusClockParts, shiftCampusDateKey } from "@/utils/campusTimezone"
import { calendarDateParity } from "@/utils/scheduleUtils"

export interface ScheduleExportLabels {
  lessonFallback?: string
  typePrefix?: string
}

export interface GoogleCalendarOccurrence {
  dateKey: string
  timeZone: string
}

type GoogleCalendarSelection =
  | { status: "ready"; lesson: Lesson; occurrence: GoogleCalendarOccurrence }
  | { status: "unavailable" | "empty" | "invalid-time" }

interface GoogleCalendarSelectionInput {
  schedule: readonly Lesson[]
  weekdayConfigs: readonly WeekdayConfig[]
  visibleWeekdays: readonly string[]
  selectedGroup: string | null
  now: Date
  weekOffset: number
  timeZone: string | null
  available: boolean
}

const CALENDAR_WEEKDAY_OFFSETS = new Map<string, number>([
  ["mon", 0],
  ["tue", 1],
  ["wed", 2],
  ["thu", 3],
  ["fri", 4],
  ["sat", 5],
  ["sun", 6],
])
// The checked values are already shaped HH:MM and year-month-day: these reject
// hours and minutes beyond the clock and a year that is not four digits.
const VALID_EXPORT_TIME = /(?:[01]\d|2[0-3]):[0-5]\d/
const VALID_EXPORT_DATE_KEY = /^\d{4}-\d{2}-\d{2}/

interface Candidate {
  lesson: Lesson
  rank: number
  offset: number
  start: string
}

/** The earlier weekday wins, then the earlier start time, then the smaller lesson ID. */
function precedes(candidate: Candidate, other: Candidate): boolean {
  const order = candidate.rank - other.rank || candidate.start.localeCompare(other.start)
  return order < 0 || (order === 0 && candidate.lesson.id < other.lesson.id)
}

export function selectGoogleCalendarLesson({
  schedule,
  weekdayConfigs,
  visibleWeekdays,
  selectedGroup,
  now,
  weekOffset,
  timeZone,
  available,
}: GoogleCalendarSelectionInput): GoogleCalendarSelection {
  if (!available || !selectedGroup?.trim() || !timeZone || !Number.isSafeInteger(weekOffset)) {
    return { status: "unavailable" }
  }

  const clock = getCampusClockParts(now, timeZone)
  if (!clock) return { status: "unavailable" }

  const dayOffset = weekOffset * 7 - ((clock.weekday + 6) % 7)
  const campusMidnight = Date.parse(`${clock.dateKey}T00:00:00Z`)
  const selectedMondayTime = campusMidnight + dayOffset * 86_400_000
  // A week beyond the representable date range has no Monday.
  if (Number.isNaN(new Date(selectedMondayTime).getTime())) return { status: "unavailable" }

  const monday = shiftCampusDateKey(clock.dateKey, dayOffset)
  if (
    !VALID_EXPORT_DATE_KEY.test(monday) ||
    Date.parse(`${monday}T00:00:00Z`) !== selectedMondayTime
  ) {
    return { status: "unavailable" }
  }

  const [mondayYear, mondayMonth, mondayDay] = monday.split("-").map(Number)
  const occurrenceParity = calendarDateParity(mondayYear!, mondayMonth! - 1, mondayDay!)
  const offsets = new Map<string, number>()
  for (const config of weekdayConfigs) {
    const offset = CALENDAR_WEEKDAY_OFFSETS.get(config.id)
    if (offset === undefined) continue
    for (const backend of config.backend) offsets.set(backend, offset)
  }

  let first: Candidate | undefined
  for (const lesson of schedule) {
    const rank = visibleWeekdays.indexOf(lesson.weekday)
    const offset = offsets.get(lesson.weekday)
    if (rank < 0 || offset === undefined) continue
    if (lesson.parity !== "both" && lesson.parity !== occurrenceParity) continue
    const candidate = { lesson, rank, offset, start: getTimeStr(lesson) }
    if (!first || precedes(candidate, first)) first = candidate
  }
  if (!first) return { status: "empty" }
  if (first.lesson.group_id && first.lesson.group_id !== selectedGroup) {
    return { status: "unavailable" }
  }

  const end = getEndTimeStr(first.lesson)
  if (!VALID_EXPORT_TIME.test(first.start) || !VALID_EXPORT_TIME.test(end) || end <= first.start) {
    return { status: "invalid-time" }
  }

  const dateKey = shiftCampusDateKey(monday, first.offset)
  const occurrenceTime = Date.parse(`${dateKey}T00:00:00Z`)
  if (
    !VALID_EXPORT_DATE_KEY.test(dateKey) ||
    occurrenceTime !== selectedMondayTime + first.offset * 86_400_000
  ) {
    return { status: "unavailable" }
  }

  return {
    status: "ready",
    lesson: { ...first.lesson, start_time: first.start, end_time: end },
    occurrence: { dateKey, timeZone },
  }
}

/**
 * Generate a Google Calendar event creation URL for a lesson.
 * Opens in a new tab.
 */
export function generateGoogleCalendarUrl(
  lesson: Lesson,
  date: Date | GoogleCalendarOccurrence,
  labels?: ScheduleExportLabels
): string {
  const subject = lesson.subject ?? labels?.lessonFallback ?? "Lesson"
  const teacher = lesson.teacher ? ` (${lesson.teacher})` : ""
  const title = `${subject}${teacher}`
  const location = lesson.room ?? ""

  // Build date strings in Google Calendar format: YYYYMMDDTHHMMSS
  const startTime = date instanceof Date ? (lesson.start_time ?? "09:00") : getTimeStr(lesson)
  const endTime = date instanceof Date ? (lesson.end_time ?? "10:30") : getEndTimeStr(lesson)
  const [sh, sm] = startTime.split(":").map(Number)
  const [eh, em] = endTime.split(":").map(Number)

  let datePart: string
  if (date instanceof Date) {
    const year = date.getFullYear()
    const month = String(date.getMonth() + 1).padStart(2, "0")
    const day = String(date.getDate()).padStart(2, "0")
    datePart = `${year}${month}${day}`
  } else {
    datePart = date.dateKey.replaceAll("-", "")
  }

  const startStr = `${datePart}T${String(sh).padStart(2, "0")}${String(sm).padStart(2, "0")}00`
  const endStr = `${datePart}T${String(eh).padStart(2, "0")}${String(em).padStart(2, "0")}00`

  const params = new URLSearchParams({
    action: "TEMPLATE",
    text: title,
    dates: `${startStr}/${endStr}`,
    location,
    details: labels?.typePrefix
      ? labels.typePrefix.replace("{{type}}", lesson.lesson_type ?? "")
      : (lesson.lesson_type ?? ""),
  })

  if (!(date instanceof Date)) params.set("ctz", date.timeZone)

  return `https://calendar.google.com/calendar/r/eventedit?${params.toString()}`
}
