import { useRef, useEffect, useCallback, type CSSProperties } from "react"
import { Newspaper as ArticleIcon } from "lucide-react"
import { useTranslation } from "react-i18next"
import NewsCard from "@/components/news/NewsCard"
import { NewsCardSkeleton } from "@/components/ui/NewsCardSkeleton"
import { RefetchBar } from "@/components/ui/RefetchBar"
import { OfflineFallback } from "@/components/feedback/OfflineFallback"
import { Button } from "@/components/ui/Button"
import { EmptyState } from "@/components/ui/EmptyState"
import { type NewsItem as News } from "@/api/news"
import { FeatureErrorBoundary } from "@/components/error"
import { cn } from "@/utils/cn"

interface NewsListProps {
  newsList: News[]
  isInitialLoading: boolean
  isError?: boolean
  isFetching: boolean
  isFetchingNextPage: boolean
  hasNextPage: boolean
  fetchNextPage: () => void
  refreshNews: () => void
  onAddClick: () => void
  isAdmin: boolean
  isOnline: boolean
  activeKeyboardIndex?: number
  registerCardRef?: (index: number, el: HTMLElement | null) => void
  /** Why the list is empty, when it is not simply that there is no news yet. */
  emptyReason?: "filtered" | "saved" | undefined
  /** Clears the search and the category; an empty narrowed list offers it. */
  onResetFilters?: () => void
}

const SKELETON_COUNT = 6
const NEXT_PAGE_SKELETON_COUNT = 3

export const NewsList = ({
  newsList,
  isInitialLoading,
  isError = false,
  isFetching,
  isFetchingNextPage,
  hasNextPage,
  fetchNextPage,
  refreshNews,
  onAddClick,
  isAdmin,
  isOnline,
  activeKeyboardIndex = -1,
  registerCardRef,
  emptyReason,
  onResetFilters,
}: NewsListProps) => {
  const { t } = useTranslation(["news", "common", "schedule"])
  const showEmptyState =
    !isInitialLoading && !isFetchingNextPage && !hasNextPage && newsList.length === 0

  /* ── Infinite scroll ── */
  const sentinelRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const sentinel = sentinelRef.current
    if (!sentinel || !hasNextPage || isFetchingNextPage || isError) return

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
  }, [hasNextPage, isFetchingNextPage, isError, fetchNextPage])

  const handleRetry = useCallback(() => refreshNews(), [refreshNews])

  /* ── Loading skeleton ── */
  if (isInitialLoading) {
    return (
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4 sm:gap-5">
        {Array.from({ length: SKELETON_COUNT }).map((_, i) => (
          <div key={`skel-${i}`}>
            <NewsCardSkeleton />
          </div>
        ))}
      </div>
    )
  }

  /* ── Failed load ── */
  if (isError && newsList.length === 0) {
    if (!isOnline) return <OfflineFallback onRetry={handleRetry} />

    return (
      <div className="w-full flex justify-center py-20">
        <div role="alert" className="flex max-w-md flex-col items-center gap-4 px-4 text-center">
          <p className="text-lg font-semibold text-(--error-text)">
            {t("news:states.listLoadError")}
          </p>
          <Button variant="outline" onClick={handleRetry}>
            {t("common:statuses.tryAgain")}
          </Button>
        </div>
      </div>
    )
  }

  /* ── Empty state ── */
  if (showEmptyState) {
    const resetButton =
      emptyReason && onResetFilters ? (
        <Button
          variant="outline"
          size="sm"
          onClick={() => {
            // The button leaves with the empty state: focus goes to "all".
            document.getElementById("news-filter-all")?.focus({ preventScroll: true })
            onResetFilters()
          }}
        >
          {t("schedule:empty.resetFilters")}
        </Button>
      ) : undefined
    const addButton = isAdmin ? (
      <Button
        id="news-empty-add-btn"
        variant="outline"
        size="lg"
        onClick={onAddClick}
        className="px-6"
      >
        {t("news:actions.add")}
      </Button>
    ) : undefined

    return (
      <div className="w-full flex justify-center py-20">
        {!isOnline ? (
          <OfflineFallback onRetry={handleRetry} />
        ) : (
          <EmptyState
            icon={<ArticleIcon className="h-8 w-8" />}
            title={
              emptyReason === "filtered"
                ? t("news:states.emptyFiltered")
                : emptyReason === "saved"
                  ? t("news:states.emptySaved")
                  : t("news:states.empty")
            }
            description={
              emptyReason === "filtered"
                ? t("news:states.emptyFilteredHint")
                : emptyReason === "saved"
                  ? t("news:states.emptySavedHint")
                  : t("news:states.checkLater")
            }
            action={
              resetButton ? (
                <div className="flex flex-wrap items-center justify-center gap-2">
                  {resetButton}
                  {addButton}
                </div>
              ) : (
                addButton
              )
            }
          />
        )}
      </div>
    )
  }

  /* ── Card grid ── */
  // The initial load returned above, so a fetch here is a refresh or a next page.
  const showRefetchBar = isFetching && !isFetchingNextPage

  return (
    <section aria-label={t("news:pageTitle")}>
      {isError && (
        <div
          role="alert"
          className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-(--error-border) bg-error-bg/[calc(var(--opacity-subtle)*100%)] px-4 py-3"
        >
          <p className="text-sm text-(--error-text)">{t("news:states.listLoadError")}</p>
          <Button variant="outline" size="sm" onClick={handleRetry}>
            {t("common:statuses.tryAgain")}
          </Button>
        </div>
      )}
      {/* Refetch indicator — thin bar during background refresh */}
      {showRefetchBar && <RefetchBar />}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4 sm:gap-5">
        {/* Mirrors Events pattern: plain <div>
            wrappers with css-stagger-item + --stagger-index CSS custom
            property (@starting-style-driven entrance) instead of
            AnimatePresence + motion.div per card. Phase 0 chrome-devtools
            traces on /news showed the Framer Motion settle timeout
            contributed ~800-1500 ms of LCP delay on mobile 4x CPU + Slow 4G.
            News list has no sort/filter reorder UX, so the Framer `layout`
            prop FLIP behavior was unused. Admin-delete exit animation is
            lost (minor UX regression — Events already shipped this with
            zero complaints). Bookmark toggle lives in NewsCardContent,
            unaffected by list-level wrapper change. `priority` prop
            threading to first-card SmartImage is
            preserved — plain <div> doesn't interfere with child props. */}
        {newsList.map((news, index) => (
          <div
            key={news.id}
            ref={(el) => registerCardRef?.(index, el)}
            style={{ "--stagger-index": Math.min(index, 12) } as CSSProperties}
            className={cn(
              "css-stagger-item",
              activeKeyboardIndex === index && "ring-2 ring-brand rounded-xl"
            )}
          >
            <FeatureErrorBoundary>
              <NewsCard
                {...news}
                image_url={news.image_url ?? undefined}
                onChange={handleRetry}
                priority={index === 0}
              />
            </FeatureErrorBoundary>
          </div>
        ))}

        {/* Next-page loading skeletons */}
        {isFetchingNextPage &&
          Array.from({ length: NEXT_PAGE_SKELETON_COUNT }).map((_, i) => (
            <div key={`next-skel-${i}`}>
              <NewsCardSkeleton />
            </div>
          ))}
      </div>

      {/* Infinite scroll sentinel */}
      {hasNextPage && <div ref={sentinelRef} className="h-1" aria-hidden="true" />}
    </section>
  )
}
