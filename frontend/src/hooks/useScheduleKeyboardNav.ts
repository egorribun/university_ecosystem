import { useEffect, useCallback, useState } from "react"
import useMediaQuery from "@/hooks/useMediaQuery"

interface UseScheduleKeyboardNavOptions {
  /** Number of visible columns (days) */
  colCount: number
  /** Number of visible rows (time slots) */
  rowCount: number
  /** Index of today's column (-1 if no today) */
  todayColIdx: number
  /** Callback when a cell is selected */
  onSelect?: (row: number, col: number) => void
  /** Callback to open the lesson at the active grid position */
  onOpen?: (row: number, col: number) => void
  /** Callback to edit lesson */
  onEdit?: () => void
  /** Callback to delete lesson */
  onDelete?: () => void
  /** Callback when selection is cleared via Escape */
  onClear?: () => void
  /** Callback to toggle shortcuts overlay */
  onToggleShortcuts?: () => void
  /** Resets active cell selection when the surrounding grid context changes */
  resetKey?: string | number
  /** Whether keyboard nav is enabled */
  enabled?: boolean
}

interface CellPosition {
  row: number
  col: number
}

export function useScheduleKeyboardNav({
  colCount,
  rowCount,
  todayColIdx,
  onSelect,
  onOpen,
  onEdit,
  onDelete,
  onClear,
  onToggleShortcuts,
  resetKey,
  enabled = true,
}: UseScheduleKeyboardNavOptions) {
  const [activeCell, setActiveCell] = useState<CellPosition | null>(null)
  const [prevResetKey, setPrevResetKey] = useState(resetKey)
  if (resetKey !== prevResetKey) {
    setPrevResetKey(resetKey)
    setActiveCell(null)
  }
  const prefersReducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)")

  const moveTo = useCallback(
    (row: number, col: number) => {
      const clamped = {
        row: Math.max(0, Math.min(row, rowCount - 1)),
        col: Math.max(0, Math.min(col, colCount - 1)),
      }
      setActiveCell(clamped)
      onSelect?.(clamped.row, clamped.col)

      // Focus the cell element
      const cellId = `sched-cell-${clamped.row}-${clamped.col}`
      const el = document.getElementById(cellId)
      if (el) {
        el.focus({ preventScroll: false })
        el.scrollIntoView({
          behavior: prefersReducedMotion ? "instant" : "smooth",
          block: "nearest",
          inline: "nearest",
        })
      }
    },
    [colCount, rowCount, onSelect, prefersReducedMotion]
  )

  const handleKeyDown = useCallback(
    (e: KeyboardEvent) => {
      if (!enabled || rowCount === 0 || colCount === 0) return
      if (e.defaultPrevented || e.isComposing || e.ctrlKey || e.metaKey || e.altKey) return

      // Other dialogs (including the notification center) own their keystrokes.
      const target = e.target as HTMLElement
      if (
        target instanceof Element &&
        target.closest("dialog, [role='dialog'], [role='alertdialog']")
      ) {
        return
      }
      // Do not consume keys from form controls, contentEditable regions, or ARIA widgets.
      if (
        target.tagName === "INPUT" ||
        target.tagName === "TEXTAREA" ||
        target.tagName === "SELECT" ||
        (target instanceof Element &&
          target.closest(
            "[contenteditable=''], [contenteditable='true'], [role='combobox'], [role='listbox'], [role='menu'], [role='menubar'], [role='tablist'], [role='radiogroup']"
          ))
      ) {
        return
      }

      const pos = activeCell ?? { row: 0, col: 0 }

      switch (e.key) {
        case "ArrowRight":
          e.preventDefault()
          moveTo(pos.row, pos.col + 1)
          break
        case "ArrowLeft":
          e.preventDefault()
          moveTo(pos.row, pos.col - 1)
          break
        case "ArrowDown":
          e.preventDefault()
          moveTo(pos.row + 1, pos.col)
          break
        case "ArrowUp":
          e.preventDefault()
          moveTo(pos.row - 1, pos.col)
          break
        case "Enter": {
          // Native controls own Enter activation, including events from their children.
          if (target instanceof Element && target.closest("button, a[href]")) return
          e.preventDefault()
          const row = Math.max(0, Math.min(pos.row, rowCount - 1))
          const col = Math.max(0, Math.min(pos.col, colCount - 1))
          if (row !== pos.row || col !== pos.col) moveTo(row, col)
          onOpen?.(row, col)
          break
        }
        case "e":
        case "E":
          e.preventDefault()
          onEdit?.()
          break
        case "Delete":
        case "Backspace":
          e.preventDefault()
          onDelete?.()
          break
        case "t":
        case "T":
          if (todayColIdx >= 0) {
            e.preventDefault()
            moveTo(pos.row, todayColIdx)
          }
          break
        case "?":
          e.preventDefault()
          onToggleShortcuts?.()
          break
        case "Escape":
          e.preventDefault()
          setActiveCell(null)
          onClear?.()
          break
      }
    },
    [
      enabled,
      activeCell,
      rowCount,
      colCount,
      moveTo,
      todayColIdx,
      onOpen,
      onEdit,
      onDelete,
      onClear,
      onToggleShortcuts,
    ]
  )

  useEffect(() => {
    document.addEventListener("keydown", handleKeyDown)
    return () => document.removeEventListener("keydown", handleKeyDown)
  }, [handleKeyDown])
}
