import type { BuildingHours } from "@/data/campusBuildings"
import { getCampusClockParts } from "@/utils/campusTimezone"

export function isOpenNow(
  hours: BuildingHours,
  now: Date,
  timeZone: string | null
): boolean | null {
  // Callers pass the authoritative campus zone explicitly; unavailable config is not "closed".
  const clock = getCampusClockParts(now, timeZone)
  if (clock === null) return null
  const day = clock.weekday

  let todayHours: string
  if (day === 0) todayHours = hours.sunday
  else if (day === 6) todayHours = hours.saturday
  else todayHours = hours.weekday

  if (!todayHours) return false

  if (todayHours === "24/7") return true
  // "closed"/"закрыто" and any other text without a time range fall through
  // the pattern below.

  const match = todayHours.match(/(\d{1,2}):(\d{2})\s*[–-]\s*(\d{1,2}):(\d{2})/)
  if (!match) return false

  const openMinutes = parseInt(match[1]!, 10) * 60 + parseInt(match[2]!, 10)
  const closeMinutes = parseInt(match[3]!, 10) * 60 + parseInt(match[4]!, 10)
  const nowMinutes = clock.hour * 60 + clock.minute

  // Handle midnight wraparound (e.g. "22:00–02:00")
  if (closeMinutes <= openMinutes) {
    return nowMinutes >= openMinutes || nowMinutes < closeMinutes
  }
  return nowMinutes >= openMinutes && nowMinutes < closeMinutes
}
