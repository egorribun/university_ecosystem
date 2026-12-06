import { useEffect, useRef, type KeyboardEvent, type MouseEvent, type ReactNode } from "react"
import { cn } from "@/utils/cn"

interface FilterChipBarProps {
  /** Accessible name of the chip toolbar. */
  label: string
  /** Key of the selected chip; a change scrolls that chip into the row's centre. */
  activeKey: string
  /** Control kept visible after the chips, such as the sort toggle. */
  trailing?: ReactNode
  /** The row's `FilterChip` buttons. */
  children: ReactNode
  className?: string
}

/** Pointer focus without the browser's scroll-into-view of the page. */
const focusChipWithoutScrolling = (event: MouseEvent<HTMLDivElement>) => {
  if (event.button !== 0) return
  const chip = (event.target as HTMLElement).closest("button")
  if (!chip) return
  event.preventDefault()
  chip.focus({ preventScroll: true })
}

/** Arrow keys move focus between the chips and wrap at both ends. */
const moveChipFocus = (event: KeyboardEvent<HTMLDivElement>) => {
  if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return
  const chips = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>("button"))
  // A non-negative index already proves that the row has at least one chip.
  const focusedIndex = chips.indexOf(document.activeElement as HTMLButtonElement)
  if (focusedIndex < 0) return
  event.preventDefault()
  const nextIndex =
    event.key === "ArrowRight"
      ? (focusedIndex + 1) % chips.length
      : (focusedIndex - 1 + chips.length) % chips.length
  chips[nextIndex]!.focus()
}

/**
 * Canonical category row (ADR-057 "Filter chips"). The row scrolls with the
 * page; it is never sticky. From `sm` the chips wrap; on phones they scroll
 * sideways inside the page gutter while the trailing control stays visible
 * at the row's end. The 4px inner padding keeps focus rings unclipped by the
 * horizontal scroller.
 */
export function FilterChipBar({
  label,
  activeKey,
  trailing,
  children,
  className,
}: FilterChipBarProps) {
  const toolbarRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const toolbar = toolbarRef.current!
    const activeChip = toolbar.querySelector<HTMLElement>("[data-active]")
    if (!activeChip || toolbar.scrollWidth <= toolbar.clientWidth) return

    const toolbarRect = toolbar.getBoundingClientRect()
    const chipRect = activeChip.getBoundingClientRect()
    const centerOffset =
      chipRect.left + chipRect.width / 2 - (toolbarRect.left + toolbar.clientWidth / 2)
    const maxScrollLeft = toolbar.scrollWidth - toolbar.clientWidth
    const nextScrollLeft = Math.min(maxScrollLeft, Math.max(0, toolbar.scrollLeft + centerOffset))

    if (Math.abs(nextScrollLeft - toolbar.scrollLeft) < 1) return
    toolbar.scrollTo({ left: nextScrollLeft, top: toolbar.scrollTop, behavior: "instant" })
  }, [activeKey])

  return (
    <div className={cn("flex items-start gap-2", className)}>
      <div
        ref={toolbarRef}
        role="toolbar"
        aria-label={label}
        onMouseDown={focusChipWithoutScrolling}
        onKeyDown={moveChipFocus}
        className="-m-1 flex min-w-0 flex-1 gap-2 p-1 max-sm:flex-nowrap max-sm:overflow-x-auto max-sm:scrollbar-none sm:flex-wrap"
      >
        {children}
      </div>
      {trailing}
    </div>
  )
}
