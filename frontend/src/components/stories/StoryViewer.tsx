import { useRef, useId, useCallback, useEffect, useSyncExternalStore } from "react"
import { createPortal } from "react-dom"
import { useTranslation } from "react-i18next"
import { Link } from "@tanstack/react-router"
import { ChevronLeft, ChevronRight, Pause, Play, X } from "lucide-react"
import { cn } from "@/utils/cn"
import { Button, type ButtonProps } from "@/components/ui/Button"
import SmartImage from "@/components/media/SmartImage"
import type { DashboardStory } from "@/hooks/useDashboardStories"
import { useSwipe } from "@/hooks/useSwipe"
import useFocusTrap from "@/hooks/useFocusTrap"
import useMediaQuery from "@/hooks/useMediaQuery"
import { sanitizeHttpUrl } from "@/utils/sanitize"
import { useAppShell } from "@/contexts/AppShellContext"
import { StoryProgressSegments, type StoryRun } from "./StoryProgressSegments"

const STORY_VIEWER_OVERLAY_ID = "story-viewer"

/** Round scrim buttons in the viewer header: pause or play, and close. */
const STORY_HEADER_BUTTON_CLASS =
  "inline-flex h-(--space-11) w-(--space-11) items-center justify-center rounded-full bg-cover-scrim text-white transition-colors duration-fast ease-out hover:bg-black focus-visible:outline focus-visible:ring-2 focus-visible:ring-white"

interface StoryViewerProps {
  stories: DashboardStory[]
  activeStoryIndex: number | null
  /** Whole-step progress of the active story (see useStoryPlayback). */
  progress: number
  /** Timing of the active story's animated bar. */
  run: StoryRun
  onClose: () => void
  onNext: () => void
  onPrev: () => void
  onPause: () => void
  onResume: () => void
  /** Whether the user has paused playback with the pause button or K / Space. */
  pausedByUser: boolean
  /** Pauses or resumes playback (the pause button). */
  onTogglePause: () => void
  /** Reports whether another dialog has opened over the viewer and taken focus. */
  onCoveredChange: (covered: boolean) => void
}

function noopSubscription(): void {}

const subscribeToClientReady = Function.prototype.bind.bind(noopSubscription) as (
  listener: () => void
) => () => void
const getClientReadySnapshot = Boolean.bind(null, true) as () => boolean
const getServerReadySnapshot = Boolean.bind(null, false) as () => boolean

const hasControlChar = (value: string): boolean => {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}

const linkPropsFor = (url: string): ButtonProps<typeof Link> | ButtonProps<"a"> | null => {
  const trimmed = url.trim()
  if (!trimmed || hasControlChar(trimmed)) return null
  if (/^\/(?!\/|\\)/.test(trimmed)) {
    return { as: Link, to: trimmed } satisfies ButtonProps<typeof Link>
  }
  if (/^https?:\/\//i.test(trimmed)) {
    const safeExternal = sanitizeHttpUrl(trimmed)
    if (!safeExternal) return null
    return {
      as: "a" as const,
      href: safeExternal,
      target: "_blank",
      rel: "noreferrer" as const,
    } satisfies ButtonProps<"a">
  }
  return null
}

export const StoryViewer = ({
  stories,
  activeStoryIndex,
  progress,
  run,
  onClose,
  onNext,
  onPrev,
  onPause,
  onResume,
  pausedByUser,
  onTogglePause,
  onCoveredChange,
}: StoryViewerProps) => {
  const { t } = useTranslation("dashboard")
  const prefersReducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)")
  const closeButtonRef = useRef<HTMLButtonElement | null>(null)
  const dialogTitleId = useId()
  const dialogInstructionsId = useId()

  const isClient = useSyncExternalStore(
    subscribeToClientReady,
    getClientReadySnapshot,
    getServerReadySnapshot
  )

  const { setOverlayState } = useAppShell()
  const dialogTrapRef = useFocusTrap<HTMLDivElement>({
    active: activeStoryIndex !== null,
    initialFocus: () => closeButtonRef.current ?? undefined,
    // A dialog opened over the viewer (search, for example) pauses this trap;
    // playback and the story shortcuts wait until it closes.
    onPause: () => onCoveredChange(true),
    onUnpause: () => onCoveredChange(false),
  })

  // The app shell owns body scroll locking so overlapping overlays (mobile
  // menu, map sidebar) release it only when the last one closes.
  const isOpen = activeStoryIndex !== null
  useEffect(() => {
    if (!isOpen) return undefined
    setOverlayState(STORY_VIEWER_OVERLAY_ID, { blurred: false, scrollLocked: true })
    return () => setOverlayState(STORY_VIEWER_OVERLAY_ID, null)
  }, [isOpen, setOverlayState])

  const swipeHandlers = useSwipe({
    onSwipeLeft: onNext,
    onSwipeRight: onPrev,
    threshold: 48,
    timeout: 500,
    pinchZoom: true,
  })

  const handlePointerDown = useCallback(
    (e: React.PointerEvent) => {
      onPause()
      swipeHandlers.onPointerDown(e)
    },
    [swipeHandlers, onPause]
  )

  const handlePointerUp = useCallback(
    (e: React.PointerEvent) => {
      onResume()
      swipeHandlers.onPointerUp(e)
    },
    [swipeHandlers, onResume]
  )

  const handlePointerCancel = useCallback(
    (e: React.PointerEvent) => {
      onResume()
      swipeHandlers.onPointerCancel(e)
    },
    [swipeHandlers, onResume]
  )

  const handlePointerLeave = useCallback(
    (e: React.PointerEvent) => {
      onResume()
      swipeHandlers.onPointerLeave(e)
    },
    [swipeHandlers, onResume]
  )

  if (!isClient || activeStoryIndex === null) return null

  const viewerStory = stories[activeStoryIndex]
  if (!viewerStory) return null

  const nextStory = stories[activeStoryIndex + 1] ?? null
  const nextStoryImage = nextStory?.cover_url_optimized ?? nextStory?.cover_url ?? null
  const viewerStoryLink = viewerStory.cta_url ? linkPropsFor(viewerStory.cta_url) : null
  const storyDialogLabel = t("stories.viewer.aria.dialog", {
    title: viewerStory.title,
    index: activeStoryIndex + 1,
    total: stories.length,
  })

  return createPortal(
    // Wave 54: css-scale-in entrance animation via @starting-style (DESIGN-54-04)
    <div className="css-scale-in fixed inset-0 flex items-center justify-center p-(--fluid-px) z-overlay">
      {/* Wave 54: div with role=presentation, not button (FIX-54-03) */}
      <div
        role="presentation"
        className="pointer-events-auto absolute inset-0 z-base w-full h-full cursor-default bg-black/[calc(var(--opacity-heavy)*100%)]"
        onClick={onClose}
      />
      <div
        ref={dialogTrapRef}
        role="dialog"
        aria-modal="true"
        // Wave 54: prefer aria-labelledby when title exists (FIX-54-04)
        aria-labelledby={viewerStory.title?.trim() ? dialogTitleId : undefined}
        aria-label={viewerStory.title?.trim() ? undefined : storyDialogLabel}
        aria-describedby={dialogInstructionsId}
        className="relative z-base flex w-full justify-center"
      >
        {nextStoryImage && <link rel="preload" as="image" href={nextStoryImage} />}
        {/* Wave 54: Tailwind-only sizing, no conflicting inline styles (FIX-54-05) */}
        <div
          className={cn(
            "relative z-decor flex aspect-9/16 max-h-[92vh] w-[min(96%,960px)] flex-col items-stretch justify-center overflow-hidden text-white landscape:aspect-video landscape:max-h-[94vh] sm:aspect-video sm:w-[min(96%,60rem)]",
            viewerStory.cover_url ? "bg-black" : "bg-cover-scrim",
            viewerStory.cover_url ? "rounded-none" : "rounded-md sm:rounded-lg"
          )}
          // pan-y pinch-zoom from useSwipe: horizontal drags reach the swipe
          // handlers, vertical scroll and pinch zoom stay native.
          style={swipeHandlers.style}
          onPointerDown={handlePointerDown}
          onPointerUp={handlePointerUp}
          onPointerCancel={handlePointerCancel}
          onPointerLeave={handlePointerLeave}
        >
          {viewerStory.cover_url ? (
            <SmartImage
              releaseOnDetach
              srcRaw={viewerStory.cover_url}
              alt={viewerStory.title}
              // SmartImage defaults to an inline `object-fit: cover`, which
              // cropped and upscaled portrait covers on the wide desktop stage.
              // Contain keeps the cover's aspect ratio inside the stage, and
              // `sizes` names the stage width so the proxy candidate is large
              // enough not to be stretched.
              style={{ objectFit: "contain" }}
              sizes="(min-width: 62.5rem) 60rem, 96vw"
              className="h-full w-full bg-black object-center"
            />
          ) : (
            <div
              // Centred, so the previous/next arrows at the stage edges do not
              // cover the monogram.
              className="flex w-full items-center justify-center px-fluid-x"
            >
              <span className="text-(length:--fs-fluid-display) font-semibold">
                {viewerStory.title.slice(0, 2).toUpperCase()}
              </span>
            </div>
          )}

          <p id={dialogInstructionsId} className="sr-only">
            {t("stories.viewer.aria.instructions")}
          </p>
          <p className="sr-only">{t("stories.viewer.hints.auto")}</p>
          <p role="status" className="sr-only">
            {pausedByUser ? t("stories.viewer.status.paused") : ""}
          </p>

          {(viewerStory.title || viewerStory.short_text || viewerStory.cta_url) && (
            <div
              // A solid dark scrim keeps the white copy legible over any image.
              className={cn(
                "absolute bottom-0 left-0 right-0 flex flex-col bg-cover-scrim",
                viewerStory.cta_url ? "gap-5" : "gap-4",
                "p-(--fluid-card-p)"
              )}
            >
              {viewerStory.title && (
                <h2
                  id={dialogTitleId}
                  // The approved caption reads at the body size, like the text
                  // under it. Base styles give headings the page text colour,
                  // so the white on the dark scrim is set here.
                  className="text-base font-semibold leading-snug text-white"
                >
                  {viewerStory.title}
                </h2>
              )}
              {viewerStory.short_text && (
                <p className="text-base opacity-heavy">{viewerStory.short_text}</p>
              )}
              {viewerStoryLink &&
                ("to" in viewerStoryLink ? (
                  <Button
                    as={Link}
                    to={viewerStoryLink.to}
                    variant="solid"
                    className="self-start rounded-full px-(--space-5)"
                  >
                    {t("stories.viewer.openLink")}
                  </Button>
                ) : (
                  <Button
                    as="a"
                    href={viewerStoryLink.href}
                    target={viewerStoryLink.target}
                    rel={viewerStoryLink.rel}
                    variant="solid"
                    className="self-start rounded-full px-(--space-5)"
                  >
                    {t("stories.viewer.openLink")}
                  </Button>
                ))}
            </div>
          )}

          <StoryProgressSegments
            stories={stories}
            activeIndex={activeStoryIndex}
            progress={progress}
            run={run}
            // Reduced motion keeps playback and shows its progress in steps.
            reducedMotion={prefersReducedMotion}
          />

          <div className="absolute right-(--space-4) top-(--space-9) flex gap-(--space-2) sm:right-(--space-6)">
            <button
              type="button"
              onClick={onTogglePause}
              // The label names the action and changes with it, so the state
              // is announced without a separate pressed state.
              aria-label={
                pausedByUser ? t("stories.viewer.aria.play") : t("stories.viewer.aria.pause")
              }
              className={STORY_HEADER_BUTTON_CLASS}
            >
              {pausedByUser ? (
                <Play size={20} aria-hidden="true" />
              ) : (
                <Pause size={20} aria-hidden="true" />
              )}
            </button>
            <button
              ref={closeButtonRef}
              type="button"
              onClick={onClose}
              aria-label={t("stories.viewer.aria.close")}
              className={STORY_HEADER_BUTTON_CLASS}
            >
              <X size={20} aria-hidden="true" />
            </button>
          </div>

          <div className="pointer-events-none absolute inset-0">
            <div className="pointer-events-auto absolute inset-y-0 left-(--space-2) my-auto h-12 sm:left-(--space-6)">
              <button
                type="button"
                onClick={onPrev}
                aria-label={t("stories.viewer.aria.prev")}
                className="inline-flex h-12 w-12 items-center justify-center rounded-full bg-cover-scrim text-white transition-colors duration-fast ease-out hover:bg-black focus-visible:outline focus-visible:ring-2 focus-visible:ring-white"
              >
                <ChevronLeft size={20} aria-hidden="true" />
              </button>
            </div>
            <div className="pointer-events-auto absolute inset-y-0 right-2 my-auto h-12 sm:right-6">
              <button
                type="button"
                onClick={onNext}
                aria-label={t("stories.viewer.aria.next")}
                className="inline-flex h-12 w-12 items-center justify-center rounded-full bg-cover-scrim text-white transition-colors duration-fast ease-out hover:bg-black focus-visible:outline focus-visible:ring-2 focus-visible:ring-white"
              >
                <ChevronRight size={20} aria-hidden="true" />
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>,
    document.body
  )
}
