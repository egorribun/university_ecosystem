/**
 * EventDetail — full-page orchestrator for event detail view.
 * Uses TanStack Query, view transition morph, reading progress bar,
 * structured sections, related events, prev/next navigation.
 *
 * Pattern source: pages/NewsDetail.tsx
 */

import { lazy, Suspense, useState, useEffect, useCallback, useRef } from "react"
import { useParams, useNavigate, useRouter } from "@tanstack/react-router"
import { Info as InfoIcon, ArrowLeft as ArrowBackIcon } from "lucide-react"
import { isAxiosError } from "axios"
import "@/styles/tokens/events.css"
import { useAuth } from "@/contexts/AuthContext"
import { useTranslation } from "react-i18next"
import { Button } from "@/components/ui/Button"
import { ConfirmDialog } from "@/components/ui/ConfirmDialog"
import Snackbar from "@/components/ui/Snackbar"
import { SEO } from "@/components/ui/SEO"
import { useEventDetailQuery, useEventNavigation } from "@/api/hooks/events"
import { useSwipe } from "@/hooks/useSwipe"
import { useRelatedEvents } from "@/hooks/useRelatedEvents"
import { useEventRegistration } from "@/hooks/useEventRegistration"
import { useMinuteClock } from "@/hooks/useMinuteClock"
import { inferEventCategory } from "@/features/events/categories"
import { setEventsHeroId } from "@/utils/eventsTransition"
import type { ResolvedLang } from "@/ssrTheme"
import { useIsRestoring, useQueryClient } from "@tanstack/react-query"
import api from "@/api/client"
import { logError } from "@/app/logger"

// Presentational components
import { EventDetailHeader } from "@/components/events/EventDetailHeader"
import { EventDetailHero } from "@/components/events/EventDetailHero"
import { EventDetailBody } from "@/components/events/EventDetailBody"
import { EventDetailNavigation } from "@/components/events/EventDetailNavigation"
import { RelatedEvents } from "@/components/events/RelatedEvents"
import { EventDetailSkeleton } from "@/components/events/EventDetailSkeleton"
import { EventDetailEditDialog } from "@/components/events/EventDetailEditDialog"
import { canManageEvent } from "@/features/events/permissions"
import { invalidateDashboardEvents } from "@/hooks/useDashboardEvents"

// The ticket and its QR renderer load only when an attendee opens them.
const EventTicketDialog = lazy(() =>
  import("@/components/events/EventTicketDialog").then((m) => ({ default: m.EventTicketDialog }))
)

export default function EventDetail() {
  const { id } = useParams({ strict: false }) as { id: string }
  return <EventDetailContent key={id} id={id} />
}

function EventDetailContent({ id }: { id: string }) {
  const navigate = useNavigate()
  const router = useRouter()
  const { user } = useAuth()
  const queryClient = useQueryClient()
  const isRestoring = useIsRestoring()
  const { t, i18n } = useTranslation(["events", "common"])
  const language: ResolvedLang = i18n.language?.startsWith("en") ? "en" : "ru"

  /* ── Data fetching ── */
  const { data: event, isLoading, isPending, error } = useEventDetailQuery(id, language)
  const { prevId, nextId, prevTitle, nextTitle } = useEventNavigation(id)

  /* ── Swipe gesture for prev/next navigation ── */
  const swipeHandlers = useSwipe({
    onSwipeLeft: () => {
      if (nextId) navigate({ to: "/events/$id", params: { id: nextId } })
    },
    onSwipeRight: () => {
      if (prevId) navigate({ to: "/events/$id", params: { id: prevId } })
    },
    threshold: 48,
    timeout: 500,
  })
  const category = inferEventCategory(event?.event_type ?? event?.event_type_en)
  const relatedEvents = useRelatedEvents(id, category)

  /* ── Registration ── */
  const registration = useEventRegistration({
    eventId: id,
    user: user ?? null,
    initialRegistered: event?.is_registered ?? undefined,
    initialParticipantCount: event?.participant_count ?? 0,
    initialQrToken: event?.my_qr_token ?? undefined,
    qrStorage: "memory",
  })

  /* ── Registration window ──
     The backend closes registration once the event is inactive or its end has
     passed (`registration_closed`), and the event card already shows such an
     event as ended. Match both rules here instead of offering a Register
     button that can only fail; the minute clock moves the page past the end. */
  const clock = useMinuteClock()
  const endsAtMs = event?.ends_at ? new Date(event.ends_at).getTime() : Number.NaN
  const registrationClosed = !event?.is_active || (!Number.isNaN(endsAtMs) && endsAtMs <= clock)

  /* ── View transition: set hero ID for back-nav morph ── */
  useEffect(() => {
    if (id) setEventsHeroId(id)
  }, [id])

  /* ── Local state ── */
  const [snackbar, setSnackbar] = useState("")
  const [editOpen, setEditOpen] = useState(false)
  const [ticketOpen, setTicketOpen] = useState(false)
  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false)
  const [deleting, setDeleting] = useState(false)

  const isAdmin = user?.role === "admin" || user?.role === "teacher"
  const canManage = canManageEvent(user, event?.created_by)

  const refreshEvent = useCallback(async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ["events", "detail", id] }),
      queryClient.invalidateQueries({ queryKey: ["events", "list"] }),
    ])
  }, [queryClient, id])

  /* ── Firefox fallback: JS-driven reading progress bar ── */
  const progressRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (
      typeof CSS !== "undefined" &&
      typeof CSS.supports === "function" &&
      CSS.supports("animation-timeline", "scroll()")
    ) {
      return
    }
    let ticking = false
    let pendingFrame: number | null = null
    const onScroll = () => {
      if (ticking) return
      ticking = true
      pendingFrame = requestAnimationFrame(() => {
        pendingFrame = null
        if (progressRef.current) {
          const max = document.documentElement.scrollHeight - window.innerHeight
          const pct = max > 0 ? Math.min(window.scrollY / max, 1) : 0
          progressRef.current.style.transform = `scaleX(${pct})`
        }
        ticking = false
      })
    }
    window.addEventListener("scroll", onScroll, { passive: true })
    return () => {
      window.removeEventListener("scroll", onScroll)
      if (pendingFrame !== null) cancelAnimationFrame(pendingFrame)
    }
  }, [])

  /* ── Actions ── */
  const handleBack = () => {
    if (router.history.canGoBack()) router.history.back()
    else navigate({ to: "/events" })
  }

  const handleShare = useCallback(async () => {
    const hasNativeShare = typeof navigator.share === "function"
    try {
      if (hasNativeShare) {
        await navigator.share({
          title: event?.title ?? "",
          url: window.location.href,
        })
      } else {
        await navigator.clipboard.writeText(window.location.href)
        setSnackbar(t("events:detail.messages.linkCopied"))
      }
    } catch (error) {
      if (hasNativeShare && error instanceof DOMException && error.name === "AbortError") return
      setSnackbar(t("events:detail.messages.shareFailed"))
    }
  }, [event?.title, t])

  const handleDelete = useCallback(async () => {
    setDeleting(true)
    try {
      await api.delete(`/events/${id}`)
      void queryClient.invalidateQueries({ queryKey: ["events"] })
      void invalidateDashboardEvents(queryClient)
      navigate({ to: "/events" })
    } catch (err) {
      logError("[EventDetail] Delete failed:", err)
      setSnackbar(t("events:card.messages.deleteFailure"))
    } finally {
      setDeleting(false)
      setConfirmDeleteOpen(false)
    }
  }, [id, queryClient, navigate, t])

  /* ── Loading state ── */
  // Restoring keeps an uncached query pending but idle. Match the server's
  // loading skeleton until the browser has finished restoring its cache.
  if (isLoading || (isRestoring && isPending && !!id)) {
    return (
      <>
        <SEO title={t("events:pageTitle")} description={t("events:pageDescription")} />
        <EventDetailSkeleton />
      </>
    )
  }

  /* ── Error / not found state ── */
  if (error || !event) {
    const isNotFound = isAxiosError(error) && error.response?.status === 404

    return (
      <>
        <SEO title={t("events:pageTitle")} description={t("events:pageDescription")} />
        <div className="events-theme relative min-h-[60vh] flex items-center justify-center px-4">
          <div className="relative z-[1] rounded-xl border border-border-subtle bg-surface shadow-xs p-8 sm:p-10 max-w-[28rem] text-center space-y-4">
            <div
              className="mb-2 inline-flex h-16 w-16 items-center justify-center rounded-full bg-surface-hover text-text-secondary"
              aria-hidden="true"
            >
              <InfoIcon size={32} />
            </div>
            <p className="text-lg font-semibold text-text-primary">
              {isNotFound
                ? t("events:detail.messages.notFound")
                : t("events:detail.messages.loadFailed")}
            </p>
            <Button variant="outline" onClick={() => navigate({ to: "/events" })}>
              {t("common:buttons.back")}
            </Button>
          </div>
        </div>
      </>
    )
  }

  /* ── Render ── */
  return (
    <>
      {/* Reading progress — CSS scroll-driven animation (JS fallback for Firefox) */}
      <div ref={progressRef} className="events-reading-progress" aria-hidden="true" />

      <div
        // The swipe handlers carry the pan-y touch-action the gesture needs.
        className="events-theme relative min-h-screen overflow-clip"
        {...swipeHandlers}
      >
        {/* Content */}
        <div className="relative z-[1] px-4 sm:px-6 md:px-10 lg:px-14 pb-20 pt-6 sm:pt-8">
          <SEO
            title={event.title ?? ""}
            description={(event.description ?? "").replace(/\s+/g, " ").trim().slice(0, 160)}
            image={event.image_url ?? undefined}
          />

          <Button
            onClick={handleBack}
            leadingIcon={<ArrowBackIcon size={18} />}
            variant="outline"
            className="mb-6"
          >
            {t("common:buttons.back")}
          </Button>

          <article className="max-w-4xl 2xl:max-w-5xl space-y-8">
            {/* Header — title, meta, actions */}
            <EventDetailHeader
              title={event.title ?? ""}
              eventType={event.event_type ?? undefined}
              eventTypeEn={event.event_type_en ?? undefined}
              participantCount={registration.participantCount}
              startsAt={event.starts_at ?? undefined}
              endsAt={event.ends_at ?? undefined}
              location={event.location ?? undefined}
              speaker={event.speaker ?? undefined}
              isRegistered={registration.isRegistered}
              isEnded={registrationClosed}
              isAdmin={isAdmin}
              canManage={canManage}
              registering={registration.isLoading}
              onShare={() => void handleShare()}
              onRegister={registration.register}
              onUnregister={registration.unregister}
              onTicketOpen={() => setTicketOpen(true)}
              onEditOpen={() => setEditOpen(true)}
              onDeleteOpen={() => setConfirmDeleteOpen(true)}
            />

            {/* Hero image with view transition + lightbox */}
            {event.image_url && <EventDetailHero imageUrl={event.image_url} />}

            {/* Body — the description section (summary and long text) and files */}
            <EventDetailBody
              event={event}
              language={language}
              isAdmin={canManage}
              onRefresh={refreshEvent}
              onError={setSnackbar}
              onSuccess={setSnackbar}
            />

            {/* Related events */}
            <RelatedEvents items={relatedEvents} />

            {/* Prev/Next navigation */}
            <EventDetailNavigation
              prevId={prevId}
              nextId={nextId}
              prevTitle={prevTitle}
              nextTitle={nextTitle}
            />
          </article>
        </div>
      </div>

      {/* Edit dialog (wired to editOpen state set by header's onEditOpen) */}
      {canManage && (
        <EventDetailEditDialog
          open={editOpen}
          onClose={() => setEditOpen(false)}
          event={event}
          onSuccess={(msg) => setSnackbar(msg)}
          onError={(msg) => setSnackbar(msg)}
        />
      )}

      {/* Attendee check-in ticket (QR + manual code), loaded on demand */}
      {ticketOpen && registration.isRegistered && !isAdmin && (
        <Suspense fallback={null}>
          <EventTicketDialog
            open
            onClose={() => setTicketOpen(false)}
            eventId={id}
            eventTitle={event.title ?? ""}
          />
        </Suspense>
      )}

      {/* Delete confirmation */}
      <ConfirmDialog
        open={confirmDeleteOpen}
        title={t("events:card.dialogs.delete.title")}
        message={t("events:card.dialogs.delete.description")}
        confirmText={t("common:buttons.delete")}
        cancelText={t("common:buttons.cancel")}
        variant="danger"
        onConfirm={() => void handleDelete()}
        onCancel={() => setConfirmDeleteOpen(false)}
        isLoading={deleting}
      />

      {/* Snackbar */}
      <Snackbar open={!!snackbar} message={snackbar} onClose={() => setSnackbar("")} />
    </>
  )
}
