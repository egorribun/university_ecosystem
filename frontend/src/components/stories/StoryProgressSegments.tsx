import type { CSSProperties } from "react"
import { useTranslation } from "react-i18next"

import type { DashboardStory } from "@/hooks/useDashboardStories"
import { cn } from "@/utils/cn"

/** Timing of the active story's bar, owned by the viewer's playback clock. */
export interface StoryRun {
  /** Identity of the current uninterrupted run; a new key restarts the bar. */
  key: string
  /** Elapsed time at which the run started, in milliseconds. */
  offsetMs: number
  /** Length of one story, in milliseconds. */
  durationMs: number
  /** Whether playback is held (pointer hold, hidden tab, a dialog on top). */
  paused: boolean
}

interface StoryProgressSegmentsProps {
  stories: DashboardStory[]
  activeIndex: number
  /** Whole-step progress of the active story, from the playback clock. */
  progress: number
  run: StoryRun
  reducedMotion: boolean
}

const scaleFor = (value: number): CSSProperties => ({ transform: `scaleX(${value / 100})` })

/**
 * One segment per story: finished stories are full, upcoming ones empty. The
 * active fill runs a compositor-only `scaleX` keyframe animation over the
 * story's duration, started at the clock's elapsed time and frozen with
 * `animation-play-state` while playback is held; every new run remounts it,
 * so a restart never animates backwards. Under reduced motion the fill jumps
 * between the clock's whole steps instead. The segments sit on the dark cover
 * scrim, so the white track and fill read the same over bright and dark covers.
 */
export function StoryProgressSegments({
  stories,
  activeIndex,
  progress,
  run,
  reducedMotion,
}: StoryProgressSegmentsProps) {
  const { t } = useTranslation("dashboard")

  return (
    <div className="absolute left-(--space-4) right-(--space-4) top-(--space-4) flex items-center gap-(--space-2) rounded-full bg-cover-scrim p-(--space-15) sm:left-(--space-6) sm:right-(--space-6)">
      {stories.map((story, index) => {
        const isActive = index === activeIndex
        const value = index < activeIndex ? 100 : isActive ? progress : 0
        const animated = isActive && !reducedMotion
        return (
          <div
            key={story.id}
            role="progressbar"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={value}
            aria-label={t("stories.viewer.aria.progress", {
              index: index + 1,
              total: stories.length,
              title: story.title,
            })}
            // Only the active segment is a live region (A11Y-54-01), and its
            // value changes once per step, never per frame.
            aria-live={isActive ? "polite" : undefined}
            className="relative h-1 flex-1 overflow-hidden rounded-full bg-white/[calc(var(--opacity-medium)*100%)]"
          >
            <div
              key={animated ? run.key : "static"}
              className={cn(
                "h-full w-full origin-left rounded-full bg-white",
                animated && "animate-story-progress"
              )}
              style={
                animated
                  ? {
                      ...scaleFor(value),
                      animationDuration: `${run.durationMs}ms`,
                      animationDelay: `${-run.offsetMs}ms`,
                      animationPlayState: run.paused ? "paused" : "running",
                    }
                  : scaleFor(value)
              }
            />
          </div>
        )
      })}
    </div>
  )
}
