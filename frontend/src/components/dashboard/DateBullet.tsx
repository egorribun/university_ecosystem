import { useTranslation } from "react-i18next"
import { Tooltip } from "@/components/ui/Tooltip"
import { cn } from "@/utils/cn"
import { useCampusDisplayTimezone } from "@/contexts/CampusTimezoneContext"
import { formatCampusDate } from "@/utils/campusTimezone"

interface DateBulletProps {
  date?: string
  locale: string
  descriptionId?: string
  /** Compact mode for event lists (slightly smaller) */
  size?: "default" | "compact"
  labelKey?: "ariaDatePublished" | "ariaDateStarts"
}

export function DateBullet({
  date,
  locale,
  size,
  descriptionId,
  labelKey = "ariaDatePublished",
}: DateBulletProps) {
  const { t } = useTranslation("common")
  const timeZone = useCampusDisplayTimezone()
  const d = date ? new Date(date) : null
  const fallback = t("dateUnknown")
  const hasCampusDate = Boolean(d && !Number.isNaN(d.getTime()) && timeZone)
  const dd = hasCampusDate ? formatCampusDate(d!, { day: "2-digit" }, locale, timeZone) : "—"
  const mmLabel = hasCampusDate ? formatCampusDate(d!, { month: "short" }, locale, timeZone) : "--"
  const full = hasCampusDate
    ? formatCampusDate(
        d!,
        {
          day: "2-digit",
          month: "long",
          year: "numeric",
          hour: "2-digit",
          minute: "2-digit",
          hourCycle: "h23",
        },
        locale,
        timeZone
      )
    : fallback

  const isCompact = size === "compact"
  const outerSize = isCompact ? "h-10 w-10 min-h-10 min-w-10" : "h-12 w-12 min-h-12 min-w-12"

  // The localized date label is kept for dated rows; an unknown date is stated plainly.
  const description = hasCampusDate ? t(labelKey, { date: full }) : fallback

  return (
    <Tooltip content={description} id={descriptionId} descriptionOnly>
      {/* The abbreviated digits are decorative; the description states the full date. */}
      <span
        aria-hidden="true"
        className={cn(
          "relative flex flex-col items-center justify-center rounded-full",
          outerSize,
          // Flat solid token surface with a 1px subtle border
          "border border-border-subtle bg-(--bg-surface-hover)",
          "focus-visible:ring-2 focus-visible:ring-brand focus-visible:ring-offset-1 focus-visible:rounded-full"
        )}
      >
        {/* Day number */}
        <span
          className={cn(
            "relative z-[1] font-semibold tracking-tight text-brand",
            isCompact ? "text-sm" : "text-base",
            // Keep line-height after the text-size utility so Tailwind's
            // merge does not discard the explicit vertical rhythm.
            "leading-none"
          )}
        >
          {dd}
        </span>
        {/* Month abbreviation, as the locale writes it ("дек.", "Dec"): no
            forced capitals, and no smaller than 11px. */}
        <span
          className={cn(
            "relative z-[1] font-medium text-brand",
            isCompact ? "text-[0.6875rem]" : "text-xs",
            "leading-tight"
          )}
        >
          {mmLabel}
        </span>
      </span>
    </Tooltip>
  )
}
