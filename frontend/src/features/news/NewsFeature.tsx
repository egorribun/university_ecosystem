import { useState, useCallback, useEffect, useMemo, useRef } from "react"
import { useQueryClient } from "@tanstack/react-query"
import { useAuth } from "@/contexts/AuthContext"
import { useLanguage } from "@/contexts/LanguageContext"
import { useOnlineStatus } from "@/hooks/useOnlineStatus"
import { useDebounced } from "@/hooks/useDebounced"
import { useStableListHeight } from "@/hooks/ui/useStableListHeight"
import { useBookmarks } from "@/hooks/useBookmarks"
import { useNewsKeyboardNav } from "@/hooks/useNewsKeyboardNav"
import { useURLState } from "@/hooks/useURLState"
import { useNewsListQuery } from "@/api/hooks/news"
import { resetEtagCache } from "@/api/client"
import { NewsHeader } from "./components/NewsHeader"
import { NewsList } from "./components/NewsList"
import { NewsFormDialog } from "./components/NewsFormDialog"
import { NewsShortcutsOverlay } from "./components/NewsShortcutsOverlay"
import { inferNewsCategory, type NewsCategory } from "./categories"

export type SortMode = "newest" | "popular"

type NewsCategoryFilter = NewsCategory | "all" | "saved"
type NewsURLParams = {
  q?: string
  cat?: NewsCategoryFilter
  sort?: SortMode
}

export const NewsFeature = () => {
  const { user } = useAuth()
  const { language } = useLanguage()
  const queryClient = useQueryClient()
  const isOnline = useOnlineStatus()

  const {
    news: rawNewsList,
    // Persistence restoration and unconfirmed auth pause fetching on the first
    // client render, not the initial pending state. Keep SSR skeletons until
    // data or a terminal error arrives (mirrors EventsFeature).
    isPending: isNewsQueryPending,
    isLoading: isNewsQueryLoading,
    isError: isNewsQueryError = false,
    isFetching,
    isFetchingNextPage,
    hasNextPage,
    fetchNextPage,
  } = useNewsListQuery({ language })
  const isInitialLoading = (isNewsQueryPending ?? isNewsQueryLoading) && isOnline

  const isAdmin = user?.role === "admin"
  const adminOwner = isAdmin ? (user?.id ?? null) : null
  const [addOpen, setAddOpen] = useState(false)
  const [prevAdminOwner, setPrevAdminOwner] = useState(adminOwner)
  if (prevAdminOwner !== adminOwner) {
    setPrevAdminOwner(adminOwner)
    setAddOpen(false)
  }

  // URL-synced filters — (mirror of EventsFeature convention).
  // Local-only state kept for dialog open flags and text-search debouncing
  // (debounced mirror avoids thrashing the URL on every keystroke).
  const { params, setParam, setParams } = useURLState<NewsURLParams>()
  const activeCategory: NewsCategoryFilter = params.cat ?? "all"
  const sortMode: SortMode = params.sort ?? "newest"
  const searchQuery = params.q ?? ""

  const setActiveCategory = useCallback(
    (next: NewsCategoryFilter) => setParam("cat", next === "all" ? "" : next),
    [setParam]
  )
  const setSortMode = useCallback(
    (next: SortMode) => setParam("sort", next === "newest" ? "" : next),
    [setParam]
  )
  const setSearchQuery = useCallback((next: string) => setParam("q", next), [setParam])
  // The order stays: it narrows nothing.
  const resetFilters = useCallback(() => setParams({ q: "", cat: undefined }), [setParams])

  const debouncedSearch = useDebounced(searchQuery, "search")
  const { bookmarks, bookmarkCount } = useBookmarks()

  const refreshNews = useCallback(() => {
    resetEtagCache()
    void queryClient.invalidateQueries({ queryKey: ["news"] })
  }, [queryClient])

  /* ── Filter + sort + search ── */
  const filteredNews = useMemo(() => {
    let list = rawNewsList

    if (debouncedSearch.trim()) {
      const q = debouncedSearch.trim().toLowerCase()
      list = list.filter(
        (n) =>
          n.title.toLowerCase().includes(q) ||
          n.content.toLowerCase().includes(q) ||
          (n.title_en?.toLowerCase().includes(q) ?? false) ||
          (n.content_en?.toLowerCase().includes(q) ?? false)
      )
    }

    if (activeCategory === "saved") {
      list = list.filter((n) => bookmarks.has(n.id))
    } else if (activeCategory !== "all") {
      list = list.filter((n) => inferNewsCategory(n) === activeCategory)
    }

    if (sortMode === "popular") {
      list = [...list].sort((a, b) => (b.likes_count ?? 0) - (a.likes_count ?? 0))
    }

    return list
  }, [rawNewsList, debouncedSearch, activeCategory, sortMode, bookmarks])

  const requiresCompleteDataset =
    debouncedSearch.trim().length > 0 || activeCategory !== "all" || sortMode === "popular"
  useEffect(() => {
    if (
      requiresCompleteDataset &&
      hasNextPage &&
      !isInitialLoading &&
      !isNewsQueryError &&
      !isFetchingNextPage &&
      isOnline
    ) {
      void fetchNextPage()
    }
  }, [
    fetchNextPage,
    hasNextPage,
    isFetchingNextPage,
    isInitialLoading,
    isNewsQueryError,
    isOnline,
    requiresCompleteDataset,
  ])

  // A narrower filter first shows only the loaded matches (or nothing while a
  // refetch runs); hold the list's height until it settles so the page cannot
  // jump up.
  const listContainerRef = useRef<HTMLDivElement>(null)
  const listMinHeight = useStableListHeight(
    listContainerRef,
    `${activeCategory}|${sortMode}|${debouncedSearch.trim()}`,
    isFetching || (requiresCompleteDataset && Boolean(hasNextPage))
  )

  /* ── Keyboard navigation ── */
  const { activeIndex, registerRef } = useNewsKeyboardNav(filteredNews)

  return (
    <div className="news-theme w-full text-text-primary py-6 sm:py-8 md:py-10 px-4 sm:px-6 md:px-10 lg:px-14">
      <NewsHeader
        onAddClick={() => setAddOpen(true)}
        isAdmin={isAdmin}
        newsCount={filteredNews.length}
        searchQuery={searchQuery}
        onSearchChange={setSearchQuery}
        activeCategory={activeCategory}
        onCategoryChange={setActiveCategory}
        sortMode={sortMode}
        onSortChange={setSortMode}
        bookmarkCount={bookmarkCount}
      />

      <div ref={listContainerRef} style={{ minHeight: listMinHeight }}>
        <NewsList
          newsList={filteredNews}
          isInitialLoading={isInitialLoading}
          isError={isNewsQueryError}
          isFetching={isFetching}
          isFetchingNextPage={isFetchingNextPage}
          hasNextPage={Boolean(hasNextPage)}
          fetchNextPage={fetchNextPage}
          refreshNews={refreshNews}
          onAddClick={() => setAddOpen(true)}
          isAdmin={isAdmin}
          isOnline={isOnline}
          emptyReason={
            debouncedSearch.trim() || (activeCategory !== "all" && activeCategory !== "saved")
              ? "filtered"
              : activeCategory === "saved"
                ? "saved"
                : undefined
          }
          activeKeyboardIndex={activeIndex}
          registerCardRef={registerRef}
          onResetFilters={resetFilters}
        />
      </div>

      {isAdmin && (
        <NewsFormDialog key={adminOwner} open={addOpen} onClose={() => setAddOpen(false)} />
      )}

      <NewsShortcutsOverlay />
    </div>
  )
}
