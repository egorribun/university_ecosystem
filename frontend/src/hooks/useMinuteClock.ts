import { useEffect, useState } from "react"

const MINUTE_MS = 60_000
const floorToMinute = (timestamp: number): number => Math.floor(timestamp / MINUTE_MS) * MINUTE_MS

/**
 * Current time in epoch ms floored to the minute boundary, refreshed once a
 * minute. Memos that decide "live", "ended", "upcoming" or campus-today
 * filtering take this value as a dependency so SSR and initial hydration agree
 * within the same minute while re-evaluating as the clock passes boundaries.
 */
export function useMinuteClock(): number {
  const [now, setNow] = useState(() => floorToMinute(Date.now()))

  useEffect(() => {
    const timer = window.setInterval(() => setNow(floorToMinute(Date.now())), MINUTE_MS)
    return () => window.clearInterval(timer)
  }, [])

  return now
}
