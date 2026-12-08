import Snackbar from "@/components/ui/Snackbar"
import { ConfirmDialog } from "@/components/ui/ConfirmDialog"
import { CardHoverPreview } from "@/components/ui/CardHoverPreview"
import { useCardHoverPreview } from "@/hooks/useCardHoverPreview"
import { useCampusDisplayTimezone } from "@/contexts/CampusTimezoneContext"
import { cn } from "@/utils/cn"
import { m } from "framer-motion"
import { FC, Suspense, lazy, useState, useCallback } from "react"
import NewsCardContent from "./NewsCardContent"
import NewsCardHero from "./NewsCardHero"
import { NewsQuickView, hasNewsQuickViewContent } from "./NewsQuickView"
import { NewsCategoryBadge } from "./NewsCategoryBadge"
import type { NewsCategory } from "@/features/news/categories"
import { clearNewsHeroId } from "@/utils/newsTransition"

const NewsCardActions = lazy(() =>
  import("./NewsCardActions").then((m) => ({ default: m.NewsCardActions }))
)
const NewsCardEditDialog = lazy(() =>
  import("./NewsCardEditDialog").then((m) => ({ default: m.NewsCardEditDialog }))
)

export interface NewsCardViewProps {
  id: string
  /** Immutable article target for an open edit session; defaults to this card. */
  editTargetId?: string
  title: string
  created_at: string
  image_url?: string
  previewText: string
  isLiked: boolean
  likesCount: number
  commentsCount: number
  isBookmarked: boolean
  isAdmin: boolean
  loading: boolean
  error: string
  hoveringDisabled: boolean
  readingTime: number | null
  category: NewsCategory
  editOpen: boolean
  confirmDeleteOpen: boolean
  editData: {
    title: string
    content: string
    title_en: string
    content_en: string
    image_url: string
  }
  onToggleLike: () => void
  onToggleBookmark: () => void
  onEditOpen: () => void
  onEditClose: () => void
  onDeleteOpen: () => void
  onDeleteClose: () => void
  onDeleteConfirm: () => void
  onEditSuccess: () => void
  onErrorClose: () => void
  t: {
    deleteTitle: string
    deleteDesc: string
    confirm: string
    cancel: string
  }
  /** Forwarded to NewsCardHero for LCP prioritization (Wave 113 PERF-113-01) */
  priority?: boolean
}

export const NewsCardView: FC<NewsCardViewProps> = ({
  id,
  editTargetId,
  title,
  created_at,
  image_url,
  previewText,
  isLiked,
  likesCount,
  commentsCount,
  isBookmarked,
  isAdmin,
  loading,
  error,
  hoveringDisabled,
  readingTime,
  category,
  editOpen,
  confirmDeleteOpen,
  editData,
  onToggleLike,
  onToggleBookmark,
  onEditOpen,
  onEditClose,
  onDeleteOpen,
  onDeleteClose,
  onDeleteConfirm,
  onEditSuccess,
  onErrorClose,
  t,
  priority,
}) => {
  /* ── Hover preview: extra article details, never while an editor or dialog is open ── */
  const timeZone = useCampusDisplayTimezone()
  const preview = useCardHoverPreview({
    disabled: hoveringDisabled || editOpen || confirmDeleteOpen,
    hasContent: (clipped) =>
      hasNewsQuickViewContent(
        { createdAt: created_at, lead: previewText, showLead: clipped.includes("excerpt") },
        timeZone
      ),
  })

  /* ── View Transition: mark hero for morphing on navigation ── */
  const [transitioning, setTransitioning] = useState(false)
  const handlePointerDown = useCallback(() => {
    if (!hoveringDisabled) {
      clearNewsHeroId() // Prevent duplicate VT name with stale back-nav ID
      setTransitioning(true)
    }
  }, [hoveringDisabled])
  // Reset if user cancels (e.g., right-click, drag, pointerleave without click)
  const handleTransitionReset = useCallback(() => setTransitioning(false), [])

  return (
    <>
      <m.article
        {...preview.cardProps}
        onMouseLeave={handleTransitionReset}
        onPointerDown={handlePointerDown}
        className={cn(
          "news-card-container group relative flex h-full flex-col overflow-hidden rounded-xl border border-border-subtle bg-surface text-text-primary shadow-xs outline-none transition-colors duration-fast",
          // The title link is the card's keyboard stop; its own ring would be
          // clipped by the clamped heading, so the whole card shows the focus.
          "has-[a:focus-visible]:shadow-focus",
          hoveringDisabled ? "cursor-default" : "cursor-pointer hover:border-border-strong"
        )}
        data-testid="news-card"
      >
        {/* Admin menu */}
        {isAdmin && (
          <div className="absolute right-3 top-3 z-surface">
            <Suspense fallback={null}>
              <NewsCardActions
                id={id}
                onEdit={onEditOpen}
                onDelete={onDeleteOpen}
                isDisabled={loading}
              />
            </Suspense>
          </div>
        )}

        {/* Category badge — top-left */}
        <div className="absolute left-3 top-3 z-surface">
          <NewsCategoryBadge category={category} size="sm" />
        </div>

        {/* Image */}
        <div className="relative shrink-0 overflow-hidden h-48 sm:h-52">
          <NewsCardHero
            id={id}
            image_url={image_url}
            title={title}
            created_at={created_at}
            transitioning={transitioning}
            priority={priority}
          />
        </div>

        {/* Content — no `relative` here: Link's before:absolute before:inset-0
           must reach <article> to make the entire card clickable (FIX-57-02) */}
        <div className="flex flex-1 flex-col">
          <NewsCardContent
            id={id}
            title={title}
            preview={previewText}
            isLiked={isLiked}
            likesCount={likesCount}
            commentsCount={commentsCount}
            isBookmarked={isBookmarked}
            readingTime={readingTime}
            onToggleLike={onToggleLike}
            onToggleBookmark={onToggleBookmark}
            hoveringDisabled={hoveringDisabled}
            previewTrigger={preview.triggerProps}
          />
        </div>

        {/* Dialogs */}
        {isAdmin && editOpen && (
          <Suspense fallback={null}>
            <NewsCardEditDialog
              id={editTargetId ?? id}
              open={editOpen}
              onClose={onEditClose}
              initialData={editData}
              onSuccess={onEditSuccess}
            />
          </Suspense>
        )}

        {isAdmin && confirmDeleteOpen && (
          <ConfirmDialog
            open={confirmDeleteOpen}
            title={t.deleteTitle}
            message={t.deleteDesc}
            confirmText={t.confirm}
            cancelText={t.cancel}
            variant="danger"
            onConfirm={onDeleteConfirm}
            onCancel={onDeleteClose}
            isLoading={loading}
          />
        )}

        {Boolean(error) && <Snackbar open message={error} onClose={onErrorClose} />}
      </m.article>
      <CardHoverPreview preview={preview}>
        <NewsQuickView
          createdAt={created_at}
          lead={previewText}
          showLead={preview.clipped.includes("excerpt")}
        />
      </CardHoverPreview>
    </>
  )
}
