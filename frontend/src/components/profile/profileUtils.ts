/**
 * Profile Types and Utilities
 *
 * Shared types and helper functions for the Settings → Account components.
 */

export type SnackbarKey =
  "spotifyConnected" | "spotifyError" | "copied" | "profileUpdated" | "error"

export type SnackbarState = {
  key?: SnackbarKey
  message?: string
  severity?: "success" | "info" | "warning" | "error"
}

/**
 * Parse achievements string into structured list
 */
export type AchievementItem = {
  key: string
  name: string
  issuer?: string
  date?: string
  url?: string
}

function escapeVCardComponent(value: string): string {
  return value
    .replace(/\\/g, "\\\\")
    .replace(/\r\n|\r|\n/g, "\\n")
    .replace(/,/g, "\\,")
    .replace(/;/g, "\\;")
}

function sanitizeAchievementUrl(value: string | undefined): string | undefined {
  if (!value || /\p{Cc}/u.test(value) || value.startsWith("//")) return undefined

  try {
    const parsed = new URL(value, "https://achievement.invalid/")
    if (
      (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
      parsed.username ||
      parsed.password
    ) {
      return undefined
    }
    return value
  } catch {
    return undefined
  }
}

/**
 * Achievements are stored as one string of `name | issuer | date | url`
 * records. Records written by the Account editor are separated by line
 * breaks, so names keep their commas and semicolons; a value without any line
 * break is an older one, separated by commas or semicolons.
 */
function splitAchievementRecords(achievementsStr: string | null | undefined): string[] {
  const text = String(achievementsStr || "")
  const records = /[\r\n]/.test(text) ? text.split(/\r\n|\r|\n/) : text.split(/[,;]/)
  // A record of separators and spaces only carries nothing.
  return records.map((record) => record.trim()).filter((record) => /[^\s,;]/.test(record))
}

export function parseAchievements(achievementsStr: string | null | undefined): AchievementItem[] {
  return splitAchievementRecords(achievementsStr).map((raw, index) => {
    const [name, issuer, date, url] = raw.split("|").map((s) => s.trim())
    return {
      key: `${raw}-${index}`,
      name: name || raw,
      issuer,
      date,
      url: sanitizeAchievementUrl(url),
    }
  })
}

/** One achievement as the editor shows it: the raw, unsanitised record fields. */
export type AchievementDraft = {
  name: string
  issuer: string
  date: string
  url: string
}

export function parseAchievementDrafts(
  achievementsStr: string | null | undefined
): AchievementDraft[] {
  return splitAchievementRecords(achievementsStr).map((raw) => {
    const [name = "", issuer = "", date = "", url = ""] = raw.split("|").map((s) => s.trim())
    return { name, issuer, date, url }
  })
}

/**
 * Serialise editor records back to the stored string: one record per line,
 * trailing empty fields dropped. A field cannot carry the record or line
 * separators, so those collapse to a space. A single record that contains a
 * comma or semicolon gets a trailing line break, which marks the line-based
 * form so the comma stays inside the record.
 */
export function serializeAchievementDrafts(drafts: readonly AchievementDraft[]): string {
  const lines = drafts
    .map((draft) =>
      [draft.name, draft.issuer, draft.date, draft.url].map((field) =>
        field.replace(/\s*[|\r\n]+\s*/g, " ").trim()
      )
    )
    .filter((fields) => fields.some(Boolean))
    .map((fields) => {
      while (fields.length > 1 && fields.at(-1) === "") fields.pop()
      return fields.join("|")
    })
  const [only, ...rest] = lines
  if (only === undefined) return ""
  return rest.length === 0 && /[,;]/.test(only) ? `${only}\n` : lines.join("\n")
}

const MONTH_VALUE = /^(\d{4})-(\d{2})$/
const DAY_VALUE = /^(\d{4})-(\d{2})-(\d{2})$/
const INSTANT_VALUE = /^\d{4}-\d{2}-\d{2}T/

/**
 * A human date for an achievement record. Calendar values (`2026-04`,
 * `2026-04-15`) name a month or a day, not an instant, so they are formatted
 * as such in UTC and never shift with the host zone. A full timestamp is an
 * instant and is shown on the campus calendar (`timeZone`). Anything else is
 * shown as written.
 */
export function formatAchievementDate(
  value: string | undefined,
  locale: string,
  timeZone: string | null
): string {
  const raw = value?.trim() ?? ""
  const month = MONTH_VALUE.exec(raw)
  if (month) {
    const monthIndex = Number(month[2]) - 1
    if (monthIndex < 0 || monthIndex > 11) return raw
    return new Intl.DateTimeFormat(locale, {
      year: "numeric",
      month: "long",
      timeZone: "UTC",
    }).format(Date.UTC(Number(month[1]), monthIndex, 1))
  }
  const day = DAY_VALUE.exec(raw)
  if (day) {
    const instant = new Date(Date.UTC(Number(day[1]), Number(day[2]) - 1, Number(day[3])))
    // Date.UTC rolls overflowing fields over; such a value is not a real day.
    if (instant.getUTCMonth() !== Number(day[2]) - 1 || instant.getUTCDate() !== Number(day[3])) {
      return raw
    }
    return new Intl.DateTimeFormat(locale, {
      year: "numeric",
      month: "long",
      day: "numeric",
      timeZone: "UTC",
    }).format(instant)
  }
  if (INSTANT_VALUE.test(raw) && timeZone) {
    const instant = new Date(raw)
    if (!Number.isNaN(instant.getTime())) {
      return new Intl.DateTimeFormat(locale, {
        year: "numeric",
        month: "long",
        day: "numeric",
        timeZone,
      }).format(instant)
    }
  }
  return raw
}

/**
 * Build vCard string for QR codes
 */
export function buildVCardString(user: {
  full_name?: string | null
  email?: string | null
  institute?: string | null
  department?: string | null
  position?: string | null
  status?: string | null
}): string {
  const organization = user.institute || user.department
  const title = user.position || user.status
  const sanitizedEmail = user.email ? user.email.replace(/[\r\n]/g, "") : ""
  const sanitizedPageUrl =
    typeof window !== "undefined" ? window.location.href.replace(/[\r\n]/g, "") : ""
  const lines = [
    "BEGIN:VCARD",
    "VERSION:4.0",
    `FN:${user.full_name ? escapeVCardComponent(user.full_name) : ""}`,
    sanitizedEmail ? `EMAIL:${sanitizedEmail}` : "",
    organization ? `ORG:${escapeVCardComponent(organization)}` : "",
    title ? `TITLE:${escapeVCardComponent(title)}` : "",
    sanitizedPageUrl ? `URL:${sanitizedPageUrl}` : "",
  ].filter(Boolean)
  lines.push("END:VCARD")
  return lines.join("\r\n")
}

/**
 * Format milliseconds to mm:ss string
 */
export function formatDuration(ms: number | null | undefined): string {
  if (ms == null) return "0:00"
  const seconds = Math.max(0, Math.floor(ms / 1000))
  const minutes = Math.floor(seconds / 60)
  const rest = String(seconds % 60).padStart(2, "0")
  return `${minutes}:${rest}`
}

/**
 * Flat form-action buttons shared by the Account tab and its editor.
 */
export const profilePrimaryButtonClassName =
  "inline-flex min-h-11 items-center justify-center rounded-md bg-brand-solid px-5 text-sm font-medium text-on-brand transition-colors duration-fast hover:bg-brand-solid-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand focus-visible:ring-offset-2 focus-visible:ring-offset-surface disabled:cursor-not-allowed disabled:opacity-medium"

export const profileSecondaryButtonClassName =
  "inline-flex min-h-11 items-center justify-center rounded-md border border-border-subtle bg-transparent px-4 text-sm font-medium text-text-primary transition-colors duration-fast hover:bg-surface-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand focus-visible:ring-offset-2 focus-visible:ring-offset-surface disabled:cursor-not-allowed disabled:opacity-medium"
