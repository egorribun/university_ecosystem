import * as v from "valibot"

/**
 * Settings tab ids and the `edit` flag, shared by the settings and profile
 * routes and by the lazy Settings page. The route search schema that combines
 * them lives in `searchSchema.ts` because it also needs `@/utils/searchParams`:
 * while the lazy page reached that helper through this module, the bundler
 * split the helper into a chunk of its own on the initial preload list.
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
