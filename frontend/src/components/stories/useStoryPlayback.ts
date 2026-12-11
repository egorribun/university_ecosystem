import { useRef, useState } from "react"
import { useIsomorphicLayoutEffect } from "@/hooks/useIsomorphicLayoutEffect"

/**
 * Progress is published in whole steps of this many percent: 25 updates per
 * story instead of one per animation frame. The accessible value and the
 * reduced-motion bar read these steps; the animated bar moves between them on
 * its own, in CSS.
 */
export const STORY_PROGRESS_STEP_PERCENT = 4

export interface StoryPlaybackOptions {
  /**
   * Identity of one playback of one story, or `null` while nothing plays. A
   * new key starts again from zero; the same key keeps its elapsed time across
   * pauses and refreshes of the same story.
   */
  clockKey: string | null
  /** Length of one story, in milliseconds (positive). */
  durationMs: number
  /** Holds the clock: pointer hold, hidden tab or a dialog over the viewer. */
  paused: boolean
  /** Called when the playing story reaches its full duration. */
  onComplete: () => void
}

export interface StoryPlayback {
  /** Elapsed share of the playing story in whole steps, from 0 to 100. */
  progress: number
  /** Changes whenever playback starts or resumes; the animated bar restarts with it. */
  runKey: string
  /** Elapsed time at which the current run started, in milliseconds. */
  runOffsetMs: number
}

type ClockRecord = { clockKey: string | null; elapsedMs: number; runs: number }
type RunSnapshot = { clockKey: string | null; run: number; offsetMs: number; progress: number }

const IDLE_RUN = { run: 0, offsetMs: 0, progress: 0 }

/** Whole-step percentage of the elapsed time; integer maths keeps 1300 of 6500 at exactly 20. */
export function storyProgressStep(elapsedMs: number, durationMs: number): number {
  const steps = Math.floor((elapsedMs * 100) / (durationMs * STORY_PROGRESS_STEP_PERCENT))
  return Math.min(100, steps * STORY_PROGRESS_STEP_PERCENT)
}

/**
 * The single clock of the story viewer. One timeout at a time wakes it at the
 * next progress step, and the step that reaches the full duration advances the
 * story, so the published progress and the switch can never disagree. Elapsed
 * time is read from `performance.now()` on every wake-up, so late timers do not
 * accumulate drift.
 */
export function useStoryPlayback({
  clockKey,
  durationMs,
  paused,
  onComplete,
}: StoryPlaybackOptions): StoryPlayback {
  const clockRef = useRef<ClockRecord>({ clockKey: null, elapsedMs: 0, runs: 0 })
  const [snapshot, setSnapshot] = useState<RunSnapshot>({ clockKey: null, ...IDLE_RUN })
  const onCompleteRef = useRef(onComplete)

  useIsomorphicLayoutEffect(() => {
    onCompleteRef.current = onComplete
  }, [onComplete])

  // A layout effect stops the clock in the commit that pauses it and restarts
  // the bar before the next paint, so a resumed bar never shows a stale frame.
  useIsomorphicLayoutEffect(() => {
    if (clockKey === null || paused) return undefined

    const previous = clockRef.current
    const resumes = previous.clockKey === clockKey
    const offsetMs = resumes ? previous.elapsedMs : 0
    const run = resumes ? previous.runs + 1 : 0
    const stepMs = (durationMs * STORY_PROGRESS_STEP_PERCENT) / 100
    const startedAt = performance.now()
    const readElapsed = () => Math.min(durationMs, offsetMs + performance.now() - startedAt)
    let timer: ReturnType<typeof setTimeout> | undefined

    const record = (elapsedMs: number) => {
      clockRef.current = { clockKey, elapsedMs, runs: run }
    }
    const publish = (elapsedMs: number) => {
      record(elapsedMs)
      setSnapshot({ clockKey, run, offsetMs, progress: storyProgressStep(elapsedMs, durationMs) })
    }
    const handleStep = () => {
      const elapsedMs = readElapsed()
      if (elapsedMs >= durationMs) {
        record(elapsedMs)
        onCompleteRef.current()
        return
      }
      publish(elapsedMs)
      waitForNextStep(elapsedMs)
    }
    const waitForNextStep = (elapsedMs: number) => {
      const nextStepMs = Math.min(durationMs, (Math.floor(elapsedMs / stepMs) + 1) * stepMs)
      timer = setTimeout(handleStep, nextStepMs - elapsedMs)
    }

    publish(offsetMs)
    waitForNextStep(offsetMs)
    return () => {
      clearTimeout(timer)
      record(readElapsed())
    }
  }, [clockKey, durationMs, paused])

  const current = snapshot.clockKey === clockKey ? snapshot : IDLE_RUN
  return {
    progress: current.progress,
    runKey: `${clockKey}:${current.run}`,
    runOffsetMs: current.offsetMs,
  }
}
