import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { URL } from "node:url"
import test from "node:test"

test("SearchDialog focus regression uses the real seeded browser and keyboard", async () => {
  const spec = await readFile(
    new URL("./search-dialog-keyboard.live.spec.ts", import.meta.url),
    "utf8"
  )
  const config = await readFile(new URL("../../playwright.live.config.ts", import.meta.url), "utf8")
  const dialog = await readFile(
    new URL("../../src/components/search/SearchDialog.tsx", import.meta.url),
    "utf8"
  )
  assert.match(config, /testDir:\s*["']\.\/tests\/e2e-live["']/u)
  assert.match(config, /name:\s*["']desktop["']/u)
  assert.match(config, /name:\s*["']mobile["']/u)
  assert.match(
    dialog,
    /const showResults = query\.length >= 2 && query === debouncedQuery/u,
    "one typed character never starts a search request"
  )
  assert.match(
    dialog,
    /const signedOut = useAuthStore\(\(state\) => !state\.loading && state\.user === null\)/u,
    "tracks settled sign-out so signed-out visitors never start a server search request"
  )
  assert.match(
    dialog,
    /const owner = useAuthStore\(getConfirmedUserId\)\s+const hasUser = owner !== null/u,
    "waits for a confirmed account so signed-out visitors never start a server search request"
  )
  assert.match(
    dialog,
    /const account = owner \?\? \(signedOut \? "" : null\)/u,
    "distinguishes unverified accounts from settled sign-out before searching"
  )
  assert.match(
    dialog,
    /const verifying = account !== typedBy/u,
    "marks unverified accounts as verifying so they never start a server search request"
  )
  assert.match(
    dialog,
    /enabled:\s*showResults && !verifying && hasUser,/u,
    "signed-out visitors and unverified accounts never start a server search request"
  )
  assert.match(
    dialog,
    /if \(open\) \{\s*requestAnimationFrame\([^\n]*\n\s*\} else \{\s*setQuery\(""\)/u,
    "closing the dialog empties the query, so a closed dialog never searches"
  )
  assert.match(dialog, /active:\s*open,\s*returnFocus:\s*true/u)
  assert.match(spec, /loginAs\(page,\s*["']student["']\)/u)
  assert.match(spec, /addInitScript[\s\S]*ue:deferred-global-overlays-ready/u)
  assert.match(spec, /waitForFunction/u)
  assert.match(spec, /#navbar-logo-link/u)
  assert.match(spec, /keyboard\.press\(["']Control\+k["']\)/u)
  assert.match(spec, /keyboard\.type\(["']x["']\)/u)
  assert.match(spec, /keyboard\.press\(["']Tab["']\)[\s\S]*expect\(clear\)\.toBeFocused\(\)/u)
  assert.match(
    spec,
    /keyboard\.press\(["']Shift\+Tab["']\)[\s\S]*expect\(clear\)\.toBeFocused\(\)/u
  )
  assert.match(
    spec,
    /keyboard\.press\(["']Escape["']\)[\s\S]*toHaveCount\(0\)[\s\S]*expect\(originalFocus\)\.toBeFocused\(\)/u
  )
  assert.doesNotMatch(
    spec,
    /fireEvent|\.route\(|route\.fulfill|test\.skip|waitForTimeout|focus-trap/u
  )
})

test("compact account menu keyboard acceptance covers expanded, compact and narrow navbars", async () => {
  const spec = await readFile(
    new URL("./search-dialog-keyboard.live.spec.ts", import.meta.url),
    "utf8"
  )
  const menu = await readFile(
    new URL("../../src/components/navbar/UserMenu.tsx", import.meta.url),
    "utf8"
  )
  const accountMenu = await readFile(
    new URL("../../src/components/navbar/AccountMenu.tsx", import.meta.url),
    "utf8"
  )
  const settingsSchema = await readFile(
    new URL("../../src/features/settings/schema.ts", import.meta.url),
    "utf8"
  )
  const ruNavigation = JSON.parse(
    await readFile(new URL("../../src/i18n/locales/ru/navigation.json", import.meta.url), "utf8")
  )
  const pill = await readFile(
    new URL("../../src/components/navbar/NavbarPill.tsx", import.meta.url),
    "utf8"
  )
  const seed = await readFile(
    new URL("../../../scripts/seed_demo_data.py", import.meta.url),
    "utf8"
  )
  const start = spec.indexOf('test("compact navbar preserves native account menu keyboard access"')
  const compact = spec.slice(start, spec.indexOf('test.describe("controlled full-text search"'))
  assert.ok(start >= 0 && compact.length > 0)
  assert.equal((spec.match(/\btest\("/gu) ?? []).length, 5, "retain the same five live cases")
  assert.match(pill, /"h-full max-w-none rounded-none"/u)
  assert.match(pill, /isCompact && isPhone \? "w-\[calc\(100%-1rem\)\]" : "w-full"/u)
  // The header keeps only the avatar trigger; identity and actions live in the menu.
  assert.match(menu, /<AccountMenu\b/u)
  assert.doesNotMatch(menu, /navbar-user-name|navbar-settings-btn|@container\/profile-actions/u)
  assert.match(accountMenu, /ACCOUNT_MENU_TRIGGER_ID = "navbar-account-btn"/u)
  assert.match(accountMenu, /ACCOUNT_MENU_ID = "navbar-account-menu"/u)
  assert.match(accountMenu, /<ActionMenu\b/u)
  // Account opens the default Settings tab; Settings opens the General tab.
  assert.match(accountMenu, /account: \{ to: "\/settings", search: \{ tab: "account" \} \}/u)
  assert.match(accountMenu, /settings: \{ to: "\/settings", search: \{ tab: "general" \} \}/u)
  assert.doesNotMatch(accountMenu, /"\/profile"/u)
  assert.match(settingsSchema, /ACCOUNT: "account",\s*GENERAL: "general",/u)
  assert.match(settingsSchema, /SETTINGS_TABS = \[\s*SETTINGS_TAB\.ACCOUNT,/u)
  assert.match(settingsSchema, /DEFAULT_SETTINGS_TAB: SettingsTab = SETTINGS_TABS\[0\]/u)
  assert.equal(ruNavigation.aria.accountMenu, "Меню аккаунта")
  assert.deepEqual(
    [ruNavigation.menu.account, ruNavigation.menu.settings, ruNavigation.menu.logout],
    ["Аккаунт", "Настройки", "Выйти"]
  )
  assert.match(seed, /full_name="Тест Студентов"/u)
  assert.match(compact, /setViewportSize\(\{ width: 1920, height: 900 \}\)/u)
  assert.match(compact, /await page\.evaluate\(\(\) => document\.fonts\.ready\)/u)
  assert.match(compact, /toHaveAttribute\("lang", "ru"\)/u)
  assert.match(
    compact,
    /await page\s*\.context\(\)\s*\.addCookies\(\[\s*\{ name: "ue:language", value: "ru", url: new URL\(page\.url\(\)\)\.origin \},?\s*\]\)/u
  )
  assert.match(
    compact,
    /await page\.addInitScript\(\(\) => window\.localStorage\.setItem\("ue:language", "ru"\)\)/u
  )
  assert.equal((compact.match(/addCookies\(/gu) ?? []).length, 1)
  assert.equal((compact.match(/localStorage\.setItem\(/gu) ?? []).length, 1)
  assert.equal(
    (compact.match(/waitForFunction\(\(\) => window\.__APP_HYDRATED === true\)/gu) ?? []).length,
    4
  )
  assert.equal((compact.match(/toHaveAttribute\("lang", "ru"\)/gu) ?? []).length, 4)
  assert.match(compact, /#navbar-account-btn/u)
  assert.match(compact, /#navbar-account-menu/u)
  assert.match(compact, /expect\(navbar\.locator\("\.navbar-user-name"\)\)\.toHaveCount\(0\)/u)
  assert.match(compact, /expect\(navbar\.locator\("#navbar-settings-btn"\)\)\.toHaveCount\(0\)/u)
  assert.equal(
    (compact.match(/expect\(account\)\.toHaveAccessibleName\("Меню аккаунта"\)/gu) ?? []).length,
    2,
    "the expanded and narrow navbars both expose the localized trigger name"
  )
  assert.match(compact, /expect\(account\)\.toHaveAttribute\("aria-haspopup", "menu"\)/u)
  assert.equal(
    (compact.match(/toHaveAccessibleDescription\(\/Тест Студентов\/u\)/gu) ?? []).length,
    2,
    "the menu is described by the seeded identity in both widths"
  )
  // Expanded: Tab reaches the trigger, Enter opens, the arrows/Home/End move, Escape returns.
  assert.match(
    compact,
    /await notifications\.focus\(\)[\s\S]*?keyboard\.press\("Tab"\)[\s\S]*?expect\(account\)\.toBeFocused\(\)[\s\S]*?keyboard\.press\("Enter"\)[\s\S]*?expect\(menu\)\.toBeVisible\(\)[\s\S]*?keyboard\.press\("ArrowDown"\)[\s\S]*?expect\(accountItem\)\.toBeFocused\(\)[\s\S]*?keyboard\.press\("End"\)[\s\S]*?expect\(logoutItem\)\.toBeFocused\(\)[\s\S]*?keyboard\.press\("Home"\)[\s\S]*?expect\(accountItem\)\.toBeFocused\(\)[\s\S]*?keyboard\.press\("Escape"\)[\s\S]*?expect\(menu\)\.toHaveCount\(0\)[\s\S]*?expect\(account\)\.toBeFocused\(\)/u
  )
  // Compact: the trigger stays enabled, ArrowUp opens on the last item, Enter
  // opens Settings → General.
  assert.match(
    compact,
    /window\.scrollTo\(0, 180\)[\s\S]*?expect\(account\)\.toBeEnabled\(\)[\s\S]*?keyboard\.press\("ArrowUp"\)[\s\S]*?expect\(logoutItem\)\.toBeFocused\(\)[\s\S]*?window\.scrollTo\(0, 180\)[\s\S]*?expect\(logoutItem\)\.toBeFocused\(\)[\s\S]*?keyboard\.press\("ArrowUp"\)[\s\S]*?expect\(settingsItem\)\.toBeFocused\(\)[\s\S]*?keyboard\.press\("Enter"\)[\s\S]*?expect\.poll\(readLocation\)\.toBe\("\/settings\?tab=general"\)/u
  )
  // Path plus query: the Settings tab is part of the asserted destination.
  assert.match(
    compact,
    /const readLocation = \(\) => page\.url\(\)\.slice\(new URL\(page\.url\(\)\)\.origin\.length\)/u
  )
  assert.match(compact, /expect\.soft\(afterScroll\.scrollY\)\.toBeGreaterThan\(24\)/u)
  for (const field of ["disabled", "expanded"]) {
    assert.ok(compact.includes(`expect.soft(afterScroll.${field}).toBe(false)`))
  }
  assert.match(compact, /expect\.soft\(afterScroll\.focus\)\.toBe\("account"\)/u)
  assert.match(compact, /expect\.soft\(insideMenu\.focus\)\.toBe\("menuitem"\)/u)
  const narrow = compact.slice(compact.indexOf("await page.setViewportSize({ width: 1440"))
  assert.match(narrow, /toBeGreaterThanOrEqual\(44\)[\s\S]*?toBeGreaterThanOrEqual\(44\)/u)
  assert.match(
    narrow,
    /await account\.focus\(\)[\s\S]*?keyboard\.press\("ArrowDown"\)[\s\S]*?expect\(accountItem\)\.toBeFocused\(\)[\s\S]*?keyboard\.press\("Enter"\)[\s\S]*?expect\(menu\)\.toHaveCount\(0\)[\s\S]*?expect\.poll\(readLocation\)\.toBe\("\/settings"\)/u
  )
  // The Account item reaches Settings → Account; no header path opens /profile.
  assert.doesNotMatch(compact, /\/profile"/u)
  assert.doesNotMatch(
    compact,
    /if\s*\(|\.isVisible\(|\.blur\(|preventScroll|name\.focus\(|settings\.focus\(|test\.skip|test\.slow|setTimeout|waitForTimeout|\.route\(|page\.request\.(?:post|put|patch|delete)|\.style\s*=/u
  )
})
