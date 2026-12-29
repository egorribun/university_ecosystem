import { useState } from "react"
import { useTranslation } from "react-i18next"
import {
  useFloating,
  useClick,
  useDismiss,
  useRole,
  useInteractions,
  offset,
  flip,
  shift,
  autoUpdate,
  FloatingFocusManager,
  type Placement,
} from "@floating-ui/react"

import { Button } from "@/components/ui/Button"
import { TextField } from "@/components/ui/TextField"
import { cn } from "@/utils/cn"
import type { EventDateRange } from "@/features/events/types"

const DATE_OPTIONS: { value: EventDateRange; labelKey: string }[] = [
  { value: "", labelKey: "events:filters.allDates" },
  { value: "today", labelKey: "events:filters.today" },
  { value: "week", labelKey: "events:filters.thisWeek" },
  { value: "month", labelKey: "events:filters.thisMonth" },
]

export const DEFAULT_EVENT_FILTER_PLACEMENT: Placement = "bottom-end"

/** Positioning and accessibility contracts for the shared filter popover. */
export const EVENT_FILTER_MIDDLEWARE = [offset(8), flip(), shift({ padding: 8 })]
export const EVENT_FILTER_ROLE = { role: "dialog" } as const
export const EVENT_FILTER_FOCUS_MODAL = false

type EventFilterPopoverProps = {
  dateRange: EventDateRange
  onDateRangeChange: (value: EventDateRange) => void
  location: string
  onLocationChange: (value: string) => void
  showLocation?: boolean
}

/**
 * Headless hook that manages filter popover state, positioning, and accessibility.
 * Returns `referenceProps` (spread onto the trigger button) and `popoverNode` (render in tree).
 */
export function useEventFilterPopover({
  dateRange,
  onDateRangeChange,
  location,
  onLocationChange,
  showLocation = true,
}: EventFilterPopoverProps) {
  const { t } = useTranslation(["events", "common"])
  const [isOpen, setIsOpen] = useState(false)

  const normalizedLocation = typeof location === "string" ? location.trim() : ""
  const filtersActive = Boolean(dateRange || (showLocation && normalizedLocation))

  const {
    refs: { setReference, setFloating },
    floatingStyles,
    context,
  } = useFloating({
    open: isOpen,
    onOpenChange: setIsOpen,
    placement: DEFAULT_EVENT_FILTER_PLACEMENT,
    middleware: EVENT_FILTER_MIDDLEWARE,
    whileElementsMounted: autoUpdate,
  })

  const click = useClick(context)
  const dismiss = useDismiss(context, { outsidePressEvent: "mousedown" })
  const role = useRole(context, EVENT_FILTER_ROLE)

  const { getReferenceProps, getFloatingProps } = useInteractions([click, dismiss, role])

  const handleReset = () => {
    onDateRangeChange("")
    if (showLocation) {
      onLocationChange("")
    }
  }

  return {
    filtersActive,
    referenceProps: { ref: setReference, ...getReferenceProps() },
    popoverNode: isOpen ? (
      <FloatingFocusManager context={context} modal={EVENT_FILTER_FOCUS_MODAL}>
        <div
          ref={setFloating}
          style={floatingStyles}
          {...getFloatingProps()}
          aria-label={t("events:filters.title")}
          className="z-modal min-w-64 rounded-xl border border-border-subtle bg-surface p-4 shadow-xs"
        >
          <div className="space-y-4">
            {/* Date range quick buttons */}
            <fieldset>
              <legend className="text-xs font-medium text-(--text-secondary) mb-2">
                {t("events:filters.dateRange")}
              </legend>
              <div className="flex flex-wrap gap-1.5">
                {DATE_OPTIONS.map((opt) => (
                  <button
                    key={opt.value}
                    type="button"
                    aria-pressed={dateRange === opt.value}
                    onClick={() => onDateRangeChange(opt.value)}
                    className={cn(
                      "inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-full px-3 py-1.5 text-xs font-medium transition-colors duration-fast focus-visible:ring-2 focus-visible:ring-brand",
                      dateRange === opt.value
                        ? "bg-brand-solid text-on-brand"
                        : "matte-chip text-(--text-secondary) hover:text-text-primary"
                    )}
                  >
                    {t(opt.labelKey)}
                  </button>
                ))}
              </div>
            </fieldset>

            {/* Location filter */}
            {showLocation && (
              <TextField
                id="events-filter-location"
                label={t("events:filters.location")}
                value={location}
                onChange={(event) => onLocationChange(event.target.value)}
                fullWidth
              />
            )}

            <div className="flex justify-end gap-2">
              <Button variant="ghost" size="sm" onClick={handleReset}>
                {t("common:buttons.reset")}
              </Button>
              <Button variant="solid" size="sm" onClick={() => setIsOpen(false)}>
                {t("common:buttons.done")}
              </Button>
            </div>
          </div>
        </div>
      </FloatingFocusManager>
    ) : null,
  }
}
