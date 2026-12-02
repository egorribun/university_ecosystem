import { describe, expect, it } from "vitest"
import * as v from "valibot"

import {
  DEFAULT_SETTINGS_TAB,
  SETTINGS_TAB,
  SETTINGS_TABS,
  editSearchField,
  resolveSettingsTab,
  settingsSearchSchema,
  type SettingsSearch,
} from "../schema"
import { profileSearchSchema } from "@/features/profile/schema"

/**
 * settingsSearchSchema unit tests.
 *
 * The tab is a readable id (?tab=security). Numeric indices from the
 * previous tab order (0 = General, 1 = Account, 2 = Security, ...) keep
 * resolving to the same tab so older links still land correctly, and any
 * malformed value falls back to the default Account tab.
 */

const parse = (input: Record<string, unknown>): SettingsSearch =>
  v.parse(settingsSearchSchema, input)

describe("settingsSearchSchema — tab field", () => {
  it.each(SETTINGS_TABS)("accepts the readable tab id %s", (tab) => {
    expect(parse({ tab }).tab).toBe(tab)
  })

  it.each([
    [0, SETTINGS_TAB.GENERAL],
    [1, SETTINGS_TAB.ACCOUNT],
    [2, SETTINGS_TAB.SECURITY],
    [3, SETTINGS_TAB.NOTIFICATIONS],
    [4, SETTINGS_TAB.SESSIONS],
    [5, SETTINGS_TAB.INTEGRATIONS],
  ])("maps the legacy numeric index %s to its original tab", (index, expected) => {
    expect(parse({ tab: index }).tab).toBe(expected)
    expect(parse({ tab: String(index) }).tab).toBe(expected)
  })

  it("returns the default Account tab when the key is missing entirely", () => {
    expect(parse({}).tab).toBe(SETTINGS_TAB.ACCOUNT)
  })

  it("preserves undefined when tab is explicitly undefined (consumer applies the default)", () => {
    expect(parse({ tab: undefined }).tab).toBeUndefined()
  })

  it.each([["abc"], [-1], [6], [999], [0.5], [1.5], [4.5], [Number.NaN], [true], [null], [{}]])(
    "falls back to the default tab for %s",
    (tab) => {
      expect(parse({ tab }).tab).toBe(DEFAULT_SETTINGS_TAB)
    }
  )

  it.each([
    ["1.5", SETTINGS_TAB.ACCOUNT],
    ["2suffix", SETTINGS_TAB.SECURITY],
    [" 4 ", SETTINGS_TAB.SESSIONS],
  ])("preserves parseInt compatibility for string tab=%s", (tab, expected) => {
    expect(parse({ tab }).tab).toBe(expected)
  })

  it("treats tab ids case-sensitively", () => {
    expect(resolveSettingsTab("Security")).toBe(DEFAULT_SETTINGS_TAB)
  })
})

describe("settingsSearchSchema — edit field", () => {
  it.each([["1"], [1]])("normalises edit=%s to the string flag", (edit) => {
    expect(parse({ edit }).edit).toBe("1")
  })

  it.each([["0"], [0], ["true"], [true], [null]])("drops an invalid edit value %s", (edit) => {
    expect(parse({ edit }).edit).toBeUndefined()
  })

  it("is shared with the legacy /profile search schema", () => {
    expect(v.parse(profileSearchSchema, { edit: 1 })).toEqual({ edit: "1" })
    expect(v.parse(profileSearchSchema, { edit: "yes" })).toEqual({ edit: undefined })
    expect(v.parse(editSearchField, "1")).toBe("1")
  })
})

describe("settingsSearchSchema — spotify field", () => {
  it("preserves spotify=connected (Spotify OAuth callback success)", () => {
    expect(parse({ spotify: "connected" }).spotify).toBe("connected")
  })

  it("preserves spotify=error (Spotify OAuth callback failure)", () => {
    expect(parse({ spotify: "error" }).spotify).toBe("error")
  })

  it("returns undefined when spotify is missing", () => {
    expect(parse({}).spotify).toBeUndefined()
  })

  it("does not interact with the other fields (orthogonal params)", () => {
    const result = parse({ tab: "security", edit: "1", spotify: "connected" })
    expect(result).toEqual({ tab: "security", edit: "1", spotify: "connected" })
  })
})

describe("SETTINGS_TAB constants", () => {
  it("puts Account first as the default tab", () => {
    expect(SETTINGS_TABS[0]).toBe(SETTINGS_TAB.ACCOUNT)
    expect(DEFAULT_SETTINGS_TAB).toBe("account")
  })

  it("keeps the documented display order", () => {
    expect(SETTINGS_TABS).toEqual([
      "account",
      "general",
      "security",
      "notifications",
      "sessions",
      "integrations",
    ])
  })

  it("constants are unique (no aliasing)", () => {
    const values = Object.values(SETTINGS_TAB)
    expect(new Set(values).size).toBe(values.length)
    expect(new Set(SETTINGS_TABS)).toEqual(new Set(values))
  })
})
