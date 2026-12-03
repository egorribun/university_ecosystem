import { useCallback, useEffect, useMemo, useRef, useState } from "react"

import type { DashboardStory } from "@/hooks/useDashboardStories"
import useMediaQuery from "@/hooks/useMediaQuery"
import { StoryList } from "./StoryList"
import { StoryViewer } from "./StoryViewer"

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
  const prefersReducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)")

  const displayStories = useMemo(() => {
    const filtered = Array.isArray(stories) ? stories.filter(Boolean) : []
    return filtered.slice(0, Math.max(1, maxVisibleStories))
  }, [stories, maxVisibleStories])

  const [activeStoryId, setActiveStoryId] = useState<string | null>(null)
  const activeStoryIndex =
    activeStoryId === null ? null : displayStories.findIndex((story) => story.id === activeStoryId)
  const isActiveStoryMissing = activeStoryId !== null && activeStoryIndex === -1
  const openIndex = isActiveStoryMissing ? null : activeStoryIndex
  const [progress, setProgress] = useState(0)
  const [isInteractionPaused, setIsInteractionPaused] = useState(false)
  const [isDocumentHidden, setIsDocumentHidden] = useState(false)
  const rafRef = useRef<number | null>(null)
  const autoStartRef = useRef<number>(0)
  /** Wave 54: Track elapsed time when pausing to avoid timer drift on resume (FIX-54-08) */
  const pausedElapsedRef = useRef<number>(0)
  const pauseStartedRef = useRef(false)
  const isPaused = isInteractionPaused || isDocumentHidden

  const [closeViewer] = useState<() => void>(() => () => {
    setActiveStoryId(null)
    setProgress(0)
    setIsInteractionPaused(false)
    pausedElapsedRef.current = 0
    pauseStartedRef.current = false
  })

  const goToIndex = useCallback(
    (nextIndex: number) => {
      const story = displayStories[nextIndex]
      if (!story) {
        closeViewer()
        return
      }
      setProgress(0)
      setActiveStoryId(story.id)
      onStoryOpen?.(story)
    },
    [closeViewer, displayStories, onStoryOpen]
  )

  const goNext = useCallback(() => {
    if (openIndex === null) return
    goToIndex(openIndex + 1)
  }, [openIndex, goToIndex])

  const goPrev = useCallback(() => {
    if (openIndex === null) return
    if (openIndex <= 0) {
      autoStartRef.current = performance.now()
      pausedElapsedRef.current = 0
      setProgress(0)
      return
    }
    goToIndex(openIndex - 1)
  }, [openIndex, goToIndex])

  useEffect(() => {
    if (activeStoryId === null) return
    if (isActiveStoryMissing) {
      closeViewer()
      return
    }
    setProgress(0)
    autoStartRef.current = performance.now()
    pausedElapsedRef.current = 0
    pauseStartedRef.current = document.visibilityState === "hidden"
  }, [activeStoryId, isActiveStoryMissing, closeViewer])

  useEffect(() => {
    if (openIndex === null || activeStoryId === null || prefersReducedMotion || isPaused) {
      return
    }

    let ownsPlayback = true
    const step = (timestamp: number) => {
      if (!ownsPlayback) return
      const elapsed = timestamp - autoStartRef.current
      const ratio = Math.min(1, elapsed / STORY_AUTO_ADVANCE_MS)
      setProgress(ratio * 100)
      if (ratio >= 1) {
        rafRef.current = null
        goNext()
        return
      }
      rafRef.current = requestAnimationFrame(step)
    }

    rafRef.current = requestAnimationFrame(step)

    return () => {
      ownsPlayback = false
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current)
        rafRef.current = null
      }
    }
  }, [openIndex, activeStoryId, goNext, prefersReducedMotion, isPaused])

  useEffect(() => {
    if (openIndex === null) return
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
  }, [openIndex, closeViewer, goNext, goPrev])

  const openStory = useCallback(
    (story: DashboardStory) => {
      autoStartRef.current = performance.now()
      setActiveStoryId(story.id)
      onStoryOpen?.(story)
    },
    [onStoryOpen]
  )

  const [pausePlayback] = useState<() => void>(() => () => {
    if (pauseStartedRef.current) return
    pausedElapsedRef.current = performance.now() - autoStartRef.current
    pauseStartedRef.current = true
  })

  const [resumePlayback] = useState<() => void>(() => () => {
    autoStartRef.current = performance.now() - pausedElapsedRef.current
    pauseStartedRef.current = false
  })

  const [handlePause] = useState<() => void>(() => () => {
    pausePlayback()
    setIsInteractionPaused(true)
  })

  const [handleResume] = useState<() => void>(() => () => {
    setIsInteractionPaused(false)
  })

  useEffect(() => {
    const handleVisibilityChange = () => {
      const hidden = document.visibilityState === "hidden"
      if (hidden) {
        pausePlayback()
        setIsDocumentHidden(true)
        return
      }

      setIsDocumentHidden(false)
      if (!isInteractionPaused) resumePlayback()
    }

    handleVisibilityChange()
    document.addEventListener("visibilitychange", handleVisibilityChange)
    return () => document.removeEventListener("visibilitychange", handleVisibilityChange)
  }, [isInteractionPaused, pausePlayback, resumePlayback])

  return (
    <>
      <StoryList
        stories={displayStories}
        loading={loading}
        onPrefetch={onPrefetch}
        onOpenStory={openStory}
        activeStoryId={activeStoryId ?? undefined}
        fitWholeStories={fitWholeStories}
      />
      <StoryViewer
        stories={displayStories}
        activeStoryIndex={openIndex}
        progress={progress}
        onClose={closeViewer}
        onNext={goNext}
        onPrev={goPrev}
        onPause={handlePause}
        onResume={handleResume}
      />
    </>
  )
}
