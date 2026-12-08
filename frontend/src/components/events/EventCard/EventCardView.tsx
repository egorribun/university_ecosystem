/**
 * EventCardView — pure presentation layer for the event card.
 * Handles: hover preview, admin menu,
 * category badge, hero, content with actions, dialogs.
 * Pattern source: components/news/NewsCardView.tsx
 */

import Snackbar from "@/components/ui/Snackbar"
import { ConfirmDialog } from "@/components/ui/ConfirmDialog"
import { CardHoverPreview } from "@/components/ui/CardHoverPreview"
import { useCardHoverPreview } from "@/hooks/useCardHoverPreview"
import { useCampusDisplayTimezone } from "@/contexts/CampusTimezoneContext"
import { cn } from "@/utils/cn"
import { m } from "framer-motion"
import { Suspense, lazy, useState, useCallback } from "react"
import type { FC } from "react"
import EventCardContent from "./EventCardContent"
import EventCardHero from "./EventCardHero"
import { EventQuickView, hasEventQuickViewContent } from "../EventQuickView"
import { EventCategoryBadge } from "../EventCategoryBadge"
import type { EventCategory } from "@/features/events/categories"
import { clearEventsHeroId } from "@/utils/eventsTransition"

const EventAdminActions = lazy(() =>
  import("./EventAdminActions").then((m) => ({ default: m.EventAdminActions }))
)
const EventEditDialog = lazy(() =>
  import("@/components/events/EventEditDialog").then((m) => ({ default: m.EventEditDialog }))
)

export interface EventCardViewProps {
  id: string
  title: string
  speaker?: string
  startsAt: string
  endsAt?: string
  location?: string
  description?: string
  imageUrl?: string
  participantCount: number
  isRegistered: boolean
  isEnded: boolean
  isAdmin: boolean
  loading: boolean
  error: string
  hoveringDisabled: boolean
  timeStatus: "live" | "soon" | "none"
  category: EventCategory
  editOpen: boolean
  confirmDeleteOpen: boolean
  editData: Record<string, unknown>
  /* Edit/delete actions */
  menuAnchor: HTMLElement | null
  setMenuAnchor: (el: HTMLElement | null) => void
  menuId: string
  onEditOpen: () => void
  onEditClose: () => void
  onDeleteOpen: () => void
  onDeleteClose: () => void
  onDeleteConfirm: () => void
  onEditSave: () => void
  editDraft: Record<string, unknown>
  setEditDraft: (d: Record<string, unknown>) => void
  imageLoading: boolean
  newImage: File | null
  setNewImage: (f: File | null) => void
  previewUrl: string | null
  onErrorClose: () => void
  t: {
    deleteTitle: string
    deleteDesc: string
    confirm: string
    cancel: string
  }
  /** Forwarded to EventCardHero for LCP prioritization (Wave 113 PERF-113-01) */
  priority?: boolean
}

export const EventCardView: FC<EventCardViewProps> = ({
  id,
  title,
  speaker,
  startsAt,
  endsAt,
  location,
  description,
  imageUrl,
  participantCount,
  isRegistered,
  isEnded,
  isAdmin,
  loading,
  error,
  hoveringDisabled,
  timeStatus,
  category,
  editOpen,
  confirmDeleteOpen,
  editData: _editData,
  menuAnchor,
  setMenuAnchor,
  menuId,
  onEditOpen,
  onEditClose,
  onDeleteOpen,
  onDeleteClose,
  onDeleteConfirm,
  onEditSave,
  editDraft,
  setEditDraft,
  imageLoading,
  newImage,
  setNewImage,
  previewUrl,
  onErrorClose,
  t,
  priority,
}) => {
  /* ── Hover preview: extra event details, never while a menu, editor or dialog is open ── */
  const timeZone = useCampusDisplayTimezone()
  const preview = useCardHoverPreview({
    disabled: hoveringDisabled || editOpen || confirmDeleteOpen || menuAnchor !== null,
    hasContent: (clipped) =>
      hasEventQuickViewContent(
        { startsAt, endsAt, speaker, location, description, clipped },
        timeZone
      ),
  })

  /* ── View Transition: mark hero for morphing on navigation ── */
  const [transitioning, setTransitioning] = useState(false)
  const handlePointerDown = useCallback(() => {
    if (!hoveringDisabled) {
      clearEventsHeroId()
      setTransitioning(true)
    }
  }, [hoveringDisabled])
  const handleTransitionReset = () => setTransitioning(false)

  return (
    <>
      <m.article
        {...preview.cardProps}
        onMouseLeave={handleTransitionReset}
        onPointerDown={handlePointerDown}
        className={cn(
          "events-card-container relative h-full overflow-hidden rounded-xl border border-border-subtle bg-surface text-text-primary shadow-xs group outline-none transition-colors duration-fast",
          // The title link is the card's keyboard stop; its own ring would be
          // clipped by the clamped heading, so the whole card shows the focus.
          "has-[a:focus-visible]:shadow-focus",
          hoveringDisabled ? "cursor-default" : "cursor-pointer hover:border-border-strong"
        )}
        data-testid="event-card"
      >
        {/* Admin menu */}
        {isAdmin && (
          <div className="absolute right-3 top-3 z-surface">
            <Suspense fallback={null}>
              <EventAdminActions
                menuAnchor={menuAnchor}
                setMenuAnchor={setMenuAnchor}
                onEdit={onEditOpen}
                onDelete={onDeleteOpen}
                menuId={menuId}
                disabled={loading}
              />
            </Suspense>
          </div>
        )}

        {/* Category badge — top-left */}
        <div className="absolute left-3 top-3 z-surface">
          <EventCategoryBadge category={category} size="sm" />
        </div>

        {/* Hero image */}
        <div className="relative shrink-0 overflow-hidden h-48 sm:h-52">
          <EventCardHero
            id={id}
            imageUrl={imageUrl}
            title={title}
            startsAt={startsAt}
            endsAt={endsAt}
            timeStatus={timeStatus}
            transitioning={transitioning}
            priority={priority}
          />
        </div>

        {/* Content — title link's before:absolute reaches <article> for full-card click */}
        <div className="flex flex-1 flex-col">
          <EventCardContent
            id={id}
            title={title}
            speaker={speaker}
            startsAt={startsAt}
            endsAt={endsAt}
            location={location}
            description={description}
            participantCount={participantCount}
            isRegistered={isRegistered}
            isEnded={isEnded}
            hoveringDisabled={hoveringDisabled}
            previewTrigger={preview.triggerProps}
          />
        </div>

        {/* Dialogs */}
        {isAdmin && editOpen && (
          <Suspense fallback={null}>
            <EventEditDialog
              open={editOpen}
              onClose={onEditClose}
              draft={editDraft}
              setDraft={setEditDraft}
              onSave={onEditSave}
              loading={loading}
              imageLoading={imageLoading}
              dateError={false}
              normalizedTitle={
                typeof editDraft.title === "string" || typeof editDraft.title_en === "string"
                  ? (typeof editDraft.title_en === "string" ? editDraft.title_en.trim() : "") ||
                    (typeof editDraft.title === "string" ? editDraft.title.trim() : "")
                  : title
              }
              normalizedLocation={
                typeof editDraft.location === "string" || typeof editDraft.location_en === "string"
                  ? (typeof editDraft.location_en === "string"
                      ? editDraft.location_en.trim()
                      : "") ||
                    (typeof editDraft.location === "string" ? editDraft.location.trim() : "")
                  : location || ""
              }
              newImage={newImage}
              setNewImage={setNewImage}
              previewUrl={previewUrl}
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
        <EventQuickView
          startsAt={startsAt}
          endsAt={endsAt}
          speaker={speaker}
          location={location}
          description={description}
          clipped={preview.clipped}
        />
      </CardHoverPreview>
    </>
  )
}
