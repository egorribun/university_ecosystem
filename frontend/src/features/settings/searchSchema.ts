import * as v from "valibot"

import { searchText } from "@/utils/searchParams"
import { DEFAULT_SETTINGS_TAB, editSearchField, resolveSettingsTab } from "./schema"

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

const tabField = v.fallback(
  v.optional(v.pipe(v.unknown(), v.transform(resolveSettingsTab))),
  DEFAULT_SETTINGS_TAB
)

export const settingsSearchSchema = v.object({
  tab: tabField,
  edit: editSearchField,
  spotify: searchText(),
})

export type SettingsSearch = v.InferOutput<typeof settingsSearchSchema>
