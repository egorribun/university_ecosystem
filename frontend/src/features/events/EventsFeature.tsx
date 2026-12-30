import { useState, useCallback, useEffect, useMemo, useRef } from "react"
import { useQueryClient } from "@tanstack/react-query"
import { useAuth } from "@/contexts/AuthContext"
import { useLanguage } from "@/contexts/LanguageContext"
import { useOnlineStatus } from "@/hooks/useOnlineStatus"
import { useDebounced } from "@/hooks/useDebounced"
import { useStableListHeight } from "@/hooks/ui/useStableListHeight"
import { useSearch, useNavigate } from "@tanstack/react-router"
import {
  EVENTS_PAGE_SIZE,
  useEventsListQuery,
  useMyEventsPageQuery,
  type EventsListOrder,
} from "@/api/hooks/events"
import { resetEtagCache } from "@/api/client"
import { invalidateDashboardEvents } from "@/hooks/useDashboardEvents"
import { EventsHeader } from "./components/EventsHeader"
import { EventsList } from "./components/EventsList"
import { EventFormDialog } from "./components/EventFormDialog"
import { EventsShortcutsOverlay } from "./components/EventsShortcutsOverlay"
import { inferEventCategory, type EventCategory } from "./categories"
import { resolveEventsTotal } from "./eventsCount"
import { useEventsKeyboardNav } from "@/hooks/useEventsKeyboardNav"
import type { EventDateRange, EventSortMode, EventTabKey } from "./types"
import { useCampusTimezone } from "@/contexts/CampusTimezoneContext"
import {
  getCampusClockParts,
  getCampusDateKey,
  getCampusDateRangeKeys,
} from "@/utils/campusTimezone"
import { useMinuteClock } from "@/hooks/useMinuteClock"
import { getBrowserSessionGeneration, getSessionEpoch } from "@/stores/sessionEpoch"

type MyEventsPaging = {
  scope: string
  cursor: string | null
  previous: Array<string | null>
  upcomingAfter: string | undefined
}

const startMyEventsPaging = (
  scope: string,
  sort: EventSortMode,
  clock: number
): MyEventsPaging => ({
  scope,
  cursor: null,
  previous: [],
  upcomingAfter: sort === "upcoming" ? new Date(clock).toISOString() : undefined,
})

export const EventsFeature = () => {
  const { user } = useAuth()
  const { language } = useLanguage()
  const queryClient = useQueryClient()
  const isOnline = useOnlineStatus()
  const campusTimezone = useCampusTimezone()

  /* ── URL-synced state ── */
  const searchParams = useSearch({ strict: false }) as Record<string, string | undefined>
  const navigate = useNavigate()

  const tab = (searchParams.tab as EventTabKey) || "active"
  const searchQuery = searchParams.q || ""
  const locationFilter = searchParams.loc || ""
  const sortMode = (searchParams.sort as EventSortMode) || "newest"
  const activeCategory = (searchParams.cat as EventCategory | "all") || "all"
  const dateRange = (searchParams.dr as EventDateRange) || ""

  const handleURLChange = useCallback(
    (key: string, value: string) => {
      void navigate({
        to: ".",
        search: (prev: Record<string, unknown>) => {
          const next = { ...prev }
          if (value) {
            next[key] = value
          } else {
            delete next[key]
          }
          return next
        },
        replace: true,
        resetScroll: false,
        viewTransition: false,
      })
    },
    [navigate]
  )

  const setTab = useCallback(
    (v: EventTabKey) => handleURLChange("tab", v === "active" ? "" : v),
    [handleURLChange]
  )
  const setSearchQuery = useCallback((v: string) => handleURLChange("q", v), [handleURLChange])
  const setSortMode = useCallback(
    (v: EventSortMode) => handleURLChange("sort", v === "newest" ? "" : v),
    [handleURLChange]
  )
  const setActiveCategory = useCallback(
    (v: EventCategory | "all") => handleURLChange("cat", v === "all" ? "" : v),
    [handleURLChange]
  )
  const setDateRange = useCallback(
    (v: EventDateRange) => handleURLChange("dr", v),
    [handleURLChange]
  )

  // One navigation, so no filter comes back from a second, stale one.
  const resetFilters = useCallback(() => {
    const isMyTab = tab === "my"
    void navigate({
      to: ".",
      search: (prev: Record<string, unknown>) => {
        const next = { ...prev }
        const keys = isMyTab ? ["cat", "dr"] : ["q", "loc", "cat", "dr"]
        for (const key of keys) delete next[key]
        // "Upcoming" narrows the list too; the other orders only sort it.
        if (next.sort === "upcoming") delete next.sort
        return next
      },
      replace: true,
      resetScroll: false,
      viewTransition: false,
    })
  }, [navigate, tab])

  const debouncedSearch = useDebounced(searchQuery, "search")
  const debouncedLocation = useDebounced(locationFilter, "search")
  const clock = useMinuteClock()
  const selectedDateRange =
    dateRange === "today" || dateRange === "week" || dateRange === "month" ? dateRange : undefined
  const hasDateFilter = selectedDateRange !== undefined
  const dateAnchor = hasDateFilter ? getCampusClockParts(clock, campusTimezone)?.dateKey : undefined
  const filterUnavailable = tab === "my" && hasDateFilter && !dateAnchor
  const myScope = JSON.stringify([
    tab,
    user?.id ?? null,
    getSessionEpoch(),
    getBrowserSessionGeneration(),
    language,
    activeCategory,
    dateRange,
    dateAnchor ?? null,
    sortMode,
  ])
  const [myPaging, setMyPaging] = useState(() => startMyEventsPaging(myScope, sortMode, clock))
  const currentMyPaging =
    myPaging.scope === myScope ? myPaging : startMyEventsPaging(myScope, sortMode, clock)
  if (myPaging.scope !== myScope) setMyPaging(currentMyPaging)

  /* ── Create dialog ── */
  const adminOwner = user?.role === "admin" || user?.role === "teacher" ? user.id : null
  const isAdmin = adminOwner !== null
  const [createOpen, setCreateOpen] = useState(false)
  const [prevAdminOwner, setPrevAdminOwner] = useState(adminOwner)
  if (prevAdminOwner !== adminOwner) {
    setPrevAdminOwner(adminOwner)
    setCreateOpen(false)
  }

  /* ── Data fetching ── */
  const eventsListFilters = useMemo(() => {
    const isActiveFilter = tab === "active" ? true : tab === "archive" ? false : null
    const order: EventsListOrder | undefined =
      sortMode === "newest"
        ? "starts_at_desc"
        : sortMode === "upcoming"
          ? "starts_at_asc"
          : undefined

    return {
      language,
      is_active: isActiveFilter,
      search: debouncedSearch,
      location: debouncedLocation,
      limit: EVENTS_PAGE_SIZE,
      ...(order ? { order } : {}),
    }
  }, [tab, language, debouncedSearch, debouncedLocation, sortMode])

  const eventsListQuery = useEventsListQuery(eventsListFilters, {
    enabled: tab !== "my",
  })

  const myEventsQuery = useMyEventsPageQuery(
    {
      language,
      sort: sortMode === "newest" ? "newest_desc" : sortMode,
      cursor: currentMyPaging.cursor,
      ...(activeCategory === "all" ? {} : { category: activeCategory }),
      ...(selectedDateRange && dateAnchor ? { dateRange: selectedDateRange, dateAnchor } : {}),
      ...(currentMyPaging.upcomingAfter ? { upcomingAfter: currentMyPaging.upcomingAfter } : {}),
    },
    { enabled: tab === "my" && !filterUnavailable }
  )

  const {
    events: rawEventsList,
    // Persistence restoration pauses fetching, not the initial pending state.
    // Keep SSR skeletons until data or a terminal error is available.
    isPending: listIsPending,
    isFetching: listIsFetching,
    isFetchingNextPage,
    hasNextPage,
    fetchNextPage,
    isError: eventsListError,
    total: eventsListTotal,
  } = eventsListQuery

  const {
    data: myEventsData,
    isPending: myEventsPending,
    isFetching: myEventsFetching,
    isError: myEventsError,
    refetch: refetchMyEvents,
  } = myEventsQuery

  const nextMyCursor = myEventsData?.next_cursor ?? null
  const repeatedMyCursor = nextMyCursor !== null && currentMyPaging.previous.includes(nextMyCursor)
  const hasNextMyPage = Boolean(myEventsData?.has_more && nextMyCursor && !repeatedMyCursor)
  const queryError = tab === "my" ? myEventsError || repeatedMyCursor : eventsListError

  const rawEvents = useMemo(() => {
    return tab === "my" ? (filterUnavailable ? [] : (myEventsData?.items ?? [])) : rawEventsList
  }, [tab, rawEventsList, myEventsData, filterUnavailable])

  const isInitialLoading =
    tab === "my" ? myEventsPending && !filterUnavailable : listIsPending && isOnline
  const isFetching = tab === "my" ? myEventsFetching : listIsFetching

  /* ── Client-side filter + sort ── */
  // Date range and "upcoming" depend on the current time; the minute tick keeps them current.
  const filteredEvents = useMemo(() => {
    let list = rawEvents

    if (tab === "my") {
      return sortMode === "upcoming"
        ? list.filter((event) => new Date(event.starts_at).getTime() > clock)
        : list
    }

    // Category filter (client-side within fetched data)
    if (activeCategory !== "all") {
      list = list.filter(
        (e) => inferEventCategory(e.event_type ?? e.event_type_en) === activeCategory
      )
    }

    // Date range filter (client-side)
    const bounds = getCampusDateRangeKeys(dateRange, new Date(clock), campusTimezone)
    const isSupportedDateRange =
      dateRange === "today" || dateRange === "week" || dateRange === "month"
    if (isSupportedDateRange && !bounds) {
      list = []
    } else if (bounds) {
      const [rangeStart, rangeEnd] = bounds
      list = list.filter((e) => {
        if (!e.starts_at) return false
        const eventDay = getCampusDateKey(e.starts_at, campusTimezone)
        return eventDay !== null && eventDay >= rangeStart && eventDay < rangeEnd
      })
    }

    // Sort
    if (sortMode === "popular") {
      list = [...list].sort((a, b) => (b.participant_count ?? 0) - (a.participant_count ?? 0))
    } else if (sortMode === "upcoming") {
      list = [...list]
        .filter((e) => e.starts_at && new Date(e.starts_at).getTime() > clock)
        .sort((a, b) => new Date(a.starts_at!).getTime() - new Date(b.starts_at!).getTime())
    }

    return list
  }, [rawEvents, activeCategory, dateRange, sortMode, tab, campusTimezone, clock])

  const requiresCompleteDataset =
    tab !== "my" && (activeCategory !== "all" || Boolean(dateRange) || sortMode !== "newest")
  useEffect(() => {
    if (
      requiresCompleteDataset &&
      hasNextPage &&
      !listIsPending &&
      !eventsListError &&
      !isFetchingNextPage &&
      isOnline
    ) {
      void fetchNextPage()
    }
  }, [
    eventsListError,
    fetchNextPage,
    hasNextPage,
    isFetchingNextPage,
    isOnline,
    listIsPending,
    requiresCompleteDataset,
  ])

  // A narrower filter first shows only the loaded matches (or nothing while a
  // refetch runs); hold the list's height until it settles so the page cannot
  // jump up.
  const listContainerRef = useRef<HTMLDivElement>(null)
  const listMinHeight = useStableListHeight(
    listContainerRef,
    `${tab}|${activeCategory}|${dateRange}|${sortMode}`,
    isFetching || (requiresCompleteDataset && Boolean(hasNextPage))
  )

  /* ── Keyboard navigation ── */
  const { activeIndex, registerRef } = useEventsKeyboardNav(filteredEvents)

  const refreshEvents = useCallback(() => {
    resetEtagCache()
    // The dashboard lists events under its own query key.
    void invalidateDashboardEvents(queryClient)
    if (tab === "my") {
      setMyPaging(startMyEventsPaging(myScope, sortMode, clock))
      void queryClient.invalidateQueries({ queryKey: ["events"], refetchType: "none" })
      if (currentMyPaging.cursor === null) void refetchMyEvents()
    } else {
      void queryClient.invalidateQueries({ queryKey: ["events"] })
    }
  }, [queryClient, tab, myScope, sortMode, clock, currentMyPaging.cursor, refetchMyEvents])

  const firstMyPage = () => setMyPaging((current) => ({ ...current, cursor: null, previous: [] }))
  const previousMyPage = () =>
    setMyPaging((current) => {
      if (current.scope !== myScope || current.previous.length === 0) return current
      return {
        ...current,
        cursor: current.previous[current.previous.length - 1] ?? null,
        previous: current.previous.slice(0, -1),
      }
    })
  const nextMyPage = () =>
    setMyPaging((current) => {
      if (current.scope !== myScope || current.cursor !== currentMyPaging.cursor || !hasNextMyPage)
        return current
      const stack = [...current.previous, current.cursor]
      // Every step adds one cursor, so at most one non-null cursor is over the cap: drop
      // the history up to and including the oldest one (a leading first-page null goes too).
      const overCap = stack.filter((cursor) => cursor !== null).length > 19
      const previous = overCap
        ? stack.slice(stack.findIndex((cursor) => cursor !== null) + 1)
        : stack
      return { ...current, cursor: nextMyCursor, previous }
    })

  /* ── Derived flags ── */
  const canFetchMore = tab !== "my" && Boolean(hasNextPage)
  const eventsTotal = resolveEventsTotal({
    tab,
    narrowsClientSide: activeCategory !== "all" || Boolean(dateRange) || sortMode === "upcoming",
    visibleCount: filteredEvents.length,
    serverTotal: eventsListTotal,
    isComplete: !listIsPending && !hasNextPage && !eventsListError,
  })

  return (
    <div className="events-theme relative w-full text-text-primary py-6 sm:py-8 md:py-10 px-4 sm:px-6 md:px-10 lg:px-14 overflow-x-clip">
      <div className="relative z-[1]">
        <EventsHeader
          onAddClick={() => setCreateOpen(true)}
          isAdmin={isAdmin}
          eventsCount={tab === "my" ? undefined : filteredEvents.length}
          eventsTotal={eventsTotal}
          searchQuery={searchQuery}
          onSearchChange={setSearchQuery}
          activeCategory={activeCategory}
          onCategoryChange={setActiveCategory}
          sortMode={sortMode}
          onSortChange={setSortMode}
          tab={tab}
          onTabChange={setTab}
          dateRange={dateRange}
          onDateRangeChange={setDateRange}
          locationFilter={locationFilter}
          onLocationChange={(v: string) => handleURLChange("loc", v)}
        />

        <div ref={listContainerRef} style={{ minHeight: listMinHeight }}>
          <EventsList
            eventsList={filteredEvents}
            isInitialLoading={isInitialLoading}
            queryError={queryError}
            isFetching={isFetching}
            isFetchingNextPage={tab === "my" ? false : isFetchingNextPage}
            hasNextPage={canFetchMore}
            fetchNextPage={fetchNextPage}
            refreshEvents={refreshEvents}
            onRetry={tab === "my" ? () => void refetchMyEvents() : undefined}
            onAddClick={() => setCreateOpen(true)}
            isAdmin={isAdmin}
            isOnline={isOnline}
            tab={tab}
            onTabChange={setTab}
            activeKeyboardIndex={activeIndex}
            registerCardRef={registerRef}
            filterUnavailable={filterUnavailable}
            onResetFilters={resetFilters}
            hasActiveFilters={Boolean(
              (tab !== "my" && (searchQuery || locationFilter)) ||
              activeCategory !== "all" ||
              dateRange ||
              sortMode === "upcoming"
            )}
            myPagination={
              tab === "my"
                ? {
                    atFirst: currentMyPaging.cursor === null,
                    hasPrevious: currentMyPaging.previous.length > 0,
                    hasNext: hasNextMyPage,
                    onFirst: firstMyPage,
                    onPrevious: previousMyPage,
                    onNext: nextMyPage,
                  }
                : undefined
            }
          />
        </div>

        <EventFormDialog
          key={adminOwner}
          open={createOpen}
          onClose={() => setCreateOpen(false)}
          onSuccess={refreshEvents}
          language={language as "ru" | "en"}
        />

        <EventsShortcutsOverlay />
      </div>
    </div>
  )
}
