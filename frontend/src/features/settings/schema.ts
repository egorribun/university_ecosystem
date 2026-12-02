import * as v from "valibot"

import { searchText } from "@/utils/searchParams"

/**
 * Settings route search-param schema.
 *
 * Three URL params are recognised:
 *
 *   tab — the active tab as a readable id (`?tab=security`). The Account tab
 *         is the default and is omitted from the URL. Numeric indices from
 *         the previous tab order (0 = General, 1 = Account, 2 = Security,
 *         3 = Notifications, 4 = Sessions, 5 = Integrations) are still
 *         accepted, so links such as "MFA enrolment expiring →
 *         /settings?tab=2" keep landing on the same tab. Unknown values fall
 *         back to the default tab instead of crashing the route.
 *   edit — `1` opens the Account tab in edit mode (the old `/profile?edit=1`
 *         deep link redirects here); see `editSearchField`.
 *   spotify — Spotify OAuth callback status ("connected" | "error"),
 *         consumed once by Settings.tsx to surface a snackbar.
 */

export const SETTINGS_TAB = {
  ACCOUNT: "account",
  GENERAL: "general",
  SECURITY: "security",
  NOTIFICATIONS: "notifications",
  SESSIONS: "sessions",
  INTEGRATIONS: "integrations",
} as const

export type SettingsTab = (typeof SETTINGS_TAB)[keyof typeof SETTINGS_TAB]

/** Display order of the tabs. The first tab is the default one. */
export const SETTINGS_TABS = [
  SETTINGS_TAB.ACCOUNT,
  SETTINGS_TAB.GENERAL,
  SETTINGS_TAB.SECURITY,
  SETTINGS_TAB.NOTIFICATIONS,
  SETTINGS_TAB.SESSIONS,
  SETTINGS_TAB.INTEGRATIONS,
] as const satisfies readonly SettingsTab[]

export const DEFAULT_SETTINGS_TAB: SettingsTab = SETTINGS_TABS[0]

/** Tab ids by their numeric index in the previous tab order. */
const LEGACY_TAB_BY_INDEX: readonly SettingsTab[] = [
  SETTINGS_TAB.GENERAL,
  SETTINGS_TAB.ACCOUNT,
  SETTINGS_TAB.SECURITY,
  SETTINGS_TAB.NOTIFICATIONS,
  SETTINGS_TAB.SESSIONS,
  SETTINGS_TAB.INTEGRATIONS,
]

const isSettingsTab = (value: unknown): value is SettingsTab =>
  typeof value === "string" && (SETTINGS_TABS as readonly string[]).includes(value)

/**
 * Resolves a raw `tab` search value. TanStack Router JSON-parses search
 * values, so `?tab=2` arrives as a number and `?tab=security` as a string;
 * numeric strings keep the previous `parseInt` behaviour.
 */
export function resolveSettingsTab(value: unknown): SettingsTab {
  if (isSettingsTab(value)) return value
  const index =
    typeof value === "number"
      ? value
      : typeof value === "string"
        ? Number.parseInt(value, 10)
        : Number.NaN
  if (!Number.isInteger(index)) return DEFAULT_SETTINGS_TAB
  return LEGACY_TAB_BY_INDEX[index] ?? DEFAULT_SETTINGS_TAB
}

const tabField = v.fallback(
  v.optional(v.pipe(v.unknown(), v.transform(resolveSettingsTab))),
  DEFAULT_SETTINGS_TAB
)

/**
 * The edit flag. The router JSON-encodes search values, so the flag is the
 * number `1`: it serialises as a clean `?edit=1`, while a string "1" would be
 * quoted (`?edit=%221%22`). Older and hand-written links still work: `1`,
 * `"1"`, `true` and `"true"` all open the editor and are rewritten to `1`.
 * Anything else is dropped.
 */
export const editSearchField = v.fallback(
  v.optional(
    v.pipe(
      v.union([v.literal(1), v.literal("1"), v.literal(true), v.literal("true")]),
      v.transform(() => 1 as const)
    )
  ),
  undefined
)

/** Whether a raw `edit` search value (validated or not) asks for the editor. */
export function isEditRequested(value: unknown): boolean {
  return v.parse(editSearchField, value) === 1
}

export const settingsSearchSchema = v.object({
  tab: tabField,
  edit: editSearchField,
  spotify: searchText(),
})

export type SettingsSearch = v.InferOutput<typeof settingsSearchSchema>
