import { useEffect, useState, useSyncExternalStore } from "react"

const MINUTE_MS = 60_000
const subscribeToHydration = () => () => undefined
const getClientSnapshot = () => true
const getServerSnapshot = () => false

/**
 * Current time in epoch ms, refreshed once a minute. Memos that decide "live",
 * "ended" or "upcoming" take this value as a dependency so they re-evaluate as
 * the clock passes an event boundary instead of freezing at mount time.
 */
export function useMinuteClock(): number {
  const isClient = useSyncExternalStore(subscribeToHydration, getClientSnapshot, getServerSnapshot)
  const [now, setNow] = useState(() => (isClient ? Date.now() : 0))

  useEffect(() => {
    setNow(Date.now())
    const timer = window.setInterval(() => setNow(Date.now()), MINUTE_MS)
    return () => window.clearInterval(timer)
  }, [])

  return isClient ? now : 0
}
