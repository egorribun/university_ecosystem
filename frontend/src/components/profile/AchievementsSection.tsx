import { useId } from "react"
import { useTranslation } from "react-i18next"
import { SectionCard, SectionTitle } from "@/components/settings"
import { useCampusDisplayTimezone } from "@/contexts/CampusTimezoneContext"
import { formatAchievementDate, type AchievementItem } from "./profileUtils"

type AchievementsSectionProps = {
  achievements: AchievementItem[]
  onAchievementClick: (ach: AchievementItem) => void
}

/** Compact list of profile achievements; each name opens its details. */
export const AchievementsSection = ({
  achievements,
  onAchievementClick,
}: AchievementsSectionProps) => {
  const { t, i18n } = useTranslation(["profile"])
  const titleId = useId()
  const timeZone = useCampusDisplayTimezone()

  if (achievements.length === 0) return null

  return (
    <SectionCard component="section" aria-labelledby={titleId}>
      <SectionTitle id={titleId}>{t("profile:sections.achievements")}</SectionTitle>
      <ul className="m-0 flex list-none flex-col divide-y divide-border-subtle p-0">
        {achievements.map((ach, index) => {
          const date = formatAchievementDate(ach.date, i18n.language, timeZone)
          return (
            // Name and organizer sit 4px apart as one entry; entries are
            // 16px from the divider on each side. The name button keeps a
            // 44px target through padding that a negative margin takes back
            // out of the flow (so a wrapped name still pushes the line down).
            <li key={ach.key} className="flex min-w-0 flex-col gap-1 py-4 first:pt-1 last:pb-0">
              <h3 className="m-0 text-sm font-medium">
                <button
                  type="button"
                  aria-describedby={`${titleId}-issuer-${index}`}
                  className="-mx-1 -my-3 inline-flex min-w-11 items-center rounded-md px-1 py-3 text-left text-text-primary transition-colors duration-fast hover:text-brand focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand"
                  onClick={() => onAchievementClick(ach)}
                >
                  {ach.name}
                </button>
              </h3>
              {/* Organizer and date share one quiet line under the name. */}
              <p id={`${titleId}-issuer-${index}`} className="m-0 text-sm text-text-secondary">
                {ach.issuer || t("profile:fields.achievementIssuerFallback")}
                {date ? ` · ${date}` : null}
              </p>
            </li>
          )
        })}
      </ul>
    </SectionCard>
  )
}
