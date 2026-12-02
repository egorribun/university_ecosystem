import { useId, useState } from "react"
import { useTranslation } from "react-i18next"
import { Plus } from "lucide-react"

import { cn } from "@/utils/cn"
import {
  parseAchievementDrafts,
  profileSecondaryButtonClassName,
  serializeAchievementDrafts,
  type AchievementDraft,
} from "./profileUtils"

type DraftRow = AchievementDraft & { key: string }

type AchievementsEditorProps = {
  /** The stored `name | issuer | date | url` records. */
  value: string
  onChange: (value: string) => void
  /** Shared field styling of the surrounding profile editor. */
  controlClassName: string
}

const toRows = (value: string): DraftRow[] =>
  parseAchievementDrafts(value).map((draft, index) => ({ ...draft, key: `saved-${index}` }))

/**
 * Structured editor for the profile achievements: one small group of fields
 * per record (title, organizer, month, link) instead of the raw stored
 * `name | issuer | date` text. Rows that are still empty stay on screen but
 * are not written back.
 */
export function AchievementsEditor({ value, onChange, controlClassName }: AchievementsEditorProps) {
  const { t } = useTranslation(["profile"])
  const baseId = useId()
  const [rows, setRows] = useState(() => toRows(value))
  const [added, setAdded] = useState(0)
  // The value this editor last wrote. Any other value comes from the form
  // (its fields are re-read when the signed-in user arrives), so the rows are
  // rebuilt from it.
  const [synced, setSynced] = useState(value)
  if (value !== synced) {
    setSynced(value)
    setRows(toRows(value))
  }

  const commit = (next: DraftRow[]) => {
    const serialized = serializeAchievementDrafts(next)
    setRows(next)
    setSynced(serialized)
    onChange(serialized)
  }

  const updateRow = (key: string, field: keyof AchievementDraft, fieldValue: string) => {
    commit(rows.map((row) => (row.key === key ? { ...row, [field]: fieldValue } : row)))
  }

  const addRow = () => {
    setAdded(added + 1)
    commit([...rows, { key: `added-${added}`, name: "", issuer: "", date: "", url: "" }])
  }

  const removeRow = (key: string) => {
    commit(rows.filter((row) => row.key !== key))
  }

  return (
    <div className="flex flex-col gap-3">
      {rows.length === 0 ? (
        <p className="m-0 text-sm text-text-secondary">{t("profile:form.achievementsEmpty")}</p>
      ) : null}
      {rows.map((row, index) => {
        const number = index + 1
        const fieldId = (field: keyof AchievementDraft) => `${baseId}-${row.key}-${field}`
        return (
          <fieldset
            key={row.key}
            className="m-0 grid min-w-0 grid-cols-1 gap-3 rounded-md border border-border-subtle p-4 sm:grid-cols-2"
          >
            <legend className="sr-only">{t("profile:form.achievementLegend", { number })}</legend>
            <div className="flex flex-col gap-1.5 sm:col-span-2">
              <label htmlFor={fieldId("name")} className="text-sm font-medium text-text-primary">
                {t("profile:form.achievementName")}
              </label>
              <input
                id={fieldId("name")}
                type="text"
                value={row.name}
                onChange={(event) => updateRow(row.key, "name", event.target.value)}
                className={controlClassName}
              />
            </div>
            <div className="flex flex-col gap-1.5">
              <label htmlFor={fieldId("issuer")} className="text-sm font-medium text-text-primary">
                {t("profile:form.achievementIssuer")}
              </label>
              <input
                id={fieldId("issuer")}
                type="text"
                value={row.issuer}
                onChange={(event) => updateRow(row.key, "issuer", event.target.value)}
                className={controlClassName}
              />
            </div>
            <div className="flex flex-col gap-1.5">
              <label htmlFor={fieldId("date")} className="text-sm font-medium text-text-primary">
                {t("profile:form.achievementDate")}
              </label>
              {/* A calendar month, stored as YYYY-MM like the existing records. */}
              <input
                id={fieldId("date")}
                type="month"
                value={row.date}
                onChange={(event) => updateRow(row.key, "date", event.target.value)}
                className={controlClassName}
              />
            </div>
            <div className="flex flex-col gap-1.5 sm:col-span-2">
              <label htmlFor={fieldId("url")} className="text-sm font-medium text-text-primary">
                {t("profile:form.achievementLink")}
              </label>
              <input
                id={fieldId("url")}
                type="url"
                inputMode="url"
                value={row.url}
                onChange={(event) => updateRow(row.key, "url", event.target.value)}
                className={controlClassName}
              />
            </div>
            <div className="sm:col-span-2">
              <button
                type="button"
                onClick={() => removeRow(row.key)}
                aria-label={t("profile:form.removeAchievementLabel", { number })}
                className={cn(profileSecondaryButtonClassName, "text-error-text")}
              >
                {t("profile:form.removeAchievement")}
              </button>
            </div>
          </fieldset>
        )
      })}
      <div>
        <button type="button" onClick={addRow} className={profileSecondaryButtonClassName}>
          <Plus className="mr-2 size-4" aria-hidden="true" />
          {t("profile:form.addAchievement")}
        </button>
      </div>
    </div>
  )
}
