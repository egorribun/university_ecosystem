import { useEffect, useState } from "react"

/**
 * Whole seconds until a code can be sent again, counting down each second.
 * It is 0 when the moment has passed or the server named none.
 */
export function useResendCountdown(availableAt: string | null | undefined): number {
  const [now, setNow] = useState(() => Date.now())
  const target = availableAt ? Date.parse(availableAt) : Number.NaN
  const seconds = Number.isFinite(target) ? Math.max(0, Math.ceil((target - now) / 1000)) : 0

  // A new deadline is measured from the current time, not from the last tick.
  useEffect(() => {
    setNow(Date.now())
  }, [availableAt])

  // Each tick arms the next one, also a tick that leaves the number unchanged.
  useEffect(() => {
    if (seconds === 0) return
    const timer = window.setTimeout(() => setNow(Date.now()), 1000)
    return () => window.clearTimeout(timer)
  }, [now, seconds])

  return seconds
}
