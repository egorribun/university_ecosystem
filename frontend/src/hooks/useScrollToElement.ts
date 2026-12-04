/**
 * useScrollToElement — Scroll to an element once when its ID becomes available.
 * Extracted from Schedule.tsx scroll-to-current-lesson pattern (FIX-68-06).
 *
 * Fires once per mount (or when elementId changes from null → valid).
 * Uses requestAnimationFrame for layout stability, then one IntersectionObserver
 * reading: an element that is already fully visible is left where it is. The
 * free area is the viewport minus the element's own scroll margins (the sticky
 * chrome it must clear).
 */
import { useRef, useEffect } from "react"

const toPixels = (length: string) => Number.parseFloat(length) || 0

/**
 * An element inside the free area is hidden only by a clipping container, so
 * "nearest" reveals it there and leaves the page where it is. An element taller
 * than the area is aligned to its start, where its scroll margin keeps its top
 * clear of the chrome.
 */
function blockAlignment(
  { boundingClientRect: box, rootBounds: area }: IntersectionObserverEntry,
  block: ScrollLogicalPosition
): ScrollLogicalPosition {
  if (!area) return block
  if (box.top >= area.top && box.bottom <= area.bottom) return "nearest"
  return box.height > area.height ? "start" : block
}

export function useScrollToElement(
  elementId: string | null,
  { behavior = "smooth", block = "center" }: ScrollIntoViewOptions = {}
) {
  const scrolledRef = useRef(false)

  // Reset when elementId changes to a new target
  useEffect(() => {
    scrolledRef.current = false
  }, [elementId])

  useEffect(() => {
    if (!elementId || scrolledRef.current) return
    let observer: IntersectionObserver | undefined
    const frame = requestAnimationFrame(() => {
      const element = document.getElementById(elementId)
      if (!element) {
        scrolledRef.current = true
        return
      }
      const { scrollMarginTop, scrollMarginBottom } = getComputedStyle(element)
      observer = new IntersectionObserver(
        (entries, self) => {
          self.disconnect()
          scrolledRef.current = true
          const entry = entries.at(-1)
          if (!entry || entry.intersectionRatio >= 1) return
          element.scrollIntoView({ behavior, block: blockAlignment(entry, block) })
        },
        {
          rootMargin: `${-toPixels(scrollMarginTop)}px 0px ${-toPixels(scrollMarginBottom)}px 0px`,
          threshold: 1,
        }
      )
      observer.observe(element)
    })
    return () => {
      cancelAnimationFrame(frame)
      observer?.disconnect()
    }
  }, [elementId, behavior, block])
}
