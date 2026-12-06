/**
 * NewsQuickView — what the news card hover preview adds to the card.
 *
 * The card already shows the category, a relative date, the reading time and
 * the counters, so the preview carries only the exact publication date and time
 * (campus zone) and, when the card clamps or hides its excerpt, a longer lead.
 * The list API has no author or tags, so the preview cannot show them.
 */

import { useCampusDisplayTimezone } from "@/contexts/CampusTimezoneContext"
import { formatCampusDateTime } from "@/utils/campusTimezone"
import { useTranslation } from "react-i18next"

interface NewsQuickViewProps {
  createdAt: string
  /** Plain-text lead of the article (the card's excerpt source). */
  lead: string
  /** Whether the card clamps or hides its excerpt, so the lead adds to it. */
  showLead: boolean
}

const formatPublished = (createdAt: string, locale: string, timeZone: string | null) =>
  createdAt ? formatCampusDateTime(createdAt, locale, timeZone) : ""

/**
 * Whether the preview has anything to show in this zone: the publication time,
 * or a lead the card clamps. The card does not open an empty preview.
 */
export function hasNewsQuickViewContent(
  { createdAt, lead, showLead }: NewsQuickViewProps,
  timeZone: string | null
): boolean {
  return formatPublished(createdAt, "en-US", timeZone) !== "" || (showLead && lead !== "")
}

export function NewsQuickView({ createdAt, lead, showLead }: NewsQuickViewProps) {
  const { t, i18n } = useTranslation(["news"])
  const timeZone = useCampusDisplayTimezone()
  const published = formatPublished(createdAt, i18n.language === "ru" ? "ru-RU" : "en-US", timeZone)

  return (
    <div className="flex flex-col gap-3">
      {published && (
        <dl className="grid grid-cols-[auto_1fr] gap-x-3 text-xs">
          <dt className="text-(--text-secondary)">{t("news:meta.published")}</dt>
          <dd>
            <time dateTime={createdAt}>{published}</time>
          </dd>
        </dl>
      )}
      {showLead && lead && (
        <p className="line-clamp-6 text-sm leading-relaxed text-(--text-secondary)">{lead}</p>
      )}
    </div>
  )
}
