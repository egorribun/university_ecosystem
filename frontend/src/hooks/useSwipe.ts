import { useRef, useCallback, type PointerEvent } from "react"

interface UseSwipeOptions {
  onSwipeLeft?: () => void
  onSwipeRight?: () => void
  /** Minimum distance (px) for swipe detection */
  threshold?: number
  /** Maximum time (ms) for swipe gesture */
  timeout?: number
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

const MIN_VELOCITY = 0.3
const PAN_Y = Object.freeze({ touchAction: "pan-y" } as const)
const PAN_Y_PINCH_ZOOM = Object.freeze({ touchAction: "pan-y pinch-zoom" } as const)

const TEXT_FIELDS = 'input, textarea, select, [contenteditable]:not([contenteditable="false" i])'

// A drag that starts in a text field selects its text, so it is not a swipe: a
// page that moved on would discard what was typed. The event path also names the
// elements inside an open shadow root, which `target` hides.
const startsInTextField = (e: PointerEvent): boolean =>
  e.nativeEvent.composedPath().some((node) => node instanceof Element && node.matches(TEXT_FIELDS))

interface SelectionSnapshot {
  anchorNode: Node | null
  anchorOffset: number
  focusNode: Node | null
  focusOffset: number
}

const readSelection = (): SelectionSnapshot | null => {
  const selection = window.getSelection()
  if (!selection) return null
  if (!selection.toString()) return null
  return {
    anchorNode: selection.anchorNode,
    anchorOffset: selection.anchorOffset,
    focusNode: selection.focusNode,
    focusOffset: selection.focusOffset,
  }
}

const sameSelection = (a: SelectionSnapshot | null, b: SelectionSnapshot): boolean =>
  a !== null &&
  a.anchorNode === b.anchorNode &&
  a.anchorOffset === b.anchorOffset &&
  a.focusNode === b.focusNode &&
  a.focusOffset === b.focusOffset

export function useSwipe({
  onSwipeLeft,
  onSwipeRight,
  threshold = 50,
  timeout = 500,
  pinchZoom = false,
}: UseSwipeOptions): SwipeHandlers {
  const touchStart = useRef<{
    x: number
    y: number
    time: number
    pointerId: number
    selection: SelectionSnapshot | null
  } | null>(null)

  const onPointerDown = useCallback((e: PointerEvent) => {
    if (touchStart.current || startsInTextField(e)) return
    touchStart.current = {
      x: e.clientX,
      y: e.clientY,
      time: Date.now(),
      pointerId: e.pointerId,
      selection: readSelection(),
    }
  }, [])

  const onPointerUp = useCallback(
    (e: PointerEvent) => {
      const start = touchStart.current
      if (!start || start.pointerId !== e.pointerId) return

      const dx = e.clientX - start.x
      const dy = e.clientY - start.y
      const dt = Date.now() - start.time

      touchStart.current = null

      // A drag that created or altered a text selection is not a swipe; a
      // selection that was already present and left alone does not block swiping.
      const selection = readSelection()
      if (selection && !sameSelection(start.selection, selection)) return

      // Must be primarily horizontal movement
      if (Math.abs(dx) <= Math.abs(dy)) return
      // Must be within time window
      if (dt >= timeout) return

      const velocity = dt > 0 ? Math.abs(dx) / dt : 0
      // Trigger if distance exceeds threshold OR velocity is high enough (fast short swipe)
      if (Math.abs(dx) >= threshold || velocity >= MIN_VELOCITY) {
        if (dx > 0) {
          onSwipeRight?.()
        } else {
          onSwipeLeft?.()
        }
      }
    },
    [onSwipeLeft, onSwipeRight, threshold, timeout]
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
