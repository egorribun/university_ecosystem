import { useRef, useEffect, useCallback, type CSSProperties } from "react"
import { Calendar as EventIcon, Plus } from "lucide-react"
import { useTranslation } from "react-i18next"
import EventCard from "@/components/events/EventCard/EventCard"
import { EventCardSkeleton } from "@/components/events/EventCard/EventCardSkeleton"
import { OfflineFallback } from "@/components/feedback/OfflineFallback"
import { Button } from "@/components/ui/Button"
import { RefetchBar } from "@/components/ui/RefetchBar"
import { EmptyState } from "@/components/ui/EmptyState"
import { FeatureErrorBoundary } from "@/components/error"
import type { Event } from "@/types/Event"
import type { EventTabKey } from "../types"
import { cn } from "@/utils/cn"

interface EventsListProps {
  eventsList: Event[]
  isInitialLoading: boolean
  queryError?: boolean
  isFetching: boolean
  isFetchingNextPage: boolean
  hasNextPage: boolean
  fetchNextPage: () => void
  refreshEvents: () => void
  onRetry?: () => void
  onAddClick: () => void
  isAdmin: boolean
  isOnline: boolean
  tab: EventTabKey
  onTabChange: (t: EventTabKey) => void
  activeKeyboardIndex?: number
  registerCardRef?: (index: number, el: HTMLElement | null) => void
  filterUnavailable?: boolean
  /** True while a search, a filter or a narrowing sort is set. */
  hasActiveFilters?: boolean
  /** Clears them; the empty list offers it. */
  onResetFilters?: () => void
  myPagination?: {
    atFirst: boolean
    hasPrevious: boolean
    hasNext: boolean
    onFirst: () => void
    onPrevious: () => void
    onNext: () => void
  }
}

const SKELETON_COUNT = 6
const NEXT_PAGE_SKELETON_COUNT = 3

export const EventsList = ({
  eventsList,
  isInitialLoading,
  queryError = false,
  isFetching,
  isFetchingNextPage,
  hasNextPage,
  fetchNextPage,
  refreshEvents,
  onRetry,
  onAddClick,
  isAdmin,
  isOnline,
  tab,
  onTabChange,
  activeKeyboardIndex = -1,
  registerCardRef,
  filterUnavailable = false,
  hasActiveFilters = false,
  onResetFilters,
  myPagination,
}: EventsListProps) => {
  const { t } = useTranslation(["events", "common", "schedule"])
  const showEmptyState =
    !isInitialLoading &&
    !isFetchingNextPage &&
    !hasNextPage &&
    !myPagination?.hasNext &&
    !filterUnavailable &&
    eventsList.length === 0 &&
    (!queryError || !isOnline)

  /* ── Infinite scroll sentinel ── */
  const sentinelRef = useRef<HTMLDivElement>(null)
  const panelRef = useRef<HTMLElement>(null)

  // The sentinel exists only off the My tab, so a tab change re-binds the observer.
  useEffect(() => {
    const sentinel = sentinelRef.current
    if (!sentinel || !hasNextPage || isFetchingNextPage || queryError) return

    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry?.isIntersecting) {
          void fetchNextPage()
        }
      },
      { rootMargin: "300px" }
    )

    observer.observe(sentinel)
    return () => observer.disconnect()
  }, [tab, hasNextPage, isFetchingNextPage, queryError, fetchNextPage])

  const handleRetry = useCallback(() => (onRetry ?? refreshEvents)(), [onRetry, refreshEvents])

  const changeMyPage = (action: () => void) => {
    panelRef.current?.focus({ preventScroll: true })
    action()
  }

  const resetButton =
    hasActiveFilters && onResetFilters ? (
      <Button
        variant="outline"
        size="sm"
        onClick={() => {
          // The button leaves with the empty state: focus goes to the list's tab.
          document.getElementById(`events-tab-${tab}`)?.focus({ preventScroll: true })
          onResetFilters()
        }}
      >
        {t("schedule:empty.resetFilters")}
      </Button>
    ) : undefined
  const otherEmptyAction =
    tab !== "my" ? (
      <Button
        variant="ghost"
        size="sm"
        onClick={() => onTabChange(tab === "active" ? "archive" : "active")}
        className="text-brand hover:bg-brand/[calc(var(--opacity-subtle)*100%)]"
      >
        {tab === "active" ? t("events:tabs.archive") : t("events:tabs.active")}
      </Button>
    ) : isAdmin ? (
      <Button
        id="events-empty-add-btn"
        variant="outline"
        size="lg"
        onClick={onAddClick}
        leadingIcon={<Plus size={16} />}
        className="px-6"
      >
        {t("events:actions.openCreate")}
      </Button>
    ) : undefined

  /* ── Card grid ── */
  const showRefetchBar = isFetching && !isInitialLoading && !isFetchingNextPage

  /**
   * ALWAYS render the `<section id="events-tabpanel">`
   * wrapper so `aria-controls="events-tabpanel"` on the EventsHeader tabs
   * always resolves to a real element. Previously the loading + empty-state
   * early returns rendered a plain `<div>` without the tabpanel id, which
   * made Lighthouse `aria-valid-attr-value` fire (weight 10, dropping
   * /events a11y to 0.95). All three variants (skeleton / empty state / card
   * grid) now render INSIDE the same section wrapper.
   */
  return (
    <section
      ref={panelRef}
      aria-label={t("events:pageTitle")}
      role="tabpanel"
      id="events-tabpanel"
      aria-labelledby={`events-tab-${tab}`}
      aria-busy={isInitialLoading || (tab === "my" && isFetching) || undefined}
      tabIndex={tab === "my" ? -1 : undefined}
    >
      {/* ── Loading skeleton ── */}
      {isInitialLoading && (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4 sm:gap-5">
          {Array.from({ length: SKELETON_COUNT }).map((_, i) => (
            <div key={`event-skel-${i}`}>
              <EventCardSkeleton />
            </div>
          ))}
        </div>
      )}

      {queryError && !isInitialLoading && isOnline && (
        <div
          role="alert"
          className="my-6 flex flex-wrap items-center justify-center gap-3 rounded-xl border border-(--error-text)/[calc(var(--opacity-medium)*100%)] bg-(--error-text)/[calc(var(--opacity-subtle)*100%)] p-4 text-sm text-(--error-text)"
        >
          <span>{t("common:statuses.error")}</span>
          <Button variant="outline" size="sm" onClick={handleRetry}>
            {t("common:statuses.tryAgain")}
          </Button>
        </div>
      )}

      {filterUnavailable && !isInitialLoading && (
        <div role="alert" className="my-6 text-sm text-(--error-text)">
          {t("events:filters.timezoneUnavailable")}
        </div>
      )}

      {/* ── Empty state (offline fallback or zero events) ── */}
      {!isInitialLoading && showEmptyState && (
        <div className="w-full flex justify-center py-20">
          {!isOnline ? (
            <OfflineFallback onRetry={handleRetry} />
          ) : (
            <EmptyState
              icon={<EventIcon className="h-8 w-8" />}
              title={hasActiveFilters ? t("events:states.empty") : t("events:states.none")}
              description={
                tab === "my"
                  ? isAdmin
                    ? t("events:states.emptyHint.myStaff")
                    : t("events:states.emptyHint.my")
                  : tab === "active"
                    ? t("events:states.emptyHint.active")
                    : t("events:states.emptyHint.archive")
              }
              action={
                resetButton ? (
                  <div className="flex flex-wrap items-center justify-center gap-2">
                    {resetButton}
                    {otherEmptyAction}
                  </div>
                ) : (
                  otherEmptyAction
                )
              }
            />
          )}
        </div>
      )}

      {/* ── Card grid (populated feed) ── */}
      {!isInitialLoading && !showEmptyState && (
        <>
          {/* Refetch indicator */}
          {showRefetchBar && <RefetchBar />}

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4 sm:gap-5">
            {eventsList.map((event, index) => (
              <div
                key={event.id}
                ref={(el) => registerCardRef?.(index, el)}
                style={{ "--stagger-index": Math.min(index, 12) } as CSSProperties}
                className={cn(
                  "css-stagger-item",
                  activeKeyboardIndex === index && "ring-2 ring-brand rounded-xl"
                )}
              >
                <FeatureErrorBoundary>
                  <EventCard
                    {...event}
                    onChange={handleRetry}
                    qrStorage={tab === "my" ? "memory" : "persistent"}
                    maxWidth="100%"
                    animationIndex={index}
                    priority={index === 0}
                  />
                </FeatureErrorBoundary>
              </div>
            ))}

            {/* Next-page loading skeletons */}
            {isFetchingNextPage &&
              Array.from({ length: NEXT_PAGE_SKELETON_COUNT }).map((_, i) => (
                <div key={`next-skel-${i}`}>
                  <EventCardSkeleton />
                </div>
              ))}
          </div>

          {/* Infinite scroll sentinel */}
          {tab !== "my" && hasNextPage && (
            <div
              ref={sentinelRef}
              data-testid="events-next-page-sentinel"
              className="h-1"
              aria-hidden="true"
            />
          )}
        </>
      )}

      {tab === "my" && myPagination && (
        <nav aria-label={t("events:tabs.my")} className="mt-6 flex flex-wrap justify-center gap-2">
          <Button
            variant="outline"
            className="min-h-11 min-w-11"
            disabled={isFetching || myPagination.atFirst}
            onClick={() => changeMyPage(myPagination.onFirst)}
          >
            {t("common:pagination.firstPage")}
          </Button>
          <Button
            variant="outline"
            className="min-h-11 min-w-11"
            disabled={isFetching || !myPagination.hasPrevious}
            onClick={() => changeMyPage(myPagination.onPrevious)}
          >
            {t("common:pagination.prevPage")}
          </Button>
          <Button
            variant="outline"
            className="min-h-11 min-w-11"
            disabled={isFetching || !myPagination.hasNext}
            onClick={() => changeMyPage(myPagination.onNext)}
          >
            {t("common:pagination.nextPage")}
          </Button>
        </nav>
      )}
    </section>
  )
}
