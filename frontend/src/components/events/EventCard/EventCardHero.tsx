/**
 * EventCardHero — image section with shimmer, date badge,
 * LIVE indicator, view transition morph support.
 * Pattern source: components/news/NewsCardHero.tsx
 */

import { memo, useRef, useState, useSyncExternalStore } from "react"
import SmartImage from "@/components/media/SmartImage"
import { useIsomorphicLayoutEffect } from "@/hooks/useIsomorphicLayoutEffect"
import { useOnlineStatus } from "@/hooks/useOnlineStatus"
import { cn } from "@/utils/cn"
import { formatCampusDate } from "@/utils/campusTimezone"
import { formatRelativeTime } from "@/utils/date"
import { useCampusTimezone } from "@/contexts/CampusTimezoneContext"
import { getEventsHeroId, clearEventsHeroId } from "@/utils/eventsTransition"
import { Calendar, Cloud, CalendarDays } from "lucide-react"
import { useTranslation } from "react-i18next"

interface EventCardHeroProps {
  id?: string
  imageUrl?: string
  title?: string
  startsAt: string
  endsAt?: string
  /** "live" | "soon" | "none" — computed by parent */
  timeStatus?: "live" | "soon" | "none"
  /** Set by parent on pointerdown for forward view-transition morphing */
  transitioning?: boolean
  /** First card in grid — promotes hero image to LCP candidate */
  priority?: boolean
}

/**
 * The first card's image is the LCP candidate, so it loads eagerly. An eager
 * image is requested as soon as React creates the <img>, which is while it
 * renders, before the commit. At the commit React assigns `img.src` again, and
 * when the service worker takes the page over in between (its first activation
 * claims the open pages), the browser treats that assignment as a new load: it
 * cancels the first request (net::ERR_ABORTED) and sends the same one through
 * the worker. The card starts lazy, so React's assignments find nothing in
 * flight, and is promoted to eager and high priority once it is committed.
 */
function useEagerAfterCommit(priority: boolean | undefined) {
  const [committed, setCommitted] = useState(false)
  useIsomorphicLayoutEffect(() => {
    setCommitted(Boolean(priority))
  }, [priority])
  return priority && committed
    ? { loading: "eager" as const, fetchPriority: "high" as const }
    : undefined
}

const subscribeToHydration = () => () => undefined
const getClientSnapshot = () => true
const getServerSnapshot = () => false

const EventCardHero = ({
  id,
  imageUrl,
  title,
  startsAt,
  endsAt: _endsAt,
  timeStatus,
  transitioning,
  priority,
}: EventCardHeroProps) => {
  const { t, i18n } = useTranslation(["events", "common"])
  const timeZone = useCampusTimezone()
  const isOnline = useOnlineStatus()
  const isClient = useSyncExternalStore(subscribeToHydration, getClientSnapshot, getServerSnapshot)
  const [loadedSource, setLoadedSource] = useState<string | null>(null)
  const containerRef = useRef<HTMLDivElement>(null)
  const eagerProps = useEagerAfterCommit(priority)

  const src = imageUrl || ""
  const ready = !src || loadedSource === src

  /* ── Back-nav view transition: set VT name via DOM ref in layout phase ──
     Same pattern as NewsCardHero — useIsomorphicLayoutEffect fires synchronously
     after DOM commit on the client without emitting SSR warnings. */
  useIsomorphicLayoutEffect(() => {
    if (!id) return
    const el = containerRef.current!
    const heroId = getEventsHeroId()
    if (heroId !== id) return

    el.style.viewTransitionName = "events-hero"
    clearEventsHeroId()

    const cleanup = setTimeout(() => {
      el.style.removeProperty("view-transition-name")
    }, 0)
    return () => {
      clearTimeout(cleanup)
      el.style.removeProperty("view-transition-name")
    }
  }, [id])

  const onLoad = () => setLoadedSource(src)

  /* ── Date formatting ── */
  const locale = i18n.language === "ru" ? "ru-RU" : "en-US"
  const dateLabel =
    startsAt && timeZone
      ? formatCampusDate(
          startsAt,
          {
            day: "numeric",
            month: "short",
            hour: "2-digit",
            minute: "2-digit",
            hour12: false,
          },
          locale,
          timeZone
        )
      : undefined
  const relativeLabel = isClient && startsAt ? formatRelativeTime(startsAt, locale) : undefined
  const timeLabel = isClient ? relativeLabel : dateLabel
  const isoDate = (() => {
    if (!startsAt) return undefined
    const parsed = new Date(startsAt)
    return Number.isNaN(parsed.getTime()) ? undefined : parsed.toISOString()
  })()

  return (
    <div
      ref={containerRef}
      className="relative h-full w-full overflow-hidden bg-surface-hover"
      style={transitioning ? { viewTransitionName: "events-hero" } : undefined}
    >
      {/* Loading shimmer — pulses only while loading. Tailwind's pulse keyframe
          sets just the 50% opacity, so a pulse left running after the image
          loaded would keep washing the photo out at up to half strength. */}
      <div
        className={cn(
          "absolute inset-0 bg-input-mix transition-opacity duration-base",
          ready
            ? "opacity-0 pointer-events-none"
            : "animate-pulse opacity-100 motion-reduce:animate-none"
        )}
        data-testid="card-hero-shimmer"
        aria-hidden="true"
      />

      {src ? (
        <SmartImage
          srcRaw={src}
          alt={title ? t("events:alt.image") : ""}
          sizes="(min-width: 75rem) 25vw, (min-width: 40rem) 33vw, 100vw"
          className="absolute inset-0 h-full w-full object-cover"
          onLoad={onLoad}
          onError={onLoad}
          // First-card LCP override, applied after the commit.
          {...eagerProps}
        />
      ) : (
        <div className="flex h-full w-full items-center justify-center">
          <div className="flex h-14 w-14 items-center justify-center rounded-xl border border-border-subtle bg-surface text-brand">
            <CalendarDays className="h-7 w-7" />
          </div>
        </div>
      )}

      {/* Badge row — bottom-left: live/soon status, relative start, offline.
          The status shares this row instead of the top-right corner, where the
          admin actions button sits on the card. The row spans the hero so its
          badges can wrap; only the badges themselves take the pointer, so the
          card's stretched title link stays clickable across the empty band. */}
      <div className="pointer-events-none absolute bottom-3 left-3 right-3 z-decor flex flex-wrap items-center gap-2 *:pointer-events-auto">
        {timeStatus === "live" && (
          <div className="flex items-center gap-1.5 rounded-full bg-error-bg px-2.5 py-1 text-xs font-medium text-error-text">
            <span className="inline-flex h-2 w-2 rounded-full bg-error-text" aria-hidden="true" />
            {t("events:card.statuses.live")}
          </div>
        )}
        {timeStatus === "soon" && (
          <div className="flex items-center gap-1 rounded-full bg-warning-bg px-2.5 py-1 text-xs font-medium text-warning-text">
            <Calendar size={10} />
            {t("events:card.statuses.soon")}
          </div>
        )}
        {isoDate && (
          <time
            dateTime={isoDate}
            title={dateLabel}
            className="rounded-full border border-border-subtle bg-surface px-3 py-1 text-xs font-medium text-text-primary"
          >
            {timeLabel}
          </time>
        )}
        {!isOnline && (
          <div className="flex items-center gap-1 rounded-full bg-warning-bg px-2 py-0.5 text-xs font-medium text-warning-text">
            <Cloud size={11} />
            <span>{t("common:statuses.cached")}</span>
          </div>
        )}
      </div>
    </div>
  )
}

export default memo(EventCardHero)
