import React, { useEffect, useId, useRef, useState } from "react"
import { m } from "framer-motion"
import useMediaQuery from "@/hooks/useMediaQuery"
import { cn } from "@/utils/cn"

// Framer snapshots MotionConfig per element on mount. Key motion elements by
// the preference so they also respond when the OS setting changes later.

// Section Components
export function SectionCard({
  children,
  className = "",
  component = "div",
  ...props
}: {
  children: React.ReactNode
  className?: string
  component?: React.ElementType
} & React.HTMLAttributes<HTMLElement>) {
  const Component = component
  return (
    <Component
      className={cn(
        "relative flex flex-col gap-3 rounded-xl border border-border-subtle bg-surface px-5 py-5 text-text-primary sm:px-6",
        className
      )}
      {...props}
    >
      {children}
    </Component>
  )
}

export function SectionTitle({
  children,
  className = "",
  component = "h2",
  variant = "subtitle1",
  ...props
}: {
  children: React.ReactNode
  className?: string
  component?: React.ElementType
  variant?: string
} & React.HTMLAttributes<HTMLElement>) {
  const Component = component
  const sizeClasses =
    variant === "subtitle1"
      ? "text-base"
      : variant === "subtitle2"
        ? "text-sm"
        : variant === "h6"
          ? "text-lg"
          : "text-base"
  return (
    <Component
      className={cn("font-semibold tracking-tight text-text-primary", sizeClasses, className)}
      {...props}
    >
      {children}
    </Component>
  )
}

export function SectionSubtitle({
  children,
  className = "",
  variant = "body2",
  ...props
}: {
  children: React.ReactNode
  className?: string
  variant?: string
} & React.HTMLAttributes<HTMLParagraphElement>) {
  const sizeClasses =
    variant === "body2" ? "text-sm" : variant === "caption" ? "text-xs" : "text-sm"
  return (
    <p className={cn("text-text-secondary leading-relaxed", sizeClasses, className)} {...props}>
      {children}
    </p>
  )
}

export function SessionItem({
  children,
  className = "",
  revoked = false,
  ...props
}: {
  children: React.ReactNode
  className?: string
  revoked?: boolean
} & React.HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      className={cn(
        "group relative flex items-stretch justify-between gap-4 rounded-lg px-4 py-3",
        "border border-border-subtle bg-surface text-text-primary",
        "transition-colors duration-fast hover:bg-surface-hover",
        "max-sm:flex-col max-sm:items-start",
        className
      )}
      style={revoked ? { transform: "translateY(0)" } : undefined}
      data-revoked={revoked}
      {...props}
    >
      {children}
    </div>
  )
}

export function AccordionSection({
  title,
  subtitle,
  children,
  defaultExpanded = false,
  disableExpansion = false,
  className = "",
}: {
  title: string
  subtitle?: string
  children: React.ReactNode
  defaultExpanded?: boolean
  disableExpansion?: boolean
  className?: string
}) {
  const [expanded, setExpanded] = useState(defaultExpanded)
  const unavailable = disableExpansion && !expanded
  const contentId = useId()
  const titleId = useId()
  const subtitleId = useId()
  const prefersReducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)")

  return (
    <div
      className={cn(
        "overflow-hidden rounded-lg border border-border-subtle bg-surface transition-colors duration-fast",
        className
      )}
    >
      {/* The heading holds the button (the disclosure pattern): a heading inside
          a button is invalid and loses its role, and the button holds only
          phrasing content. */}
      <h3>
        <button
          type="button"
          onClick={() => {
            // Keep the description keyboard-accessible while blocking activation.
            if (!unavailable) setExpanded(!expanded)
          }}
          aria-expanded={expanded}
          aria-controls={contentId}
          aria-disabled={unavailable || undefined}
          // The title names the button and its heading; the subtitle describes it.
          aria-labelledby={titleId}
          aria-describedby={subtitle ? subtitleId : undefined}
          className="w-full px-4 py-3 text-left transition-colors duration-fast hover:bg-surface-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-brand aria-disabled:cursor-wait aria-disabled:hover:bg-transparent"
        >
          <span className="flex items-center justify-between gap-3">
            <span className="flex flex-col gap-1 min-w-0">
              <span id={titleId} className="text-sm font-medium text-text-primary">
                {title}
              </span>
              {/* Body weight and tracking, not the heading's. */}
              {subtitle && (
                <span
                  id={subtitleId}
                  className="text-sm font-normal tracking-normal text-text-secondary"
                >
                  {subtitle}
                </span>
              )}
            </span>
            <m.svg
              key={String(prefersReducedMotion)}
              initial={{ rotate: expanded ? 180 : 0 }}
              animate={{ rotate: expanded ? 180 : 0 }}
              transition={prefersReducedMotion ? { duration: 0 } : undefined}
              className={cn(
                "h-5 w-5 shrink-0 text-text-secondary transition-transform duration-base",
                unavailable && "opacity-50"
              )}
              fill="none"
              viewBox="0 0 24 24"
              stroke="currentColor"
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={2}
                d="M19 9l-7 7-7-7"
              />
            </m.svg>
          </span>
        </button>
      </h3>
      <div
        id={contentId}
        hidden={!expanded}
        className={cn(
          "overflow-hidden transition-all duration-slow",
          expanded ? "max-h-[125rem] opacity-100" : "max-h-0 opacity-0"
        )}
        style={{ maxHeight: expanded ? "2000px" : "0px" }}
      >
        <div className="px-4 pb-4 pt-2">{children}</div>
      </div>
    </div>
  )
}

export function Divider({
  className = "",
  flexItem,
}: {
  className?: string
  flexItem?: boolean
  component?: React.ElementType
}) {
  return (
    <hr
      className={cn(
        "h-px w-full border-0 bg-border-subtle",
        flexItem ? "self-stretch" : "",
        className
      )}
    />
  )
}

type StripMetrics = { scrollLeft: number; clientWidth: number }
type TabMetrics = { offsetLeft: number; offsetWidth: number }

/**
 * The strip scroll position that brings a partly hidden tab into view, or
 * null when it is fully visible. The tab is aligned to its own start at the
 * page gutter (`inset`, the strip's inline padding): that is its snap
 * position, so proximity snapping keeps it there, and the browser clamps the
 * last tabs to the end of the strip. Horizontal only: the page never scrolls.
 */
export function tabStripScrollLeft(
  strip: StripMetrics,
  tab: TabMetrics,
  inset: number
): number | null {
  const start = tab.offsetLeft - inset
  const end = tab.offsetLeft + tab.offsetWidth + inset - strip.clientWidth
  if (start < strip.scrollLeft || end > strip.scrollLeft) return Math.max(0, start)
  return null
}

// Navigation Components
// Wave 175 SW6 — full ARIA APG tabs pattern:
// - role="tablist" with aria-orientation="horizontal"
// - role="tab" + aria-selected + aria-controls (each tab points at the
//   panel) + roving tabindex (active=0, inactive=-1) so Tab key skips
//   inactive tabs to reach panel content (per ARIA APG guidance).
// - Arrow-key keyboard nav (Left/Right with modulo, Home, End) — caller
//   passes `panelId` so we can stable-id tabs `${panelId}-tab-${index}`
//   and the parent wraps content in <section id={panelId} role="tabpanel"
//   aria-labelledby={${panelId}-tab-${activeIndex}}>.
// - When `panelId` not supplied, fall back to a useId()-generated value
//   so the keyboard nav + roving tabindex still work for legacy callers
//   (just without aria-controls/labelledby — the dialog still has
//   role="tab" so screen readers identify tab context).
export function Tabs({
  value,
  onChange,
  children,
  className = "",
  panelId,
  ariaLabel,
}: {
  value: number
  onChange: (e: unknown, value: number) => void
  variant?: string
  scrollButtons?: string
  children: React.ReactNode
  className?: string
  panelId?: string
  ariaLabel?: string
}) {
  const generatedId = useId()
  const resolvedPanelId = panelId ?? `${generatedId}-tabpanel`
  const tabIdPrefix = `${resolvedPanelId}-tab`
  const containerRef = useRef<HTMLDivElement | null>(null)

  const tabCount = React.Children.count(children)

  // On phones only three or four of the tabs fit. Keep the selected one in
  // view on load (a `?tab=` deep link) and after every change.
  useEffect(() => {
    const strip = containerRef.current
    const tab = strip?.querySelector<HTMLElement>(`#${CSS.escape(tabIdPrefix)}-${value}`)
    if (!strip || !tab) return
    const inset = Number.parseFloat(getComputedStyle(strip).paddingInlineStart) || 0
    const next = tabStripScrollLeft(strip, tab, inset)
    if (next !== null) strip.scrollLeft = next
  }, [value, tabIdPrefix])

  const focusTab = (index: number) => {
    const container = containerRef.current
    if (!container) return
    const tabButton = container.querySelector<HTMLButtonElement>(
      `#${CSS.escape(tabIdPrefix)}-${index}`
    )
    tabButton?.focus()
  }

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (tabCount <= 1) return
    let nextIndex: number | null = null
    switch (event.key) {
      case "ArrowRight":
        nextIndex = (value + 1) % tabCount
        break
      case "ArrowLeft":
        nextIndex = (value - 1 + tabCount) % tabCount
        break
      case "Home":
        nextIndex = 0
        break
      case "End":
        nextIndex = tabCount - 1
        break
      default:
        return
    }
    event.preventDefault()
    onChange(null, nextIndex)
    // Defer focus to next tick so the cloned button has updated tabIndex
    // (selected tab gets tabIndex=0; others get -1). Without this defer
    // browser may briefly focus the OLD tab before React re-renders.
    queueMicrotask(() => focusTab(nextIndex as number))
  }

  return (
    // ARIA APG tabs pattern: role="tablist" is a CONTAINER role; the
    // tablist itself should NOT be in tab order (only the active tab via
    // roving tabindex). ESLint jsx-a11y treats tablist as interactive
    // requiring tabIndex, but ARIA spec disagrees — disabling per W175 SW6.
    // eslint-disable-next-line jsx-a11y/interactive-supports-focus
    <div
      ref={containerRef}
      role="tablist"
      aria-orientation="horizontal"
      aria-label={ariaLabel}
      onKeyDown={handleKeyDown}
      // A horizontal scroller with proximity snapping: tabs that do not fit
      // stay one swipe (or arrow key) away.
      className={cn(
        "relative flex snap-x snap-proximity items-end gap-1 overflow-x-auto border-b border-border-subtle",
        className
      )}
    >
      {React.Children.map(children, (child, index) => {
        if (React.isValidElement(child)) {
          return React.cloneElement(
            child as React.ReactElement<{
              selected?: boolean
              onClick?: () => void
              index?: number
              tabId?: string
              panelId?: string
            }>,
            {
              selected: value === index,
              index: index,
              onClick: () => onChange(null, index),
              tabId: `${tabIdPrefix}-${index}`,
              panelId: resolvedPanelId,
            }
          )
        }
        return child
      })}
    </div>
  )
}

export function Tab({
  label,
  selected,
  onClick,
  tabId,
  panelId,
}: {
  label: string
  selected?: boolean
  onClick?: () => void
  // Wave 175 SW6 — supplied by parent Tabs via cloneElement.
  index?: number
  tabId?: string
  panelId?: string
}) {
  return (
    <button
      type="button"
      role="tab"
      id={tabId}
      aria-selected={selected}
      aria-controls={panelId}
      // Roving tabindex per ARIA APG — only selected tab is in Tab-key
      // order; inactive tabs are reachable via Arrow keys inside the
      // tablist. Default `selected` to false for the first-render case
      // when Tabs hasn't cloned yet.
      tabIndex={selected ? 0 : -1}
      onClick={onClick}
      className={cn(
        "relative flex min-h-11 min-w-11 shrink-0 snap-start items-center justify-center whitespace-nowrap rounded-t-md px-3 text-sm font-medium transition-colors duration-fast",
        "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-brand",
        selected
          ? "text-text-primary"
          : // Inactive labels stay fully opaque so they keep WCAG AA contrast.
            "text-text-secondary hover:text-text-primary hover:bg-surface-hover"
      )}
    >
      {/* The selected tab's static brand underline. A shared layoutId never
          slid it: the app's LazyMotion loads domAnimation, without the layout
          feature, so the selection changes at once, as on FilterChip. */}
      {selected && (
        <span
          aria-hidden="true"
          className="absolute inset-x-0 bottom-0 h-0.5 rounded-full bg-brand"
        />
      )}
      <span>{label}</span>
    </button>
  )
}
