import { useCallback, useState } from "react"

/**
 * The rendered width of a chart's SVG, so its viewBox can use CSS pixels:
 * axis text and strokes then keep one size on a phone and on a desktop
 * instead of scaling with the card. `initialWidth` is used for SSR and the
 * first client render, before the element is measured. The callback ref also
 * covers an SVG that mounts later, when data arrives after an empty state.
 */
export function useChartWidth(initialWidth: number) {
  const [width, setWidth] = useState(initialWidth)

  const ref = useCallback((node: Element | null) => {
    if (!node) return
    const observer = new ResizeObserver((entries) => {
      for (const { contentRect } of entries) {
        // A hidden chart measures 0 wide; it keeps its last width meanwhile.
        const measured = Math.round(contentRect.width)
        if (measured > 0) setWidth(measured)
      }
    })
    observer.observe(node)
    return () => observer.disconnect()
  }, [])

  return [ref, width] as const
}
