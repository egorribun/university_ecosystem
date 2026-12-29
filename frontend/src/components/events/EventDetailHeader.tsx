/**
 * EventDetailHeader — title, meta pills, action buttons.
 * Pattern source: components/news/NewsDetailHeader.tsx
 */

import { Calendar, MapPin, Users, Mic2, Share2, Pencil, Trash2, Ticket } from "lucide-react"
import { useTranslation } from "react-i18next"
import { formatCampusDate } from "@/utils/campusTimezone"
import { useCampusTimezone } from "@/contexts/CampusTimezoneContext"
import { Button } from "@/components/ui/Button"
import { EventCategoryBadge } from "./EventCategoryBadge"
import { inferEventCategory } from "@/features/events/categories"

interface EventDetailHeaderProps {
  title: string
  eventType?: string
  eventTypeEn?: string
  participantCount: number
  startsAt?: string
  endsAt?: string
  location?: string
  speaker?: string
  isRegistered: boolean
  isEnded: boolean
  /** Closes new registrations and tickets; defaults to `isEnded`. */
  registrationClosed?: boolean
  isAdmin: boolean
  /** Shows edit/delete; true only when the backend allows changing this event. */
  canManage: boolean
  registering: boolean
  onShare: () => void
  onRegister: () => void
  onUnregister: () => void
  /** Opens the attendee's check-in ticket; offered while registered for an open event. */
  onTicketOpen?: () => void
  onEditOpen: () => void
  onDeleteOpen: () => void
}

export function EventDetailHeader({
  title,
  eventType,
  eventTypeEn,
  participantCount,
  startsAt,
  endsAt,
  location,
  speaker,
  isRegistered,
  isEnded,
  registrationClosed,
  isAdmin,
  canManage,
  registering,
  onShare,
  onRegister,
  onUnregister,
  onTicketOpen,
  onEditOpen,
  onDeleteOpen,
}: EventDetailHeaderProps) {
  const { t, i18n } = useTranslation(["events", "common"])
  const timeZone = useCampusTimezone()
  const isRegistrationClosed = registrationClosed ?? isEnded
  const formatShortDateTime = (value: string) =>
    formatCampusDate(
      value,
      {
        day: "numeric",
        month: "short",
        year: "numeric",
        hour: "2-digit",
        minute: "2-digit",
        hourCycle: "h23",
      },
      i18n.language === "ru" ? "ru-RU" : "en-US",
      timeZone
    )
  const category = inferEventCategory(eventType ?? eventTypeEn)

  return (
    <header className="space-y-4">
      {/* Category badge */}
      <EventCategoryBadge category={category} size="md" />

      {/* Title */}
      <h1 className="text-fluid-h1 font-semibold tracking-tight text-text-primary">{title}</h1>

      {/* Meta pills row */}
      <div className="flex flex-wrap items-center gap-2">
        {/* Participants */}
        <span className="matte-chip flex items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-medium">
          <Users size={13} className="text-brand" />
          <span className="tabular-nums">
            {t("events:card.participants", { count: participantCount })}
          </span>
        </span>

        {/* Date range */}
        {startsAt && timeZone && (
          <time
            dateTime={(() => {
              const parsed = new Date(startsAt)
              return Number.isNaN(parsed.getTime()) ? undefined : parsed.toISOString()
            })()}
            className="matte-chip flex items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-medium"
          >
            <Calendar size={13} className="text-brand" />
            <span>
              {formatShortDateTime(startsAt)}
              {endsAt ? ` — ${formatShortDateTime(endsAt)}` : ""}
            </span>
          </time>
        )}

        {/* Location — the detail page is where the full room and building
            are read, so the chip wraps like the speaker chip instead of
            cutting the text off. */}
        {location && (
          <span className="matte-chip flex items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-medium">
            <MapPin size={13} className="shrink-0 text-brand" />
            <span className="min-w-0 break-words">{location}</span>
          </span>
        )}

        {/* Speaker */}
        {speaker && (
          <span className="matte-chip flex items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-medium">
            <Mic2 size={13} className="shrink-0 text-brand" />
            <span className="min-w-0 break-words">{speaker}</span>
          </span>
        )}
      </div>

      {/* Action buttons */}
      <div className="flex flex-wrap items-center gap-2 pt-1">
        {/* Share */}
        <Button
          variant="outline"
          size="sm"
          onClick={onShare}
          leadingIcon={<Share2 size={15} />}
          aria-label={t("events:detail.actions.share")}
        >
          {t("events:detail.actions.share")}
        </Button>

        {/* Register / Unregister — aria-live for screen reader announcements */}
        {!isAdmin &&
          (isRegistered
            ? !isEnded && (
                <>
                  {onTicketOpen && !isRegistrationClosed && (
                    <Button
                      variant="solid"
                      size="sm"
                      onClick={onTicketOpen}
                      leadingIcon={<Ticket size={15} aria-hidden />}
                    >
                      {t("events:ticket.open")}
                    </Button>
                  )}
                  <Button variant="outline" size="sm" onClick={onUnregister} disabled={registering}>
                    {t("events:card.actions.unregister")}
                  </Button>
                </>
              )
            : !isRegistrationClosed && (
                <Button variant="solid" size="sm" onClick={onRegister} disabled={registering}>
                  {t("events:card.actions.register")}
                </Button>
              ))}

        {/* Admin actions */}
        {canManage && (
          <>
            <div className="hidden sm:block h-5 w-px bg-border-subtle" aria-hidden="true" />
            <Button
              variant="outline"
              size="sm"
              onClick={onEditOpen}
              leadingIcon={<Pencil size={14} />}
            >
              {t("common:buttons.edit")}
            </Button>
            <Button
              variant="outline"
              size="sm"
              onClick={onDeleteOpen}
              leadingIcon={<Trash2 size={14} />}
              className="text-error-text"
            >
              {t("common:buttons.delete")}
            </Button>
          </>
        )}
      </div>

      {/* Screen reader live region for registration status changes */}
      <div aria-live="polite" aria-atomic="true" className="sr-only">
        {isRegistered
          ? t("events:card.statuses.registered")
          : isEnded
            ? t("events:card.statuses.ended")
            : ""}
      </div>
    </header>
  )
}
