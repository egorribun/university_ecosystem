/**
 * roomStatus.ts — Determines whether a campus room is currently free or busy
 * based on today's lesson schedule.
 *
 * Wave 108 — room occupancy status for map page.
 */

export type RoomStatus = {
  status: "free" | "busy"
  busyUntil?: string
}

interface LessonSlot {
  room?: string | null
  start_time?: string | null
  end_time?: string | null
}

const CLOCK_TIME = /^(\d{1,2}):(\d{1,2})(?:$|:\d{1,2}$|:\d{1,2}\.\d+$)/
// Lessons are campus wall times that the API stores and returns as UTC
// date-times, so the Z or offset carries no instant and is ignored.
const CAMPUS_WALL_DATETIME = /^\d{4}-\d{2}-\d{2}T(\d{2}):(\d{2})(?:$|:\d{2}$|:\d{2}\.\d+$)/
const EXPLICIT_TIME_ZONE = /(?:Z|[+-]\d{2}:\d{2})$/i

function createCampusTimeFormatter(timeZone: string): Intl.DateTimeFormat | null {
  try {
    return new Intl.DateTimeFormat("en-GB", {
      timeZone,
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    })
  } catch {
    return null
  }
}

function getMinutesInCampusTime(date: Date, formatter: Intl.DateTimeFormat): number {
  if (!Number.isFinite(date.getTime())) return Number.NaN
  const parts = formatter.formatToParts(date)
  const hour = Number(parts.find((part) => part.type === "hour")?.value)
  const minute = Number(parts.find((part) => part.type === "minute")?.value)
  return Number.isInteger(hour) && Number.isInteger(minute) ? hour * 60 + minute : Number.NaN
}

/**
 * Read a lesson boundary as its literal campus clock time, the same way the
 * schedule page and the dashboard read it. Only the current instant is
 * converted to the campus timezone.
 */
function parseCampusMinutes(value: string | null | undefined): number {
  if (typeof value !== "string") return Number.NaN

  const clock =
    CLOCK_TIME.exec(value) ?? CAMPUS_WALL_DATETIME.exec(value.replace(EXPLICIT_TIME_ZONE, ""))
  if (!clock) return Number.NaN
  const hour = Number(clock[1])
  const minute = Number(clock[2])
  return hour <= 23 && minute <= 59 ? hour * 60 + minute : Number.NaN
}

function formatCampusClock(minutes: number): string {
  const hour = Math.floor(minutes / 60)
  const minute = minutes % 60
  return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`
}

/**
 * Check if a room is currently occupied by a lesson.
 *
 * @param roomId Full room ID, e.g. "ГУК-305"
 * @param todayLessons Today's lessons (may include other rooms)
 * @param timeZone Server-configured campus IANA timezone
 * @param now Override for testability (defaults to the current instant)
 */
export function getRoomStatus(
  roomId: string,
  todayLessons: LessonSlot[],
  timeZone: string,
  now?: Date
): RoomStatus | null {
  const formatter = createCampusTimeFormatter(timeZone)
  if (!formatter) return null

  const current = now ?? new Date()
  const nowMinutes = getMinutesInCampusTime(current, formatter)
  if (!Number.isFinite(nowMinutes)) return null

  for (const lesson of todayLessons) {
    if (lesson.room !== roomId) continue

    const start = parseCampusMinutes(lesson.start_time)
    const end = parseCampusMinutes(lesson.end_time)

    // Every comparison with NaN is false, so a missing or unparseable time
    // never marks the room busy.
    // Handle midnight wraparound (e.g. start=22:00, end=02:00); a zero-length
    // lesson occupies nothing.
    const isBusy =
      end < start
        ? nowMinutes >= start || nowMinutes < end
        : start <= nowMinutes && nowMinutes < end

    if (isBusy) {
      // Preserve clock-only display strings; show date-times as their clock time.
      const busyUntil =
        lesson.end_time && CLOCK_TIME.test(lesson.end_time)
          ? lesson.end_time
          : formatCampusClock(end)
      return { status: "busy", busyUntil }
    }
  }

  return { status: "free" }
}
