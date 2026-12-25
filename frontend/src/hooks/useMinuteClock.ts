import { useCallback, useSyncExternalStore } from "react"

const MINUTE_MS = 60_000
const floorToMinute = (timestamp: number): number => Math.floor(timestamp / MINUTE_MS) * MINUTE_MS

const minuteListeners = new Set<() => void>()
let minuteTimer: number | undefined
let sharedMinute = floorToMinute(Date.now())

function notifyMinuteListeners() {
  // useSyncExternalStore re-renders a subscriber only when its snapshot changed,
  // so an early tick that finds the same minute costs nothing.
  sharedMinute = floorToMinute(Date.now())
  for (const listener of minuteListeners) listener()
}

// Tick at each wall-clock minute boundary rather than every 60 s from the
// first subscription, so the floored value never lags by up to a minute. Each
// tick re-aims at the next boundary, so timer drift or an early tick self-corrects.
function scheduleMinuteTick() {
  const now = new Date()
  minuteTimer = window.setTimeout(
    () => {
      scheduleMinuteTick()
      notifyMinuteListeners()
    },
    MINUTE_MS - (now.getSeconds() * 1000 + now.getMilliseconds())
  )
}

function subscribeMinuteClock(listener: () => void): () => void {
  if (minuteListeners.size === 0) {
    sharedMinute = floorToMinute(Date.now())
    scheduleMinuteTick()
  }
  minuteListeners.add(listener)
  return () => {
    minuteListeners.delete(listener)
    if (minuteListeners.size === 0) {
      window.clearTimeout(minuteTimer)
      minuteTimer = undefined
    }
  }
}

const noopSubscribe = () => () => undefined

function getClientMinuteSnapshot(): number {
  if (minuteListeners.size === 0) {
    sharedMinute = floorToMinute(Date.now())
  }
  return sharedMinute
}

function getServerMinuteSnapshot(): number {
  return floorToMinute(Date.now())
}

/**
 * Current time in epoch ms floored to the minute boundary, refreshed once a
 * minute via a single ref-counted shared timer across all active subscribers.
 * Pass `enabled = false` when a card's relative time badge can no longer change.
 */
export function useMinuteClock(enabled = true): number {
  const subscribe = useCallback(
    (listener: () => void) => (enabled ? subscribeMinuteClock(listener) : noopSubscribe()),
    [enabled]
  )
  return useSyncExternalStore(subscribe, getClientMinuteSnapshot, getServerMinuteSnapshot)
}
