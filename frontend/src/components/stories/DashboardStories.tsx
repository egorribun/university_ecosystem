import { useCallback, useEffect, useMemo, useState } from "react"

import type { DashboardStory } from "@/hooks/useDashboardStories"
import { StoryList } from "./StoryList"
import { StoryViewer } from "./StoryViewer"
import { useStoryPlayback } from "./useStoryPlayback"

const STORY_AUTO_ADVANCE_MS = 6500

/** Controls that Space already activates; on them Space keeps its own meaning. */
const SPACE_ACTIVATED_CONTROLS = "button, input, select, textarea, [role='button']"

/**
 * The playback toggle of the viewer, as in video players: K anywhere (by key
 * position, so any keyboard layout), Space unless it activates the focused
 * control. Held keys and modified chords (Ctrl+K opens search) do not toggle.
 */
function isPlaybackToggleKey(event: KeyboardEvent): boolean {
  if (event.repeat || event.ctrlKey || event.metaKey || event.altKey) return false
  if (event.code === "KeyK") return true
  return (
    event.key === " " &&
    !(event.target instanceof Element && event.target.closest(SPACE_ACTIVATED_CONTROLS))
  )
}

type DashboardStoriesProps = {
  stories: DashboardStory[]
  loading?: boolean
  /** Shows an error alert when no stories are cached. */
  isError?: boolean
  offline?: boolean
  onRetry?: () => void
  onPrefetch?: () => void
  onStoryOpen?: (story: DashboardStory) => void
  maxVisibleStories?: number
  /** Show whole circles only (see StoryList `fitWholeStories`). */
  fitWholeStories?: boolean
}

export default function DashboardStories({
  stories,
  loading = false,
  isError = false,
  offline = false,
  onRetry,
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
  const isActiveStoryMissing = activeStoryIndex === -1
  const openIndex = isActiveStoryMissing ? null : activeStoryIndex
  // Each pause owner is tracked separately, so releasing one (a pointer)
  // cannot resume playback that another (a hidden tab, a dialog, the user's
  // pause button or shortcut) still holds.
  const [isInteractionPaused, setIsInteractionPaused] = useState(false)
  const [isDocumentHidden, setIsDocumentHidden] = useState(false)
  const [isCovered, setIsCovered] = useState(false)
  // WCAG 2.2.2: the pause button, K and Space hold playback until the user
  // resumes it; the hold survives story switches and ends with the viewer.
  const [isPausedByUser, setIsPausedByUser] = useState(false)
  const isPaused = isInteractionPaused || isDocumentHidden || isCovered || isPausedByUser

  const [closeViewer] = useState<() => void>(() => () => {
    setActiveStoryId(null)
    setIsInteractionPaused(false)
    setIsCovered(false)
    setIsPausedByUser(false)
  })
  const [togglePause] = useState<() => void>(() => () => setIsPausedByUser((paused) => !paused))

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
      if (isPlaybackToggleKey(event)) {
        event.preventDefault()
        togglePause()
      }
    }
    window.addEventListener("keydown", handleKey)
    return () => window.removeEventListener("keydown", handleKey)
  }, [openIndex, isCovered, closeViewer, goNext, goPrev, togglePause])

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
        isError={isError}
        offline={offline}
        onRetry={onRetry}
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
        pausedByUser={isPausedByUser}
        onTogglePause={togglePause}
        onCoveredChange={setIsCovered}
      />
    </>
  )
}
