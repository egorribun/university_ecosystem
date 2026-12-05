import { Calendar, Plus, Search, X, ArrowUpDown, Filter as FilterIcon } from "lucide-react"
import { useTranslation } from "react-i18next"
import { useRef, useEffect, useState } from "react"
import FadeSection from "@/components/motion/FadeSection"
import { Button } from "@/components/ui/Button"
import { ALL_EVENT_CATEGORIES, type EventCategory } from "@/features/events/categories"
import { cn } from "@/utils/cn"
import useMediaQuery from "@/hooks/useMediaQuery"
import type { EventDateRange, EventSortMode, EventTabKey } from "../types"
import { useEventFilterPopover } from "@/components/events/EventFilterPopover"
import { useSlidingIndicator } from "@/hooks/ui/useSlidingIndicator"
import { useVisualViewportStickyOffset } from "@/hooks/ui/useVisualViewportStickyOffset"

const SORT_CYCLE: EventSortMode[] = ["newest", "popular", "upcoming"]
// Focus alone leaves a half-visible tab where it is; "nearest" scrolls the tab
// row only as far as needed and leaves the page alone while the row is on screen.
const REVEAL_TAB: ScrollIntoViewOptions = { block: "nearest", inline: "nearest" }

interface EventsHeaderProps {
  onAddClick: () => void
  isAdmin: boolean
  eventsCount?: number
  searchQuery: string
  onSearchChange: (q: string) => void
  activeCategory: EventCategory | "all"
  onCategoryChange: (c: EventCategory | "all") => void
  sortMode: EventSortMode
  onSortChange: (s: EventSortMode) => void
  tab: EventTabKey
  onTabChange: (t: EventTabKey) => void
  dateRange: EventDateRange
  onDateRangeChange: (v: EventDateRange) => void
  locationFilter: string
  onLocationChange: (v: string) => void
}

export const EventsHeader = ({
  onAddClick,
  isAdmin,
  eventsCount,
  searchQuery,
  onSearchChange,
  activeCategory,
  onCategoryChange,
  sortMode,
  onSortChange,
  tab,
  onTabChange,
  dateRange,
  onDateRangeChange,
  locationFilter,
  onLocationChange,
}: EventsHeaderProps) => {
  const { t } = useTranslation(["events", "common"])
  const prefersReducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)")
  const searchInputRef = useRef<HTMLInputElement>(null)

  /* ── Sticky detection via IntersectionObserver ── */
  const sentinelRef = useRef<HTMLDivElement>(null)
  const stickyRef = useRef<HTMLDivElement>(null)
  const [isStuck, setIsStuck] = useState(false)
  useVisualViewportStickyOffset(stickyRef)

  /* ── Tab indicator (Wave 124 SW1 — replaces framer-motion layoutId) ── */
  const tabsRef = useRef<HTMLDivElement>(null)
  const tabRect = useSlidingIndicator(tabsRef, tab)

  useEffect(() => {
    const sentinel = sentinelRef.current!

    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry) setIsStuck(!entry.isIntersecting)
      },
      { threshold: 0, rootMargin: "-64px 0px 0px 0px" }
    )
    observer.observe(sentinel)
    return () => observer.disconnect()
  }, [])

  /* ── Sort cycle ── */
  const handleSortCycle = () => {
    const idx = SORT_CYCLE.indexOf(sortMode)
    const next = SORT_CYCLE[(idx + 1) % SORT_CYCLE.length]!
    onSortChange(next)
  }

  /* ── Filter popover (date range + location) ── */
  const filter = useEventFilterPopover({
    dateRange,
    onDateRangeChange,
    location: locationFilter,
    onLocationChange,
  })

  /* ── Tab definitions ── */
  const tabs: { key: EventTabKey; labelKey: string }[] = [
    { key: "active", labelKey: "events:tabs.active" },
    { key: "archive", labelKey: "events:tabs.archive" },
    { key: "my", labelKey: "events:tabs.my" },
  ]

  // The sticky category bar is a sibling of <header>, not a child: a sticky
  // box never leaves its containing block, so inside the short header it
  // scrolled away with it instead of staying above the list (MVP spec §4).
  return (
    <>
      <header className="space-y-5">
        {/* Row 1: Icon + Title + Badge */}
        <FadeSection delay="60ms" className="flex items-center gap-3 flex-wrap">
          <div className="flex items-center gap-2 sm:gap-3 min-w-0">
            <div className="hidden sm:flex h-11 w-11 items-center justify-center rounded-xl border border-border-subtle bg-surface text-text-primary shrink-0">
              <Calendar size={20} strokeWidth={2.2} />
            </div>
            <h1 className="text-fluid-h1 font-semibold tracking-tight text-text-primary whitespace-nowrap">
              {t("events:pageTitle")}
              {eventsCount != null && (
                <span
                  className="ml-2 inline-flex items-center justify-center rounded-full border border-border-subtle bg-surface px-2 py-0.5 align-middle font-medium text-text-primary tabular-nums leading-none"
                  style={{ fontSize: "0.45em" }}
                >
                  {eventsCount}
                </span>
              )}
            </h1>
          </div>

          {/* Search */}
          <div className="relative ml-auto w-full sm:w-64 lg:w-72">
            <Search
              size={16}
              className="absolute left-3 top-1/2 -translate-y-1/2 text-(--text-secondary) pointer-events-none"
            />
            <input
              ref={searchInputRef}
              type="text"
              value={searchQuery}
              onChange={(e) => onSearchChange(e.target.value)}
              placeholder={t("events:filters.search")}
              className="min-h-11 w-full rounded-xl matte-input py-2 pl-9 pr-24 text-sm text-text-primary placeholder:text-text-tertiary focus:outline-none focus-visible:ring-2 focus-visible:ring-brand transition-shadow"
              aria-label={t("events:filters.search")}
            />
            <div className="absolute right-1 top-1/2 flex -translate-y-1/2 items-center">
              {searchQuery && (
                <button
                  type="button"
                  onClick={() => {
                    onSearchChange("")
                    searchInputRef.current?.focus()
                  }}
                  className="flex size-11 items-center justify-center rounded-full text-(--text-secondary) hover:text-text-primary transition-colors focus-visible:ring-2 focus-visible:ring-brand"
                  aria-label={t("events:aria.clearSearch")}
                >
                  <X size={14} />
                </button>
              )}
              <button
                type="button"
                {...filter.referenceProps}
                className={cn(
                  "relative flex size-11 items-center justify-center rounded-full transition-colors focus-visible:ring-2 focus-visible:ring-brand",
                  filter.filtersActive
                    ? "text-brand"
                    : "text-(--text-secondary) hover:text-text-primary"
                )}
                aria-label={t("events:aria.openFilters")}
              >
                {filter.filtersActive && (
                  <span
                    className="absolute right-0.5 top-0.5 h-2 w-2 rounded-full bg-brand"
                    aria-hidden="true"
                  />
                )}
                <FilterIcon size={14} />
              </button>
            </div>
            {filter.popoverNode}
          </div>

          {isAdmin && (
            <Button
              id="events-header-add-btn"
              variant="outline"
              size="sm"
              onClick={onAddClick}
              leadingIcon={<Plus size={16} />}
              className="shrink-0"
            >
              {t("events:actions.openCreate")}
            </Button>
          )}
        </FadeSection>

        {/* Row 2: Tabs (Active / Archive / My)
          Wave 124 SW1 — Refactored from framer-motion layoutId to a single
          absolutely-positioned indicator + CSS transition (layoutId requires
          domMax). Same sliding UX, no framer-motion involvement.
          Labels never wrap. At the dashboard segment control's text-sm the
          capsule fits a 390px phone; on a narrower one it keeps its width and
          the row scrolls sideways to the screen edge, like the category row
          below. Auto margins centre the capsule only while it fits, so an
          overflowing one starts at the left edge instead of being cut off, and
          a chosen tab is scrolled fully into view. (text-body-sm never applied
          here: cn() read it as a colour and dropped it for the state colour.)
          isolate makes the capsule the stacking context of the z-negative
          sliding pill, so the pill paints above the capsule background. The
          pill uses the raised popover fill: white on the light track, and in
          dark a graphite step lighter than the track instead of the darker
          card surface, which made the active tab read as sunken. */}
        <FadeSection
          delay="100ms"
          className="flex overflow-x-auto scrollbar-none max-sm:-mx-4 max-sm:px-4"
          role="tablist"
          aria-label={t("events:pageTitle")}
          onKeyDown={(event: React.KeyboardEvent) => {
            if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return
            const tabButtons = Array.from(
              event.currentTarget.querySelectorAll<HTMLButtonElement>("[role='tab']")
            )
            if (tabButtons.length === 0) return
            const focusedIndex = tabButtons.indexOf(document.activeElement as HTMLButtonElement)
            const currentIndex =
              focusedIndex >= 0 ? focusedIndex : tabs.findIndex((item) => item.key === tab)
            const nextIndex =
              event.key === "Home"
                ? 0
                : event.key === "End"
                  ? tabButtons.length - 1
                  : event.key === "ArrowRight"
                    ? (currentIndex + 1) % tabButtons.length
                    : (currentIndex - 1 + tabButtons.length) % tabButtons.length
            const nextTab = tabs[nextIndex]
            const nextButton = tabButtons[nextIndex]
            if (!nextTab || !nextButton) return
            event.preventDefault()
            onTabChange(nextTab.key)
            nextButton.focus()
            nextButton.scrollIntoView(REVEAL_TAB)
          }}
        >
          <div
            ref={tabsRef}
            className="relative isolate mx-auto inline-flex shrink-0 items-center gap-1 rounded-xl border border-border-subtle bg-surface-hover p-1"
          >
            {tabRect && (
              <div
                aria-hidden="true"
                className="absolute left-0 top-0 rounded-lg border border-border-subtle bg-(--bg-popover) z-negative"
                style={{
                  transform: `translate3d(${tabRect.left}px, ${tabRect.top}px, 0)`,
                  width: tabRect.width,
                  height: tabRect.height,
                  transition: prefersReducedMotion
                    ? "none"
                    : "transform 250ms cubic-bezier(0.4, 0, 0.2, 1), width 250ms cubic-bezier(0.4, 0, 0.2, 1), height 250ms cubic-bezier(0.4, 0, 0.2, 1)",
                }}
              />
            )}
            {tabs.map((tabItem) => (
              <button
                key={tabItem.key}
                id={`events-tab-${tabItem.key}`}
                data-tab-key={tabItem.key}
                type="button"
                role="tab"
                aria-selected={tab === tabItem.key}
                tabIndex={tab === tabItem.key ? 0 : -1}
                // Wave 116 polish — single stable tabpanel ID instead of
                // per-tab suffix. Only the active tab's panel is rendered (the
                // other tabs act as a filter over the same EventsList section),
                // so per-tab aria-controls pointed to IDs that don't exist for
                // inactive tabs — Lighthouse aria-valid-attr-value fires at 0.
                // All three tabs now point to the same rendered panel which
                // always exists; aria-labelledby on the panel still resolves
                // to the active tab button, preserving the tablist contract.
                aria-controls="events-tabpanel"
                onClick={(event) => {
                  onTabChange(tabItem.key)
                  event.currentTarget.scrollIntoView(REVEAL_TAB)
                }}
                className={cn(
                  "relative z-base min-h-11 min-w-11 shrink-0 whitespace-nowrap px-2 py-2 text-sm font-medium rounded-lg transition-colors duration-fast",
                  "sm:px-6 sm:text-base",
                  tab === tabItem.key
                    ? "text-text-primary"
                    : "text-(--text-secondary) hover:text-text-primary"
                )}
              >
                <span className="relative z-base">{t(tabItem.labelKey)}</span>
              </button>
            ))}
          </div>
        </FadeSection>
      </header>

      {/* Sentinel for sticky detection */}
      <div ref={sentinelRef} className="mt-5 h-0" aria-hidden="true" />

      {/* Row 3: Category pills + sort toggle -- sticky on scroll */}
      <div ref={stickyRef} className="events-sticky-categories mb-6 sm:mb-8" data-stuck={isStuck}>
        <FadeSection
          delay="140ms"
          className="flex items-center gap-2 sm:flex-wrap max-sm:flex-nowrap max-sm:overflow-x-auto max-sm:scrollbar-none max-sm:pb-1 max-sm:-mx-4 max-sm:px-4"
          role="toolbar"
          aria-label={t("events:aria.categoryFilter")}
          onKeyDown={(e: React.KeyboardEvent) => {
            if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return
            const buttons = (e.currentTarget as HTMLElement).querySelectorAll<HTMLButtonElement>(
              "button"
            )
            const focused = document.activeElement as HTMLElement
            const idx = Array.from(buttons).indexOf(focused as HTMLButtonElement)
            if (idx === -1) return
            e.preventDefault()
            const next =
              e.key === "ArrowRight"
                ? buttons[(idx + 1) % buttons.length]
                : buttons[(idx - 1 + buttons.length) % buttons.length]
            next?.focus()
          }}
        >
          {/* "All" pill */}
          <button
            type="button"
            onClick={() => onCategoryChange("all")}
            aria-current={activeCategory === "all" ? "page" : undefined}
            className={cn(
              "shrink-0 rounded-full px-3 py-2 text-xs font-medium transition-colors duration-fast whitespace-nowrap min-h-[44px] min-w-[44px] flex items-center justify-center focus-visible:ring-2 focus-visible:ring-brand focus-visible:ring-offset-1",
              activeCategory === "all"
                ? "bg-brand-solid text-on-brand"
                : "matte-chip text-(--text-secondary)"
            )}
          >
            {t("events:categories.all")}
          </button>

          {/* Category pills */}
          {ALL_EVENT_CATEGORIES.map((cat) => (
            <button
              key={cat.id}
              type="button"
              onClick={() => onCategoryChange(cat.id)}
              aria-current={activeCategory === cat.id ? "page" : undefined}
              className={cn(
                "shrink-0 rounded-full px-3 py-2 text-xs font-medium transition-colors duration-fast whitespace-nowrap min-h-[44px] min-w-[44px] flex items-center justify-center focus-visible:ring-2 focus-visible:ring-brand focus-visible:ring-offset-1",
                activeCategory !== cat.id && "matte-chip text-(--text-secondary)"
              )}
              style={
                activeCategory === cat.id
                  ? {
                      backgroundColor: `var(--cat-${cat.color}-bg)`,
                      color: `var(--cat-${cat.color}-text)`,
                    }
                  : undefined
              }
            >
              {t(cat.labelKey)}
            </button>
          ))}

          {/* Sort toggle */}
          <button
            type="button"
            onClick={handleSortCycle}
            className="ml-auto flex items-center gap-1.5 rounded-full matte-chip px-3 py-2 text-xs font-medium text-(--text-secondary) shrink-0 min-h-[44px] focus-visible:ring-2 focus-visible:ring-brand focus-visible:ring-offset-1"
            aria-label={`${t("events:sort.label")}: ${
              sortMode === "newest"
                ? t("events:sort.newest")
                : sortMode === "popular"
                  ? t("events:sort.popular")
                  : t("events:sort.upcoming")
            }`}
          >
            <ArrowUpDown size={13} />
            <span>
              {sortMode === "newest"
                ? t("events:sort.newest")
                : sortMode === "popular"
                  ? t("events:sort.popular")
                  : t("events:sort.upcoming")}
            </span>
          </button>
        </FadeSection>
      </div>
    </>
  )
}
