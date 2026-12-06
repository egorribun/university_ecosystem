import { useCallback, useEffect, useMemo, useState } from "react"

import type { DashboardStory } from "@/hooks/useDashboardStories"
import { StoryList } from "./StoryList"
import { StoryViewer } from "./StoryViewer"
import { useStoryPlayback } from "./useStoryPlayback"

const STORY_AUTO_ADVANCE_MS = 6500

type DashboardStoriesProps = {
  stories: DashboardStory[]
  loading?: boolean
  onPrefetch?: () => void
  onStoryOpen?: (story: DashboardStory) => void
  maxVisibleStories?: number
  /** Show whole circles only (see StoryList `fitWholeStories`). */
  fitWholeStories?: boolean
}

export default function DashboardStories({
  stories,
  loading = false,
  onPrefetch,
  onStoryOpen,
  maxVisibleStories = 12,
  fitWholeStories = false,
}: DashboardStoriesProps) {
  const displayStories = useMemo(() => {
    const filtered = Array.isArray(stories) ? stories.filter(Boolean) : []
    return filtered.slice(0, Math.max(1, maxVisibleStories))
  }, [stories, maxVisibleStories])

  const [activeStoryId, setActiveStoryId] = useState<string | null>(null)
  // Every open, story switch and replay is a new playback that starts at zero;
  // pauses and refreshes of the same story keep the one that is running.
  const [playbackRun, setPlaybackRun] = useState(0)
  const activeStoryIndex =
    activeStoryId === null ? null : displayStories.findIndex((story) => story.id === activeStoryId)
  const isActiveStoryMissing = activeStoryId !== null && activeStoryIndex === -1
  const openIndex = isActiveStoryMissing ? null : activeStoryIndex
  // Each pause owner is tracked separately, so releasing one (a pointer)
  // cannot resume playback that another (a hidden tab, a dialog) still holds.
  const [isInteractionPaused, setIsInteractionPaused] = useState(false)
  const [isDocumentHidden, setIsDocumentHidden] = useState(false)
  const [isCovered, setIsCovered] = useState(false)
  const isPaused = isInteractionPaused || isDocumentHidden || isCovered

  const [closeViewer] = useState<() => void>(() => () => {
    setActiveStoryId(null)
    setIsInteractionPaused(false)
    setIsCovered(false)
  })

  const showStory = useCallback(
    (story: DashboardStory) => {
      setActiveStoryId(story.id)
      setPlaybackRun((run) => run + 1)
      onStoryOpen?.(story)
    },
    [onStoryOpen]
  )

  const goToIndex = useCallback(
    (nextIndex: number) => {
      const story = displayStories[nextIndex]
      if (!story) {
        closeViewer()
        return
      }
      showStory(story)
    },
    [closeViewer, displayStories, showStory]
  )

  const goNext = useCallback(() => {
    if (openIndex === null) return
    goToIndex(openIndex + 1)
  }, [openIndex, goToIndex])

  const goPrev = useCallback(() => {
    if (openIndex === null) return
    if (openIndex <= 0) {
      // Nothing precedes the first story, so Previous plays it from the start.
      setPlaybackRun((run) => run + 1)
      return
    }
    goToIndex(openIndex - 1)
  }, [openIndex, goToIndex])

  const playback = useStoryPlayback({
    clockKey: openIndex === null ? null : `${activeStoryId}#${playbackRun}`,
    durationMs: STORY_AUTO_ADVANCE_MS,
    paused: isPaused,
    onComplete: goNext,
  })

  useEffect(() => {
    if (isActiveStoryMissing) closeViewer()
  }, [isActiveStoryMissing, closeViewer])

  useEffect(() => {
    // A dialog opened over the viewer owns the keyboard until it closes.
    if (openIndex === null || isCovered) return
    const handleKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault()
        closeViewer()
      }
      if (event.key === "ArrowRight") {
        event.preventDefault()
        goNext()
      }
      if (event.key === "ArrowLeft") {
        event.preventDefault()
        goPrev()
      }
    }
    window.addEventListener("keydown", handleKey)
    return () => window.removeEventListener("keydown", handleKey)
  }, [openIndex, isCovered, closeViewer, goNext, goPrev])

  useEffect(() => {
    const handleVisibilityChange = () => {
      setIsDocumentHidden(document.visibilityState === "hidden")
    }

    handleVisibilityChange()
    document.addEventListener("visibilitychange", handleVisibilityChange)
    return () => document.removeEventListener("visibilitychange", handleVisibilityChange)
  }, [])

  const handlePause = useCallback(() => setIsInteractionPaused(true), [])
  const handleResume = useCallback(() => setIsInteractionPaused(false), [])

  return (
    <>
      <StoryList
        stories={displayStories}
        loading={loading}
        onPrefetch={onPrefetch}
        onOpenStory={showStory}
        activeStoryId={activeStoryId ?? undefined}
        fitWholeStories={fitWholeStories}
      />
      <StoryViewer
        stories={displayStories}
        activeStoryIndex={openIndex}
        progress={playback.progress}
        run={{
          key: playback.runKey,
          offsetMs: playback.runOffsetMs,
          durationMs: STORY_AUTO_ADVANCE_MS,
          paused: isPaused,
        }}
        onClose={closeViewer}
        onNext={goNext}
        onPrev={goPrev}
        onPause={handlePause}
        onResume={handleResume}
        onCoveredChange={setIsCovered}
      />
    </>
  )
}
