import { useEffect, useRef, useState, type ReactNode } from "react"
import { useTranslation } from "react-i18next"
import { MoveHorizontal } from "lucide-react"

interface AdminTableScrollProps {
  /** Accessible name of the scroll region; the label of the table inside. */
  label: string
  children: ReactNode
}

/**
 * Sideways-scrolling container for a wide admin table.
 *
 * Phones hide overlay scrollbars, so a clipped last column alone does not say
 * that the table scrolls. While the table is wider than the container this
 * shows a visible hint above the labelled region.
 */
export function AdminTableScroll({ label, children }: AdminTableScrollProps) {
  const { t } = useTranslation(["admin"])
  const regionRef = useRef<HTMLDivElement>(null)
  const [overflowing, setOverflowing] = useState(false)

  useEffect(() => {
    const region = regionRef.current as HTMLDivElement
    const measure = () => setOverflowing(region.scrollWidth > region.clientWidth)
    measure()
    // The container resizes with the viewport; the table with its rows.
    const observer = new ResizeObserver(measure)
    observer.observe(region)
    for (const child of Array.from(region.children)) observer.observe(child)
    return () => observer.disconnect()
  }, [])

  return (
    <>
      {overflowing && (
        <p className="flex items-center gap-2 border-b border-border-subtle px-4 py-2 text-xs text-text-secondary">
          <MoveHorizontal className="h-4 w-4 shrink-0" aria-hidden="true" />
          {t("admin:tableScrollHint")}
        </p>
      )}
      {/* Chromium 130+ and Firefox make an overflowing scroll container keyboard-focusable themselves. */}
      <div ref={regionRef} role="region" aria-label={label} className="overflow-x-auto">
        {children}
      </div>
    </>
  )
}
