import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { readFile } from "node:fs/promises"
import process from "node:process"
import { fileURLToPath, URL } from "node:url"
import test from "node:test"
import {
  BOTTOM_NAVIGATION_HIDDEN_FROM_WIDTH,
  MINIMUM_REGISTRATION_WINDOW_MS,
  TABLET_VIEWPORT,
  bottomNavigationExpected,
  promptGeometryVerdict,
  selectRegistrableEvent,
} from "./push-permission-prompt-geometry.decisions.mjs"

const SPEC_FILE = "push-permission-prompt-geometry.live.spec.ts"
const specUrl = new URL(`./${SPEC_FILE}`, import.meta.url)
const mockedSpecUrl = new URL("../e2e/push-context-geometry.spec.ts", import.meta.url)
const promptUrl = new URL("../../src/components/pwa/InstallPrompt.tsx", import.meta.url)
const bottomNavUrl = new URL("../../src/components/layout/MobileBottomNav.tsx", import.meta.url)
const registrationUrl = new URL("../../src/hooks/useEventRegistration.ts", import.meta.url)
const systemLocaleUrl = new URL("../../src/i18n/locales/ru/system.json", import.meta.url)
const navigationLocaleUrl = new URL("../../src/i18n/locales/ru/navigation.json", import.meta.url)
const eventsLocaleUrl = new URL("../../src/i18n/locales/ru/events.json", import.meta.url)

// The signed-stand repeat of the mocked push-context geometry, checked with the same
// decision functions the live spec applies to the real layout.

test("every project checks its own width and then the 768 px tablet width", () => {
  assert.equal(BOTTOM_NAVIGATION_HIDDEN_FROM_WIDTH, 768)
  assert.deepEqual(TABLET_VIEWPORT, { width: 768, height: 1024 })
  assert.equal(Object.isFrozen(TABLET_VIEWPORT), true)
  assert.equal(bottomNavigationExpected(390), true)
  assert.equal(bottomNavigationExpected(767), true)
  assert.equal(bottomNavigationExpected(768), false)
  assert.equal(bottomNavigationExpected(1440), false)
})

test("the prompt must fit the viewport and clear the visible bottom navigation", () => {
  const mobile = { width: 390, height: 844 }
  const desktop = { width: 1440, height: 900 }
  const mobilePanel = { left: 16, top: 400, right: 374, bottom: 764 }
  assert.deepEqual(promptGeometryVerdict(mobilePanel, mobile, 780), {
    insideViewport: true,
    clearsNavigation: true,
  })
  assert.deepEqual(promptGeometryVerdict(mobilePanel, mobile, 764), {
    insideViewport: true,
    clearsNavigation: true,
  })
  assert.deepEqual(promptGeometryVerdict(mobilePanel, mobile, 763.5), {
    insideViewport: true,
    clearsNavigation: false,
  })
  assert.deepEqual(promptGeometryVerdict(mobilePanel, mobile, null), {
    insideViewport: true,
    clearsNavigation: false,
  })
  const desktopPanel = { left: 1032, top: 500, right: 1416, bottom: 876 }
  assert.deepEqual(promptGeometryVerdict(desktopPanel, desktop, null), {
    insideViewport: true,
    clearsNavigation: true,
  })
  assert.deepEqual(promptGeometryVerdict(desktopPanel, desktop, 836), {
    insideViewport: true,
    clearsNavigation: false,
  })
  for (const panel of [
    { left: -1, top: 400, right: 374, bottom: 764 },
    { left: 16, top: -0.5, right: 374, bottom: 764 },
    { left: 16, top: 400, right: 390.5, bottom: 764 },
    { left: 16, top: 400, right: 374, bottom: 845 },
  ]) {
    assert.equal(promptGeometryVerdict(panel, mobile, 780).insideViewport, false)
  }
  for (const [panel, viewport] of [
    [null, mobile],
    [{ left: 16, top: 400, right: 16, bottom: 764 }, mobile],
    [{ left: 16, top: Number.NaN, right: 374, bottom: 764 }, mobile],
    [mobilePanel, null],
    [mobilePanel, { width: 0, height: 844 }],
  ]) {
    assert.deepEqual(promptGeometryVerdict(panel, viewport, 780), {
      insideViewport: false,
      clearsNavigation: false,
    })
  }
})

test("the scenario registers only for an active, unjoined event that stays open", () => {
  const now = Date.parse("2026-12-03T10:00:00Z")
  const hourLater = new Date(now + MINIMUM_REGISTRATION_WINDOW_MS).toISOString()
  const soon = new Date(now + MINIMUM_REGISTRATION_WINDOW_MS - 1).toISOString()
  assert.equal(
    selectRegistrableEvent(
      [
        null,
        { id: "", is_active: true, ends_at: hourLater },
        { id: "inactive", is_active: false, ends_at: hourLater },
        { id: "joined", is_active: true, is_registered: true, ends_at: hourLater },
        { id: "closing", is_active: true, ends_at: soon },
        { id: "unparsable", is_active: true, ends_at: "tomorrow" },
        { id: "open", is_active: true, is_registered: false, ends_at: hourLater },
        { id: "later", is_active: true, ends_at: hourLater },
      ],
      now
    ),
    "open"
  )
  assert.equal(selectRegistrableEvent([], now), null)
  assert.equal(selectRegistrableEvent(undefined, now), null)
})

test("the asserted labels, breakpoint and trigger match the shipped prompt", async () => {
  const [prompt, bottomNav, registration, systemLocale, navigationLocale, eventsLocale] =
    await Promise.all([
      readFile(promptUrl, "utf8"),
      readFile(bottomNavUrl, "utf8"),
      readFile(registrationUrl, "utf8"),
      readFile(systemLocaleUrl, "utf8"),
      readFile(navigationLocaleUrl, "utf8"),
      readFile(eventsLocaleUrl, "utf8"),
    ])
  const spec = await readFile(specUrl, "utf8")
  const installPrompt = JSON.parse(systemLocale).installPrompt
  const events = JSON.parse(eventsLocale).card.actions
  for (const label of [
    installPrompt.notificationsClose,
    installPrompt.allow,
    JSON.parse(navigationLocale).aria.mainNavigation,
    events.register,
    events.unregister,
  ]) {
    assert.ok(spec.includes(`name: "${label}"`), `spec does not assert ${label}`)
  }
  assert.match(prompt, /aria-label=\{t\("system:installPrompt\.notificationsClose"\)\}/u)
  assert.match(prompt, /notificationPermission === "default"/u)
  assert.match(
    prompt,
    /className="fixed bottom-\[calc\(var\(--bottom-nav-h\)\+var\(--safe-area-bottom\)\+1rem\)\]/u
  )
  assert.match(bottomNav, /aria-label=\{t\("navigation:aria\.mainNavigation"\)\}/u)
  assert.match(bottomNav, /\bmd:hidden\b/u)
  assert.match(registration, /if \(userId != null\) requestPushEducation\(String\(userId\)\)/u)
})

test("the live scenario repeats the mocked geometry checks on a real registration", async () => {
  const [spec, mockedSpec] = await Promise.all([
    readFile(specUrl, "utf8"),
    readFile(mockedSpecUrl, "utf8"),
  ])
  // The mocked source of the same checks still covers 360, 390, 768 and 1440 px.
  assert.match(mockedSpec, /\{ width: 768, height: 1024 \}/u)
  assert.match(
    mockedSpec,
    /expect\(box!\.y \+ box!\.height\)\.toBeLessThanOrEqual\(bottomNavBox!\.y\)/u
  )

  assert.match(spec, /import \{ test \} from "\.\/native-push-profile-fixtures"/u)
  assert.match(spec, /test\.use\(\{ channel: "chromium" \}\)/u)
  assert.match(spec, /test\.use\(\{ nativePushChannel: "chromium" \}\)/u)
  assert.match(
    spec,
    /await expectPromptFits\(page, closeButton, bottomNavigation\)\s+await expect\(page\.getByRole\("button", \{ name: "Разрешить"/u
  )
  assert.match(spec, /await page\.setViewportSize\(TABLET_VIEWPORT\)\s+await expectPromptFits\(/u)
  assert.match(spec, /\.toEqual\(\{ insideViewport: true, clearsNavigation: true \}\)/u)
  assert.match(spec, /new URL\(response\.url\(\)\)\.pathname === "\/api\/v1\/events\/attendance"/u)
  assert.match(spec, /"\/api\/v1\/events\/attendance", "DELETE"/u)
  assert.match(spec, /`\/api\/v1\/users\/\$\{encodeURIComponent\(createdUserId\)\}`/u)
  // Real browser state only: no subscription, grant, mocked API or patched push globals.
  assert.doesNotMatch(spec, /pushManager\.subscribe\(|grantPermissions/u)
  assert.doesNotMatch(spec, /page\.route\(|route\.fulfill\(|addInitScript|defineProperty/u)
  assert.doesNotMatch(spec, /loginAs\(page, "student"\)/u)
})

test("the live acceptance is collected and marked runnable in both Playwright projects", () => {
  const cwd = fileURLToPath(new URL("../../", import.meta.url))
  const cli = fileURLToPath(new URL("../../node_modules/@playwright/test/cli.js", import.meta.url))
  // Listing loads the real fixtures and config without connecting to a live stand.
  const result = spawnSync(
    process.execPath,
    [
      cli,
      "test",
      "--config=playwright.live.config.ts",
      `tests/e2e-live/${SPEC_FILE}`,
      "--list",
      "--forbid-only",
      "--reporter=json",
    ],
    {
      cwd,
      env: {
        ...process.env,
        TEST_PASSWORD: "p".repeat(24),
        LIVE_MAILPIT_URL: "http://127.0.0.1:25000",
      },
      encoding: "utf8",
      timeout: 30_000,
    }
  )
  assert.equal(result.error, undefined)
  assert.equal(result.status, 0, result.stderr)
  const report = JSON.parse(result.stdout)
  const tests = []
  const walk = (suite) => {
    for (const spec of suite.specs ?? []) {
      if (spec.file === SPEC_FILE) tests.push(...spec.tests)
    }
    for (const child of suite.suites ?? []) walk(child)
  }
  for (const suite of report.suites) walk(suite)
  assert.deepEqual(tests.map((entry) => entry.projectName).sort(), ["desktop", "mobile"])
  for (const entry of tests) {
    assert.equal(entry.expectedStatus, "passed")
    assert.deepEqual(entry.annotations, [])
  }
})
