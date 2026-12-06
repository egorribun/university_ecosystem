/**
 * EventQuickView — what the event card hover preview adds to the card.
 *
 * The card shows a short start and end date, one truncated line each for the
 * speaker and the location, a two-line description, the participant count and
 * the registration state. The preview carries the full date and time range
 * (weekday and year included, campus zone) and, only where the card truncates
 * or hides them, the full speaker, location (room and building) and
 * description. The list API has no organizer or capacity fields.
 */

import { useCampusTimezone } from "@/contexts/CampusTimezoneContext"
import type { CardClipField } from "@/hooks/useCardHoverPreview"
import { useTranslation } from "react-i18next"

interface EventQuickViewProps {
  startsAt: string
  endsAt?: string
  speaker?: string
  location?: string
  description?: string
  /** Card texts that are truncated or hidden on the card. */
  clipped: readonly CardClipField[]
}

const SCHEDULE_OPTIONS: Intl.DateTimeFormatOptions = {
  weekday: "long",
  day: "numeric",
  month: "long",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
}

const toTime = (value: string | undefined) => (value ? new Date(value).getTime() : Number.NaN)

/** The whole event span in the campus zone, e.g. "Tuesday, August 4, 2026, 10:00 – 12:00". */
export function formatEventSchedule(
  startsAt: string,
  endsAt: string | undefined,
  locale: string,
  timeZone: string | null
): string {
  const start = toTime(startsAt)
  if (!timeZone || Number.isNaN(start)) return ""
  const formatter = new Intl.DateTimeFormat(locale, { ...SCHEDULE_OPTIONS, timeZone })
  const end = toTime(endsAt)
  return Number.isNaN(end) || end < start
    ? formatter.format(start)
    : formatter.formatRange(start, end)
}

export function EventQuickView({
  startsAt,
  endsAt,
  speaker,
  location,
  description,
  clipped,
}: EventQuickViewProps) {
  const { t, i18n } = useTranslation(["events"])
  const timeZone = useCampusTimezone()
  const schedule = formatEventSchedule(
    startsAt,
    endsAt,
    i18n.language === "ru" ? "ru-RU" : "en-US",
    timeZone
  )
  const rows = [
    { key: "date", label: t("events:detail.fields.date"), value: schedule },
    {
      key: "speaker",
      label: t("events:detail.fields.speaker"),
      value: clipped.includes("speaker") ? speaker : undefined,
    },
    {
      key: "location",
      label: t("events:detail.fields.location"),
      value: clipped.includes("location") ? location : undefined,
    },
  ].filter((row) => Boolean(row.value))
  const fullDescription = clipped.includes("description") ? description : undefined

  return (
    <div className="flex flex-col gap-3">
      {rows.length > 0 && (
        <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1.5 text-xs">
          {rows.map((row) => (
            <div key={row.key} className="contents">
              <dt className="text-(--text-secondary)">{row.label}</dt>
              <dd className="break-words">{row.value}</dd>
            </div>
          ))}
        </dl>
      )}
      {fullDescription && (
        <p className="line-clamp-6 text-sm leading-relaxed text-(--text-secondary)">
          {fullDescription}
        </p>
      )}
    </div>
  )
}
