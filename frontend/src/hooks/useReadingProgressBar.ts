import { type RefObject, useEffect, useRef } from "react"

export interface UseReadingProgressBarOptions {
  skipWhenCssSupported?: boolean
}

/** Drives a `scaleX(...)` reading progress bar element on scroll via rAF coalescing. */
export function useReadingProgressBar(
  options?: UseReadingProgressBarOptions
): RefObject<HTMLDivElement | null> {
  const progressRef = useRef<HTMLDivElement | null>(null)
  const skipWhenCssSupported = options?.skipWhenCssSupported ?? false

  useEffect(() => {
    if (
      skipWhenCssSupported &&
      typeof CSS !== "undefined" &&
      typeof CSS.supports === "function" &&
      CSS.supports("animation-timeline", "scroll()")
    ) {
      return
    }
    let ticking = false
    let pendingFrame: number | null = null
    const onScroll = () => {
      if (ticking) return
      ticking = true
      pendingFrame = requestAnimationFrame(() => {
        pendingFrame = null
        if (progressRef.current) {
          const max = document.documentElement.scrollHeight - window.innerHeight
          const pct = max > 0 ? Math.min(window.scrollY / max, 1) : 0
          progressRef.current.style.transform = `scaleX(${pct})`
        }
        ticking = false
      })
    }
    window.addEventListener("scroll", onScroll, { passive: true })
    return () => {
      window.removeEventListener("scroll", onScroll)
      if (pendingFrame !== null) cancelAnimationFrame(pendingFrame)
    }
  }, [skipWhenCssSupported])

  return progressRef
}
