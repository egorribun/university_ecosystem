/**
 * ExportDropdown — Multi-format export menu for schedule.
 * (Idea #9). Supports PDF, PNG, Google Calendar.
 */
import { useState, useCallback, useRef, useEffect, useId } from "react"
import { useTranslation } from "react-i18next"
import { AnimatePresence, m } from "framer-motion"
import {
  useFloating,
  offset,
  flip,
  shift,
  size,
  autoUpdate,
  FloatingPortal,
  FloatingFocusManager,
} from "@floating-ui/react"
import { Download, ChevronDown, FileText, Image, FileDown } from "lucide-react"
import { logError } from "@/app/logger"
import { Alert } from "@/components/settings"
import { useCampusTimezone } from "@/contexts/CampusTimezoneContext"
import { cn } from "@/utils/cn"
import useMediaQuery from "@/hooks/useMediaQuery"

const ENABLED_MENU_ITEM = '[role="menuitem"]:not([disabled])'

interface ExportDropdownProps {
  /** Ref to the grid element for canvas-based export */
  gridRef?: React.RefObject<HTMLElement | null>
  className?: string
  googleCalendarUrl?: string | null
  googleCalendarDisabledReason?: string
  portalRoot?: HTMLElement | null
}

export function getExportMenuNextIndex(
  index: number,
  direction: "next" | "previous",
  itemCount: number
): number {
  if (itemCount <= 0) return -1
  return direction === "next" ? (index + 1) % itemCount : (index - 1 + itemCount) % itemCount
}

export function isExportItemDisabled(
  hasGrid: boolean,
  exporting: string | null,
  itemId: string
): boolean {
  return !hasGrid || exporting === itemId
}

export function shouldHandleExportMenuKey(key: string): boolean {
  return key === "ArrowDown" || key === "ArrowUp"
}

export function shouldListenForExportMenu(open: boolean): boolean {
  return open
}

export function shouldShowExportSpinner(exporting: string | null) {
  return Boolean(exporting)
}

export function getExportChevronClass(open: boolean): string {
  return `shrink-0 opacity-50 transition-transform duration-200 motion-reduce:transition-none ${open ? "rotate-180" : ""}`
}

export function getExportMenuMotion(prefersReducedMotion = false) {
  return {
    initial: prefersReducedMotion
      ? { opacity: 1, y: 0, scale: 1 }
      : { opacity: 0, y: -4, scale: 0.95 },
    animate: { opacity: 1, y: 0, scale: 1 },
    exit: prefersReducedMotion
      ? { opacity: 0, y: 0, scale: 1 }
      : { opacity: 0, y: -4, scale: 0.95 },
    transition: { duration: prefersReducedMotion ? 0 : 0.15 },
  }
}

export function ExportDropdown({
  gridRef,
  className,
  googleCalendarUrl,
  googleCalendarDisabledReason,
  portalRoot,
}: ExportDropdownProps) {
  const { t } = useTranslation(["schedule"])
  const timeZone = useCampusTimezone()
  const [open, setOpen] = useState(false)
  const [hasGrid, setHasGrid] = useState(false)
  const [exporting, setExporting] = useState<string | null>(null)
  // Said here, not in the page's toast: the toast would paint under the settings panel.
  const [failed, setFailed] = useState(false)
  const prefersReducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)")
  const dropdownRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const [menuElement, setMenuElement] = useState<HTMLDivElement | null>(null)
  const {
    refs: { setReference, setFloating },
    floatingStyles,
    context,
  } = useFloating({
    open,
    onOpenChange: setOpen,
    placement: "bottom-end",
    strategy: "fixed",
    transform: false,
    middleware: [
      offset(8),
      flip({ padding: 8 }),
      shift({ padding: 8 }),
      size({
        padding: 8,
        apply({ availableHeight, elements }) {
          Object.assign(elements.floating.style, {
            maxHeight: `${Math.max(0, Math.floor(availableHeight))}px`,
            overflowY: "auto",
          })
        },
      }),
    ],
    whileElementsMounted: autoUpdate,
  })
  const setTriggerElement = useCallback(
    (node: HTMLButtonElement | null) => {
      triggerRef.current = node
      setReference(node)
    },
    [setReference]
  )
  const setMenuNode = useCallback(
    (node: HTMLDivElement | null) => {
      menuRef.current = node
      setMenuElement(node)
      setFloating(node)
    },
    [setFloating]
  )
  const googleCalendarReasonId = useId()
  const googleCalendarReason =
    googleCalendarDisabledReason ?? t("schedule:export.googleCalendarUnavailable")

  // Close on outside click
  useEffect(() => {
    if (!shouldListenForExportMenu(open)) return
    const handleClick = (e: MouseEvent) => {
      const target = e.target as Node
      if (!dropdownRef.current?.contains(target) && !menuRef.current?.contains(target)) {
        setOpen(false)
      }
    }
    document.addEventListener("mousedown", handleClick)
    return () => document.removeEventListener("mousedown", handleClick)
  }, [open])

  // Focus the menu on open and keep its keyboard navigation local.
  useEffect(() => {
    if (!shouldListenForExportMenu(open)) return
    const dropdown = dropdownRef.current
    if (menuElement) {
      menuElement.querySelector<HTMLElement>(ENABLED_MENU_ITEM)?.focus()
    }
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation()
        e.preventDefault()
        setOpen(false)
        triggerRef.current?.focus()
        return
      }
      if (shouldHandleExportMenuKey(e.key)) {
        if (!menuElement) return
        e.preventDefault()
        const focused = document.activeElement as HTMLElement
        const items = Array.from(menuElement.querySelectorAll<HTMLElement>(ENABLED_MENU_ITEM))
        const idx = items.indexOf(focused)
        const nextIndex = getExportMenuNextIndex(
          idx,
          e.key === "ArrowDown" ? "next" : "previous",
          items.length
        )
        const next = items[nextIndex]
        next?.focus()
      }
    }
    const targets = (
      menuElement && menuElement !== dropdown && !dropdown?.contains(menuElement)
        ? [dropdown, menuElement]
        : [dropdown ?? menuElement]
    ).filter((target): target is HTMLDivElement => target !== null)
    for (const target of targets) {
      target.addEventListener("keydown", handleKey)
    }
    return () => {
      for (const target of targets) {
        target.removeEventListener("keydown", handleKey)
      }
    }
  }, [open, menuElement])

  const finishExport = useCallback(() => {
    const menu = menuRef.current
    const dropdown = dropdownRef.current
    const focused = document.activeElement
    if (
      menu &&
      (focused === document.body || menu.contains(focused) || dropdown?.contains(focused))
    ) {
      triggerRef.current?.focus()
    }
    setExporting(null)
    setOpen(false)
  }, [])

  const handleExportPng = useCallback(async () => {
    const grid = gridRef!.current!
    setExporting("png")
    setFailed(false)
    try {
      const { exportScheduleAsPng } = await import("@/utils/scheduleExport")
      const result = await exportScheduleAsPng(grid)
      if (!result.success) {
        logError("[schedule:export:png]", result.error)
        setFailed(true)
      }
    } catch (err) {
      logError("[schedule:export:png]", err)
      setFailed(true)
    } finally {
      finishExport()
    }
  }, [finishExport, gridRef])

  const handleExportPdf = useCallback(async () => {
    const grid = gridRef!.current!
    setExporting("pdf")
    setFailed(false)
    try {
      const { exportScheduleAsPdf } = await import("@/utils/scheduleExport")
      const result = await exportScheduleAsPdf(grid, t("schedule:title.default"), undefined, {
        timeZone,
      })
      if (!result.success) {
        logError("[schedule:export:pdf]", result.error)
        setFailed(true)
      }
    } catch (err) {
      logError("[schedule:export:pdf]", err)
      setFailed(true)
    } finally {
      finishExport()
    }
  }, [finishExport, gridRef, t, timeZone])

  const menuMotion = getExportMenuMotion(prefersReducedMotion)
  const items = [
    {
      id: "pdf",
      icon: FileText,
      label: t("schedule:export.pdf"),
      onClick: handleExportPdf,
      disabled: isExportItemDisabled(hasGrid, exporting, "pdf"),
    },
    {
      id: "png",
      icon: Image,
      label: t("schedule:export.png"),
      onClick: handleExportPng,
      disabled: isExportItemDisabled(hasGrid, exporting, "png"),
    },
    {
      id: "gcal",
      icon: FileDown,
      label: t("schedule:export.googleCalendar"),
      onClick: googleCalendarUrl
        ? () => {
            // Prepare a draft for the first eligible lesson of the filtered selected week.
            window.open(googleCalendarUrl, "_blank", "noopener,noreferrer")
            triggerRef.current?.focus()
            setOpen(false)
          }
        : undefined,
      disabled: !googleCalendarUrl,
    },
  ]

  return (
    <div ref={dropdownRef} className={cn("relative z-30", className)}>
      {/* Plain button — no Button wrapper to avoid gap/wrap issues */}
      <button
        ref={setTriggerElement}
        type="button"
        onPointerDown={(event) => {
          if (open) event.preventDefault()
        }}
        onClick={() => {
          if (open) {
            triggerRef.current?.focus()
            setOpen(false)
            return
          }
          setHasGrid(Boolean(gridRef?.current))
          setOpen(true)
        }}
        aria-expanded={open}
        aria-haspopup="menu"
        className="inline-flex min-h-11 items-center gap-1.5 whitespace-nowrap rounded-lg px-2.5 py-1.5 text-sm font-medium text-text-secondary transition-colors hover:bg-surface-hover hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand"
      >
        {shouldShowExportSpinner(exporting) ? (
          <div
            className="h-3.5 w-3.5 animate-spin motion-reduce:animate-none rounded-full border-2 border-current/30 border-t-current"
            aria-hidden="true"
          />
        ) : (
          <Download size={14} aria-hidden="true" className="shrink-0" />
        )}
        {t("schedule:toolbar.export")}
        <ChevronDown size={11} aria-hidden="true" className={getExportChevronClass(open)} />
      </button>

      <FloatingPortal root={portalRoot}>
        <AnimatePresence>
          {open && (
            <FloatingFocusManager
              context={context}
              modal={false}
              initialFocus={-1}
              returnFocus={false}
            >
              <m.div
                ref={setMenuNode}
                role="menu"
                style={floatingStyles}
                {...menuMotion}
                className="sched-export-dropdown border border-border-subtle bg-surface shadow-xs"
                onBlur={(event) => {
                  if (event.relatedTarget === null && exporting !== null) return
                  if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false)
                }}
              >
                {items.map(({ id, icon: Icon, label, onClick, disabled }) => (
                  <button
                    key={id}
                    type="button"
                    role="menuitem"
                    data-export-format={id}
                    aria-describedby={
                      id === "gcal" && !googleCalendarUrl ? googleCalendarReasonId : undefined
                    }
                    title={id === "gcal" && !googleCalendarUrl ? googleCalendarReason : undefined}
                    disabled={disabled}
                    onClick={onClick}
                    className="flex min-h-11 w-full items-center gap-2.5 rounded-lg px-3 py-2 text-left text-sm font-medium text-text-primary transition-colors hover:bg-surface-hover disabled:opacity-40 disabled:cursor-not-allowed focus-visible:ring-2 focus-visible:ring-brand"
                  >
                    {exporting === id ? (
                      <div
                        className="h-4 w-4 animate-spin motion-reduce:animate-none rounded-full border-2 border-current/30 border-t-current"
                        aria-hidden="true"
                      />
                    ) : (
                      <Icon size={15} className="text-text-secondary" aria-hidden="true" />
                    )}
                    {label}
                  </button>
                ))}
              </m.div>
            </FloatingFocusManager>
          )}
        </AnimatePresence>
      </FloatingPortal>
      {open && !googleCalendarUrl && (
        <p id={googleCalendarReasonId} className="sr-only">
          {googleCalendarReason}
        </p>
      )}
      {failed && (
        <Alert severity="error" onClose={() => setFailed(false)} className="mt-2">
          {t("schedule:snackbar.exportError")}
        </Alert>
      )}
    </div>
  )
}
