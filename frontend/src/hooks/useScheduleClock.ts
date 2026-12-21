import { useEffect, useState, useSyncExternalStore } from "react"

const TICKER_INTERVAL_MS = 30_000
const subscribeToHydration = () => () => undefined
const getClientSnapshot = () => true
const getServerSnapshot: () => boolean = () => false

/**
 * Share an actual minute-granular instant without creating a second active ticker.
 * The server renders, and the browser hydrates, at the request's instant
 * (`__ssrNowGetter__`, carried by the router's dehydrated state): the first
 * paint shows the real date without a hydration mismatch. Once mounted the
 * clock catches up with the browser even while disabled; only an enabled
 * clock keeps ticking.
 */
export function useScheduleClock(enabled = true): Date {
  const isClient = useSyncExternalStore(subscribeToHydration, getClientSnapshot, getServerSnapshot)
  const [nowTick, setNowTick] = useState(
    () => new Date((!isClient && globalThis.__ssrNowGetter__?.()) || Date.now())
  )

  useEffect(() => {
    const tick = () => {
      if (document.visibilityState === "hidden") return
      const now = new Date()
      const minute = Math.floor(now.getTime() / 60_000)
      setNowTick((previous) => {
        const previousMinute = Math.floor(previous.getTime() / 60_000)
        return previousMinute === minute ? previous : now
      })
    }
    tick()
    if (!enabled) return
    const id = setInterval(tick, TICKER_INTERVAL_MS)
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") tick()
    }
    document.addEventListener("visibilitychange", onVisibilityChange)
    return () => {
      clearInterval(id)
      document.removeEventListener("visibilitychange", onVisibilityChange)
    }
  }, [enabled])

  return nowTick
}
