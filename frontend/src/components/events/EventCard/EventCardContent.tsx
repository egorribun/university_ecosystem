/**
 * EventCardContent — text content section of the event card.
 * Contains: title (as Link, the card's keyboard stop and hover-preview
 * trigger), speaker, date range, location, description preview,
 * participant count, register CTA.
 * Pattern source: components/news/NewsCardContent.tsx
 */

import { memo } from "react"
import { Link } from "@tanstack/react-router"
import { Calendar, MapPin, Users, Mic2 } from "lucide-react"
import { useTranslation } from "react-i18next"
import { formatCampusDate } from "@/utils/campusTimezone"
import { useCampusTimezone } from "@/contexts/CampusTimezoneContext"
import { cn } from "@/utils/cn"
import type { CardPreviewTrigger } from "@/hooks/useCardHoverPreview"

interface EventCardContentProps {
  id: string
  title: string
  speaker?: string
  startsAt: string
  endsAt?: string
  location?: string
  description?: string
  participantCount: number
  isRegistered: boolean
  isEnded: boolean
  /** Disable hover effects when edit dialog open */
  hoveringDisabled?: boolean
  /** Hover-preview trigger: the title link covers the card and opens the preview. */
  previewTrigger?: CardPreviewTrigger
}

const EventCardContent = ({
  id,
  title,
  speaker,
  startsAt,
  endsAt,
  location,
  description,
  participantCount,
  isRegistered,
  isEnded,
  hoveringDisabled,
  previewTrigger,
}: EventCardContentProps) => {
  const { t, i18n } = useTranslation(["events"])
  const timeZone = useCampusTimezone()
  const formatShortDate = (value: string) =>
    formatCampusDate(
      value,
      {
        day: "numeric",
        month: "short",
        hour: "2-digit",
        minute: "2-digit",
        hour12: false,
      },
      i18n.language === "ru" ? "ru-RU" : "en-US",
      timeZone
    )

  return (
    <div className="flex flex-1 flex-col gap-2.5 p-4 pt-3">
      {/* Title — Link covers entire card via before:absolute */}
      <h3
        id={`event-title-${id}`}
        className="events-card-title font-semibold text-text-primary leading-snug line-clamp-2"
      >
        <Link
          ref={previewTrigger?.ref}
          {...previewTrigger?.props}
          to="/events/$id"
          params={{ id }}
          className={cn(
            "before:absolute before:inset-0 outline-none focus-visible:ring-2 focus-visible:ring-brand/[calc(var(--opacity-medium)*100%)] focus-visible:ring-offset-2",
            !hoveringDisabled && "group-hover:text-brand transition-colors duration-fast"
          )}
        >
          {title}
        </Link>
      </h3>

      {/* Speaker */}
      {speaker && (
        <div className="flex items-center gap-1.5 text-xs text-(--text-secondary)">
          <Mic2 size={12} className="shrink-0" />
          <span data-card-clip="speaker" className="truncate">
            {speaker}
          </span>
        </div>
      )}

      {/* Date range */}
      {timeZone && (
        <div className="flex items-center gap-1.5 text-xs text-(--text-secondary)">
          <Calendar size={12} className="shrink-0" />
          <span>
            {formatShortDate(startsAt)}
            {endsAt ? ` — ${formatShortDate(endsAt)}` : ""}
          </span>
        </div>
      )}

      {/* Location */}
      {location && (
        <div
          id={`event-location-${id}`}
          className="flex items-center gap-1.5 text-xs text-(--text-secondary)"
        >
          <MapPin size={12} className="shrink-0" />
          <span data-card-clip="location" className="truncate">
            {location}
          </span>
        </div>
      )}

      {/* Description preview */}
      {description && (
        <p
          data-card-clip="description"
          className="events-card-preview text-xs leading-relaxed text-(--text-secondary) line-clamp-2 mt-0.5"
        >
          {description}
        </p>
      )}

      {/* Footer — participant count + status */}
      <div className="events-card-footer mt-auto flex items-center gap-3 pt-2 border-t border-border-subtle">
        <span className="flex items-center gap-1 text-xs text-(--text-secondary)">
          <Users size={12} />
          <span className="tabular-nums">{participantCount}</span>
        </span>

        {isEnded ? (
          <span className="ml-auto text-xs font-medium text-(--text-secondary)">
            {t("events:card.statuses.ended")}
          </span>
        ) : isRegistered ? (
          <span className="ml-auto text-xs font-medium text-success-text">
            {t("events:card.statuses.registered")}
          </span>
        ) : (
          <span className="ml-auto text-xs font-medium text-brand">
            {t("events:card.statuses.open")}
          </span>
        )}
      </div>
    </div>
  )
}

export default memo(EventCardContent)
