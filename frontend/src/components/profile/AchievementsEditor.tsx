import { useId, useMemo, useState } from "react"
import { useTranslation } from "react-i18next"
import { Plus } from "lucide-react"

import { cn } from "@/utils/cn"
import {
  parseAchievementDrafts,
  profileSecondaryButtonClassName,
  serializeAchievementDrafts,
  type AchievementDraft,
} from "./profileUtils"

/** A record plus the month and year its date control shows. */
type DraftRow = AchievementDraft & { key: string; month: string; year: string }

/** The server's limit on the stored records; typing past it is refused like a field's maxLength. */
const ACHIEVEMENTS_MAX_LENGTH = 2048

const FULL_YEAR = /^\d{4}$/u
const MONTH = /^(?:0[1-9]|1[0-2])$/u
const DAY = /^\d{2}$/u

/**
 * Year and month of a stored date. Dates are calendar months (`2026-04`);
 * older records may hold a year or a full day. Anything else shows empty
 * controls and stays as written until it is edited.
 */
function calendarParts(date: string): { year: string; month: string } {
  const [year = "", month, day, ...rest] = date.split("-")
  const valid =
    FULL_YEAR.test(year) &&
    (month === undefined || MONTH.test(month)) &&
    (day === undefined || DAY.test(day)) &&
    rest.length === 0
  return valid ? { year, month: month ?? "" } : { year: "", month: "" }
}

const toRow = (draft: AchievementDraft, key: string): DraftRow => ({
  ...draft,
  key,
  ...calendarParts(draft.date),
})

/** The stored date for a month and year: `YYYY-MM`, `YYYY`, or nothing yet. */
export function achievementDateValue(year: string, month: string): string {
  if (!FULL_YEAR.test(year)) return ""
  return month ? `${year}-${month}` : year
}

/**
 * Month names in the app language (not the browser's), capitalised for a
 * list: a native `<input type="month">` always follows the browser locale.
 */
export function achievementMonthNames(language: string): string[] {
  const format = new Intl.DateTimeFormat(language, { month: "long", timeZone: "UTC" })
  return Array.from({ length: 12 }, (_, index) => {
    const name = format.format(Date.UTC(2000, index, 1))
    return name.charAt(0).toLocaleUpperCase(language) + name.slice(1)
  })
}

type AchievementsEditorProps = {
  /** The stored `name | issuer | date | url` records. */
  value: string
  onChange: (value: string) => void
  /** Shared field styling of the surrounding profile editor. */
  controlClassName: string
}

const toRows = (value: string): DraftRow[] =>
  parseAchievementDrafts(value).map((draft, index) => toRow(draft, `saved-${index}`))

/**
 * Structured editor for the profile achievements: one small group of fields
 * per record (title, organizer, month, link) instead of the raw stored
 * `name | issuer | date` text. Rows that are still empty stay on screen but
 * are not written back.
 */
export function AchievementsEditor({ value, onChange, controlClassName }: AchievementsEditorProps) {
  const { t, i18n } = useTranslation(["profile"])
  const language = i18n.language
  const months = useMemo(() => achievementMonthNames(language), [language])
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
    if (serialized.length > ACHIEVEMENTS_MAX_LENGTH) return
    setRows(next)
    setSynced(serialized)
    onChange(serialized)
  }

  const updateRow = (key: string, field: keyof AchievementDraft, fieldValue: string) => {
    commit(rows.map((row) => (row.key === key ? { ...row, [field]: fieldValue } : row)))
  }

  const updateDate = (key: string, part: "month" | "year", partValue: string) => {
    commit(
      rows.map((row) => {
        if (row.key !== key) return row
        // Both parts are digits; a month from the list already is.
        const next = { ...row, [part]: partValue.replace(/\D/gu, "") }
        return { ...next, date: achievementDateValue(next.year, next.month) }
      })
    )
  }

  const addRow = () => {
    setAdded(added + 1)
    commit([
      ...rows,
      { key: `added-${added}`, name: "", issuer: "", date: "", url: "", month: "", year: "" },
    ])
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
        const fieldId = (field: string) => `${baseId}-${row.key}-${field}`
        const yearMissing = row.month !== "" && !FULL_YEAR.test(row.year)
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
            {/* A calendar month, stored as YYYY-MM like the existing records.
                A month list in the app language plus a year field, instead
                of a native month input that follows the browser locale. */}
            <div
              role="group"
              aria-labelledby={fieldId("date-label")}
              className="flex flex-col gap-1.5"
            >
              <span id={fieldId("date-label")} className="text-sm font-medium text-text-primary">
                {t("profile:form.achievementDate")}
              </span>
              <div className="grid grid-cols-[minmax(0,1fr)_5.5rem] gap-2">
                <select
                  id={fieldId("month")}
                  aria-label={t("profile:form.achievementMonth")}
                  value={row.month}
                  onChange={(event) => updateDate(row.key, "month", event.target.value)}
                  className={controlClassName}
                >
                  <option value="">{t("profile:form.achievementMonthEmpty")}</option>
                  {months.map((name, monthIndex) => (
                    <option key={name} value={String(monthIndex + 1).padStart(2, "0")}>
                      {name}
                    </option>
                  ))}
                </select>
                <input
                  id={fieldId("year")}
                  type="text"
                  inputMode="numeric"
                  autoComplete="off"
                  maxLength={4}
                  placeholder={t("profile:form.achievementYearPlaceholder")}
                  aria-label={t("profile:form.achievementYear")}
                  aria-describedby={yearMissing ? fieldId("year-hint") : undefined}
                  value={row.year}
                  onChange={(event) => updateDate(row.key, "year", event.target.value)}
                  className={cn(controlClassName, "tabular-nums")}
                />
              </div>
              {yearMissing ? (
                <p id={fieldId("year-hint")} className="m-0 text-xs text-text-secondary">
                  {t("profile:form.achievementYearMissing")}
                </p>
              ) : null}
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
