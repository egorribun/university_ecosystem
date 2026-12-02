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
  if (!value || /\p{Cc}/u.test(value)) return undefined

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

export function parseAchievements(achievementsStr: string | null | undefined): AchievementItem[] {
  return String(achievementsStr || "")
    .split(/[,;\n]/)
    .map((str) => String(str || "").trim())
    .filter(Boolean)
    .map((raw, index) => {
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
  const lines = [
    "BEGIN:VCARD",
    "VERSION:4.0",
    `FN:${user.full_name || ""}`,
    user.email ? `EMAIL:${user.email}` : "",
    organization ? `ORG:${escapeVCardComponent(organization)}` : "",
    user.position || user.status ? `TITLE:${user.position || user.status}` : "",
    typeof window !== "undefined" ? `URL:${window.location.href}` : "",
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
  "inline-flex min-h-11 items-center justify-center rounded-md bg-brand px-5 text-sm font-medium text-inverse-text transition-colors duration-fast hover:bg-brand-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand focus-visible:ring-offset-2 focus-visible:ring-offset-surface disabled:cursor-not-allowed disabled:opacity-medium"

export const profileSecondaryButtonClassName =
  "inline-flex min-h-11 items-center justify-center rounded-md border border-border-subtle bg-transparent px-4 text-sm font-medium text-text-primary transition-colors duration-fast hover:bg-surface-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand focus-visible:ring-offset-2 focus-visible:ring-offset-surface disabled:cursor-not-allowed disabled:opacity-medium"
