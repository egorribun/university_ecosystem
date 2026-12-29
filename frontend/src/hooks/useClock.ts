import { useState, useEffect } from "react"
import { useCampusTimezone } from "@/contexts/CampusTimezoneContext"
import { formatCampusDate, getCampusClockParts } from "@/utils/campusTimezone"
import { pad } from "@/utils/scheduleUtils"

const DATE_OPTIONS: Intl.DateTimeFormatOptions = {
  weekday: "long",
  day: "numeric",
  month: "long",
}

const getCurrentMinute = (now: Date) => {
  const d = new Date(now)
  d.setSeconds(0, 0)
  return d
}

export function useClock(locale: string) {
  const timeZone = useCampusTimezone()
  // Keep SSR and the browser's first render independent of their timezones.
  // The live clock is only available after hydration.
  const [time, setTime] = useState(() => new Date(0))
  const [isReady, setIsReady] = useState(false)

  useEffect(() => {
    const now = new Date()
    setTime(getCurrentMinute(now))
    setIsReady(true)

    let timeoutId: number | undefined
    const scheduleNextTick = (current: Date) => {
      const msUntilNextMinute = 60_000 - (current.getSeconds() * 1000 + current.getMilliseconds())
      timeoutId = window.setTimeout(() => {
        const ticked = new Date()
        setTime(getCurrentMinute(ticked))
        scheduleNextTick(ticked)
      }, msUntilNextMinute)
    }

    scheduleNextTick(now)
    return () => {
      window.clearTimeout(timeoutId)
    }
  }, [])

  // Lesson and event times are campus wall-clock times, so the dashboard clock
  // and date follow the campus zone too; the browser's local clock is only the
  // fallback while that zone is unavailable.
  const campusClock = isReady ? getCampusClockParts(time, timeZone) : null
  const hh = isReady ? pad(campusClock?.hour ?? time.getHours()) : "--"
  const mm = isReady ? pad(campusClock?.minute ?? time.getMinutes()) : "--"
  const dateStr = !isReady
    ? ""
    : campusClock
      ? formatCampusDate(time, DATE_OPTIONS, locale, timeZone)
      : time.toLocaleDateString(locale, DATE_OPTIONS)

  return { hh, mm, dateStr, time, isReady }
}
