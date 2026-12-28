/**
 * FlipCountdown — Flip-clock style MM:SS countdown.
 * Shows when next lesson starts in < 30 minutes.
 * CSS 3D card-flip on digit change. (Idea #13).
 */
import { useState, useEffect, useRef, useSyncExternalStore } from "react"
import { useTranslation } from "react-i18next"
import { cn } from "@/utils/cn"
import { useCampusTimezone } from "@/contexts/CampusTimezoneContext"
import { getCampusClockParts } from "@/utils/campusTimezone"

interface FlipCountdownProps {
  /** Target time in minutes since midnight */
  targetMinutes: number
  /** Called when countdown reaches zero */
  onComplete?: () => void
  className?: string
}

export function padTwo(n: number): string {
  return n < 10 ? `0${n}` : `${n}`
}

export function shouldFlipDigit(value: string, current: string): boolean {
  return value !== current
}

export function getSecondsUntilTarget(
  targetMinutes: number,
  now: Date,
  timeZone: string | null = null
): number {
  const clock = getCampusClockParts(now, timeZone)
  const nowSecs = clock
    ? clock.hour * 3600 + clock.minute * 60 + clock.second
    : now.getHours() * 3600 + now.getMinutes() * 60 + now.getSeconds()
  return Math.max(0, targetMinutes * 60 - nowSecs)
}

export function shouldTickCountdown(visibilityState: DocumentVisibilityState): boolean {
  return visibilityState !== "hidden"
}

export function isCountdownUrgent(secondsLeft: number): boolean {
  return secondsLeft > 0 && secondsLeft <= 300
}

export function shouldRenderFlipFlaps(flipping: boolean): boolean {
  return flipping
}

export function shouldCompleteCountdown(secondsLeft: number): boolean {
  return secondsLeft === 0
}

export function invokeCountdownCompletion(onComplete: (() => void) | undefined): void {
  onComplete?.()
}

export function createFlipResetCleanup(onReset: () => void, durationMs: number): () => void {
  const timer = setTimeout(onReset, durationMs)
  return () => clearTimeout(timer)
}

function FlipDigit({ value, label }: { value: string; label: string }) {
  const [current, setCurrent] = useState(value)
  const [previous, setPrevious] = useState(value)
  const [flipping, setFlipping] = useState(false)
  const currentRef = useRef(value)

  useEffect(() => {
    if (shouldFlipDigit(value, currentRef.current)) {
      setPrevious(currentRef.current)
      setCurrent(value)
      currentRef.current = value
      setFlipping(true)
      // Duration synced with CSS bottom flap (0.25s delay + 0.5s duration = 750ms)
      const FLIP_DURATION_MS = 750
      return createFlipResetCleanup(() => setFlipping(false), FLIP_DURATION_MS)
    }
  }, [value])

  return (
    <div className="sched-flip-digit-group" aria-label={`${value} ${label}`}>
      <div className={cn("sched-flip-digit", flipping && "sched-flip-active")}>
        {/* Static top half — shows current value */}
        <div className="sched-flip-top">
          <span>{current}</span>
        </div>
        {/* Static bottom half — shows current value */}
        <div className="sched-flip-bottom">
          <span>{current}</span>
        </div>
        {/* Animated top flap — flips down from previous to current */}
        {shouldRenderFlipFlaps(flipping) && (
          <div className="sched-flip-top-flap">
            <span>{previous}</span>
          </div>
        )}
        {/* Animated bottom flap — reveals current value */}
        {shouldRenderFlipFlaps(flipping) && (
          <div className="sched-flip-bottom-flap">
            <span>{current}</span>
          </div>
        )}
      </div>
    </div>
  )
}

const subscribeToHydration = () => () => undefined
const getClientSnapshot = () => true
const getServerSnapshot = () => false

export function FlipCountdown({ targetMinutes, onComplete, className }: FlipCountdownProps) {
  const { t } = useTranslation(["schedule"])
  const timeZone = useCampusTimezone()
  const isClient = useSyncExternalStore(subscribeToHydration, getClientSnapshot, getServerSnapshot)
  const [secondsLeft, setSecondsLeft] = useState<number | null>(() =>
    isClient ? getSecondsUntilTarget(targetMinutes, new Date(), timeZone) : null
  )
  const onCompleteRef = useRef(onComplete)
  useEffect(() => {
    onCompleteRef.current = onComplete
  }, [onComplete])

  /* SetInterval(1000) replaces rAF — countdown only needs 1fps.
     Pauses when tab hidden (Page Visibility API) to save battery. */
  useEffect(() => {
    const initial = getSecondsUntilTarget(targetMinutes, new Date(), timeZone)
    setSecondsLeft(initial)
    if (shouldCompleteCountdown(initial)) {
      return
    }
    const id = setInterval(() => {
      if (!shouldTickCountdown(document.visibilityState)) return
      const next = getSecondsUntilTarget(targetMinutes, new Date(), timeZone)
      setSecondsLeft(next)
      if (shouldCompleteCountdown(next)) {
        invokeCountdownCompletion(onCompleteRef.current)
        clearInterval(id)
      }
    }, 1000)
    return () => clearInterval(id)
  }, [targetMinutes, timeZone])

  const activeSeconds = isClient ? secondsLeft : null
  const mins = activeSeconds === null ? 0 : Math.floor(activeSeconds / 60)
  const secs = activeSeconds === null ? 0 : activeSeconds % 60
  const minStr = activeSeconds === null ? "--" : padTwo(mins)
  const secStr = activeSeconds === null ? "--" : padTwo(secs)
  const isUrgent = activeSeconds !== null && isCountdownUrgent(activeSeconds) // Last 5 minutes

  return (
    <div
      className={cn("sched-flip-countdown inline-flex items-center gap-1", className)}
      role="timer"
      aria-live="off"
      aria-label={t("schedule:countdown.ariaLabel", {
        mins: t("schedule:countdown.minutes", { count: mins }),
        secs: t("schedule:countdown.seconds", { count: secs }),
      })}
      data-urgent={isUrgent || undefined}
    >
      <FlipDigit value={minStr[0]!} label={t("schedule:countdown.tensOfMinutes")} />
      <FlipDigit value={minStr[1]!} label={t("schedule:countdown.unitMinutes")} />
      <span className="sched-flip-colon">:</span>
      <FlipDigit value={secStr[0]!} label={t("schedule:countdown.tensOfSeconds")} />
      <FlipDigit value={secStr[1]!} label={t("schedule:countdown.unitSeconds")} />
    </div>
  )
}
