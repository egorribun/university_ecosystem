import { Calendar, Plus, Search, X, ArrowUpDown, Filter as FilterIcon } from "lucide-react"
import { useTranslation } from "react-i18next"
import { useRef } from "react"
import { Button } from "@/components/ui/Button"
import { FilterChip } from "@/components/ui/FilterChip"
import { FilterChipBar } from "@/components/ui/FilterChipBar"
import { PageHeader } from "@/components/ui/PageHeader"
import { ALL_EVENT_CATEGORIES, type EventCategory } from "@/features/events/categories"
import { cn } from "@/utils/cn"
import useMediaQuery from "@/hooks/useMediaQuery"
import type { EventDateRange, EventSortMode, EventTabKey } from "../types"
import { useEventFilterPopover } from "@/components/events/EventFilterPopover"
import { useSlidingIndicator } from "@/hooks/ui/useSlidingIndicator"

const SORT_CYCLE: EventSortMode[] = ["newest", "popular", "upcoming"]
// Focus alone leaves a half-visible tab where it is; "nearest" scrolls the tab
// row only as far as needed and leaves the page alone while the row is on screen.
const REVEAL_TAB: ScrollIntoViewOptions = { block: "nearest", inline: "nearest" }

interface EventsHeaderProps {
  onAddClick: () => void
  isAdmin: boolean
  /** Events listed after the client-side filters. */
  eventsCount?: number
  /** Every event matching the filters; `undefined` while unknown, which hides the badge. */
  eventsTotal?: number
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
  eventsCount: listedCount,
  eventsTotal,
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
  const { t } = useTranslation("events")
  const prefersReducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)")
  const searchInputRef = useRef<HTMLInputElement>(null)

  /* ── Tab indicator (— replaces framer-motion layoutId) ── */
  const tabsRef = useRef<HTMLDivElement>(null)
  const tabRect = useSlidingIndicator(tabsRef, tab)

  /* ── Sort cycle ── */
  const handleSortCycle = () => {
    const idx = SORT_CYCLE.indexOf(sortMode)
    const next = SORT_CYCLE[(idx + 1) % SORT_CYCLE.length]!
    onSortChange(next)
  }
  const currentSortLabel =
    sortMode === "newest"
      ? t("events:sort.newest")
      : sortMode === "popular"
        ? t("events:sort.popular")
        : t("events:sort.upcoming")

  /* ── Filter popover (date range + location) ── */
  const isMyTab = tab === "my"
  const filter = useEventFilterPopover({
    dateRange,
    onDateRangeChange,
    location: locationFilter,
    onLocationChange,
    showLocation: !isMyTab,
  })

  const filterButton = (
    <button
      type="button"
      {...filter.referenceProps}
      className={cn(
        "relative flex size-11 items-center justify-center rounded-full transition-colors focus-visible:ring-2 focus-visible:ring-brand",
        filter.filtersActive ? "text-brand" : "text-(--text-secondary) hover:text-text-primary"
      )}
      aria-label={t("events:aria.openFilters")}
    >
      {filter.filtersActive && (
        <span
          className="absolute right-0.5 top-0.5 h-2 w-2 rounded-full bg-brand"
          aria-hidden="true"
        />
      )}
      <FilterIcon size={14} aria-hidden="true" />
    </button>
  )

  const addButton = isAdmin && (
    <Button
      id="events-header-add-btn"
      variant="outline"
      size="sm"
      onClick={onAddClick}
      leadingIcon={<Plus size={16} aria-hidden="true" />}
      className="shrink-0"
    >
      {t("events:actions.openCreate")}
    </Button>
  )

  /* ── Count badge: the total, or "N of M" while fewer events are listed ── */
  const eventsCount =
    eventsTotal !== undefined && listedCount !== undefined && listedCount < eventsTotal
      ? t("events:count.partial", { visible: listedCount, total: eventsTotal })
      : eventsTotal
  const eventsCountLabel =
    eventsCount !== undefined ? `${t("events:pageTitle")}: ${eventsCount}` : undefined

  /* ── Tab definitions ── */
  const tabs: { key: EventTabKey; labelKey: string }[] = [
    { key: "active", labelKey: "events:tabs.active" },
    { key: "archive", labelKey: "events:tabs.archive" },
    { key: "my", labelKey: "events:tabs.my" },
  ]

  // The category row is a sibling of <header>: on phones its chips scroll
  // sideways past the viewport, and the header itself must stay inside it.
  return (
    <>
      <PageHeader
        icon={Calendar}
        title={t("events:pageTitle")}
        badge={eventsCount}
        badgeLabel={eventsCountLabel}
        className="mb-4"
        search={
          isMyTab ? undefined : (
            <>
              <Search
                size={16}
                aria-hidden="true"
                className="absolute left-3 top-1/2 -translate-y-1/2 text-(--text-secondary) pointer-events-none"
              />
              <input
                ref={searchInputRef}
                type="text"
                value={searchQuery}
                onChange={(e) => onSearchChange(e.target.value)}
                placeholder={t("events:filters.search")}
                // Reserve room only for the buttons shown: the filter button
                // always, the clear button once there is a query. A fixed
                // two-button inset clipped the placeholder in the 16rem field.
                className={cn(
                  "min-h-11 w-full rounded-xl matte-input py-2 pl-9 text-sm text-text-primary placeholder:text-text-tertiary focus:outline-none focus-visible:ring-2 focus-visible:ring-brand transition-shadow",
                  searchQuery ? "pr-24" : "pr-12"
                )}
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
                    <X size={14} aria-hidden="true" />
                  </button>
                )}
                {filterButton}
              </div>
              {filter.popoverNode}
            </>
          )
        }
        actions={
          isMyTab ? (
            <div className="flex items-center gap-2">
              {filterButton}
              {filter.popoverNode}
              {addButton}
            </div>
          ) : (
            addButton
          )
        }
      >
        {/* Status tabs (Active / Archive / My)
           Refactored from framer-motion layoutId to a single
          absolutely-positioned indicator + CSS transition (layoutId requires
          domMax). Same sliding UX, no framer-motion involvement.
          Labels never wrap. Like every segmented control, the capsule starts
          at the row's left edge; at the dashboard segment control's text-sm it
          fits a 390px phone, and on a narrower one it keeps its width while
          the row scrolls sideways and a chosen tab is scrolled fully into
          view. (text-body-sm never applied here: cn() read it as a colour and
          dropped it for the state colour.)
          isolate makes the capsule the stacking context of the z-negative
          sliding pill, so the pill paints above the capsule background. The
          pill uses the raised popover fill: white on the light track, and in
          dark a graphite step lighter than the track instead of the darker
          card surface, which made the active tab read as sunken.
          tabIndex -1 keeps the tablist container out of the tab order (APG
          roving focus: only the selected tab is a tab stop) while it still
          handles the arrow keys its tabs bubble up. */}
        <div
          className="flex overflow-x-auto scrollbar-none"
          role="tablist"
          tabIndex={-1}
          aria-label={t("events:pageTitle")}
          onKeyDown={(event: React.KeyboardEvent) => {
            if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return
            const tabButtons = Array.from(
              event.currentTarget.querySelectorAll<HTMLButtonElement>("[role='tab']")
            )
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
            className="relative isolate inline-flex shrink-0 items-center gap-1 rounded-xl border border-border-subtle bg-surface-hover p-1"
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
                // single stable tabpanel ID instead of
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
        </div>
      </PageHeader>

      <FilterChipBar
        className="events-category-bar mb-6 sm:mb-8"
        label={t("events:aria.categoryFilter")}
        activeKey={activeCategory}
        trailing={
          <FilterChip
            onClick={handleSortCycle}
            aria-label={`${t("events:sort.label")}: ${currentSortLabel}`}
            icon={<ArrowUpDown size={13} aria-hidden="true" />}
          >
            {currentSortLabel}
          </FilterChip>
        }
      >
        <FilterChip
          active={activeCategory === "all"}
          aria-current={activeCategory === "all" ? "page" : undefined}
          onClick={() => onCategoryChange("all")}
        >
          {t("events:categories.all")}
        </FilterChip>

        {ALL_EVENT_CATEGORIES.map((cat) => (
          <FilterChip
            key={cat.id}
            active={activeCategory === cat.id}
            aria-current={activeCategory === cat.id ? "page" : undefined}
            onClick={() => onCategoryChange(cat.id)}
          >
            {t(cat.labelKey)}
          </FilterChip>
        ))}
      </FilterChipBar>
    </>
  )
}
