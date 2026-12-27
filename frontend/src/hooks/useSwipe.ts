import { useRef, useCallback, type PointerEvent } from "react"

interface UseSwipeOptions {
  onSwipeLeft?: () => void
  onSwipeRight?: () => void
  /** Minimum distance (px) for swipe detection */
  threshold?: number
  /** Maximum time (ms) for swipe gesture */
  timeout?: number
  /** Minimum velocity (px/ms) — catches fast short swipes below threshold */
  minVelocity?: number
  /** Keep two-finger pinch zoom on the swipe surface (a story's media). */
  pinchZoom?: boolean
}

export type SwipeTouchAction = "pan-y" | "pan-y pinch-zoom"

export interface SwipeHandlers {
  onPointerDown: (e: PointerEvent) => void
  onPointerUp: (e: PointerEvent) => void
  onPointerCancel: (e: PointerEvent) => void
  onPointerLeave: (e: PointerEvent) => void
  /**
   * The swipe surface's touch-action. Without pan-y the browser claims a
   * horizontal touch drag for panning and cancels the pointer stream, so the
   * swipe never ends; vertical scrolling stays native. Spreading the handlers
   * applies it, and a caller that wires the handlers one by one passes it as
   * the element's style.
   */
  style: { touchAction: SwipeTouchAction }
}

const PAN_Y = Object.freeze({ touchAction: "pan-y" } as const)
const PAN_Y_PINCH_ZOOM = Object.freeze({ touchAction: "pan-y pinch-zoom" } as const)

const TEXT_FIELDS = 'input, textarea, select, [contenteditable]:not([contenteditable="false" i])'

// A drag that starts in a text field selects its text, so it is not a swipe: a
// page that moved on would discard what was typed. The event path also names the
// elements inside an open shadow root, which `target` hides.
const startsInTextField = (e: PointerEvent): boolean =>
  e.nativeEvent.composedPath().some((node) => node instanceof Element && node.matches(TEXT_FIELDS))

export function useSwipe({
  onSwipeLeft,
  onSwipeRight,
  threshold = 50,
  timeout = 500,
  minVelocity = 0.3,
  pinchZoom = false,
}: UseSwipeOptions): SwipeHandlers {
  const touchStart = useRef<{ x: number; y: number; time: number; pointerId: number } | null>(null)

  const onPointerDown = useCallback((e: PointerEvent) => {
    if (touchStart.current || startsInTextField(e)) return
    touchStart.current = {
      x: e.clientX,
      y: e.clientY,
      time: Date.now(),
      pointerId: e.pointerId,
    }
  }, [])

  const onPointerUp = useCallback(
    (e: PointerEvent) => {
      if (!touchStart.current || touchStart.current.pointerId !== e.pointerId) return

      const dx = e.clientX - touchStart.current.x
      const dy = e.clientY - touchStart.current.y
      const dt = Date.now() - touchStart.current.time

      touchStart.current = null

      // Must be primarily horizontal movement
      if (Math.abs(dx) <= Math.abs(dy)) return
      // Must be within time window
      if (dt >= timeout) return

      const velocity = dt > 0 ? Math.abs(dx) / dt : 0
      // Trigger if distance exceeds threshold OR velocity is high enough (fast short swipe)
      if (Math.abs(dx) >= threshold || velocity >= minVelocity) {
        if (dx > 0) {
          onSwipeRight?.()
        } else {
          onSwipeLeft?.()
        }
      }
    },
    [onSwipeLeft, onSwipeRight, threshold, timeout, minVelocity]
  )

  const onPointerCancel = useCallback((e: PointerEvent) => {
    if (touchStart.current?.pointerId !== e.pointerId) return
    touchStart.current = null
  }, [])

  const onPointerLeave = useCallback((e: PointerEvent) => {
    if (touchStart.current?.pointerId !== e.pointerId) return
    touchStart.current = null
  }, [])

  return {
    onPointerDown,
    onPointerUp,
    onPointerCancel,
    onPointerLeave,
    style: pinchZoom ? PAN_Y_PINCH_ZOOM : PAN_Y,
  }
}
