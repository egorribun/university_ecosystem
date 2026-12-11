import { useEffect, useState, type RefObject } from "react"

export interface IndicatorRect {
  left: number
  top: number
  width: number
  height: number
}

// Wave 124 SW1 — domAnimation-compatible replacement for framer-motion
// `layoutId` shared-element transitions. Computes the bounding rect of the
// active item (relative to its container) so an absolutely-positioned
// indicator can slide between items via CSS `transition: transform`.
//
// Usage: place an indicator div with `position: absolute; left: 0; top: 0`
// inside the container. Apply `transform: translate(left, top) + width/height` from
// the rect, plus a CSS transition. Mark each tab/item with `data-tab-key={key}`.
//
// Re-measures on:
//   - activeKey change
//   - window resize
//   - any item resizing (ResizeObserver per-item)
const escapeSelectorIdent = (value: string): string =>
  typeof CSS !== "undefined" && typeof CSS.escape === "function"
    ? CSS.escape(value)
    : value.replace(/([^\w-])/g, "\\$1")

export function useSlidingIndicator(
  containerRef: RefObject<HTMLElement | null>,
  activeKey: string | null,
  attributeName = "data-tab-key"
): IndicatorRect | null {
  const [rect, setRect] = useState<IndicatorRect | null>(null)

  useEffect(() => {
    const container = containerRef.current
    if (!container || !activeKey) {
      setRect(null)
      return
    }

    const attrSelector = `[${escapeSelectorIdent(attributeName)}]`

    const update = () => {
      const target = Array.from(container.querySelectorAll<HTMLElement>(attrSelector)).find(
        (el) => el.getAttribute(attributeName) === activeKey
      )
      if (!target) {
        setRect(null)
        return
      }
      const containerBox = container.getBoundingClientRect()
      const targetBox = target.getBoundingClientRect()
      // An absolute indicator with `left-0 top-0` starts at the padding edge,
      // inside the container border, so measure from there rather than from
      // the border box.
      setRect({
        left: targetBox.left - containerBox.left - container.clientLeft,
        top: targetBox.top - containerBox.top - container.clientTop,
        width: targetBox.width,
        height: targetBox.height,
      })
    }

    update()

    // Observe each item for size changes (i18n switch, content reflow)
    const observer = new ResizeObserver(update)
    const items = container.querySelectorAll<HTMLElement>(attrSelector)
    items.forEach((item) => observer.observe(item))
    observer.observe(container)

    window.addEventListener("resize", update)
    return () => {
      observer.disconnect()
      window.removeEventListener("resize", update)
    }
  }, [containerRef, activeKey, attributeName])

  return rect
}
