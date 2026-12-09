import { expect, test } from "./test"
import type { Page } from "@playwright/test"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import path from "node:path"

/**
 * Visual regression tests — W24 pixel-perfect snapshots.
 *
 * Covers 5 key authenticated pages at two viewports:
 *   - Desktop 1280×720
 *   - Mobile  375×812  (iPhone-style)
 *
 * Strategy:
 *   - Mocked API so no real backend required.
 *   - Chromium on Windows, plus Linux when VISUAL_LINUX_E2E=true (matching visual.spec.ts).
 *   - Clock frozen and timezone pinned to UTC so date-dependent UI is deterministic.
 *   - Deterministic readiness waits on __APP_HYDRATED, document.fonts.ready, and visible content.
 */

// Read axe source path for future a11y integration — not used here but keeps
// the import path pattern consistent with a11y-cdn-axe.spec.ts.
const AXE_SOURCE_PATH = path.resolve(
  fileURLToPath(import.meta.url),
  "../../../node_modules/axe-core/axe.min.js"
)
// Verify the path resolves at module load so spec fails fast if node_modules
// is not installed rather than hanging mid-test.
readFileSync(AXE_SOURCE_PATH, "utf-8").slice(0, 1) // existence check only

// Minimal mock-API import (login helper) — mirrors visual.spec.ts pattern.
import { useMockApi } from "./utils/mockApi"

const SNAPSHOT_OPTS = {
  maxDiffPixelRatio: 0.0, // 0.0% pixel threshold (strict)
  animations: "disabled" as const,
}

const SKIP_PLATFORM =
  process.platform !== "win32" &&
  !(process.platform === "linux" && process.env.VISUAL_LINUX_E2E === "true")

async function waitForVisualReady(page: Page, contentSelector: string): Promise<void> {
  await page.waitForFunction(() => window.__APP_HYDRATED === true)
  await expect(page.locator(contentSelector).first()).toBeVisible({ timeout: 15_000 })
  await page.evaluate(async () => {
    await document.fonts.ready
    await new Promise<void>((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
    )
  })
}

// ─── Desktop viewport ──────────────────────────────────────────────────────
test.describe("Visual regression — desktop (1280×720)", () => {
  test.skip(
    ({ browserName }) => browserName !== "chromium",
    "Snapshot baselines are Chromium-only (font rendering varies across engines)"
  )
  test.skip(
    SKIP_PLATFORM,
    "Visual baselines run on Windows, and on Linux only with VISUAL_LINUX_E2E=true"
  )

  test.use({ viewport: { width: 1280, height: 720 }, timezoneId: "UTC" })

  test.beforeEach(async ({ page }) => {
    // Freeze clock to a deterministic date so date-dependent widgets are stable.
    await page.clock.install({ time: new Date("2026-06-27T10:00:00Z") })
  })

  test("dashboard page matches desktop snapshot", async ({ page }) => {
    const { login } = await useMockApi(page)
    await login(page)

    await waitForVisualReady(page, "main h1, main")

    await expect(page).toHaveScreenshot("vr-desktop-dashboard.png", SNAPSHOT_OPTS)
  })

  test("events page matches desktop snapshot", async ({ page }) => {
    const { login } = await useMockApi(page)
    await login(page)

    await page.goto("/events")
    await page.waitForURL(/\/events$/)
    await waitForVisualReady(page, "main h1, main")

    await expect(page).toHaveScreenshot("vr-desktop-events.png", SNAPSHOT_OPTS)
  })

  test("messenger page matches desktop snapshot", async ({ page }) => {
    const { login } = await useMockApi(page)
    await login(page)

    await page.goto("/messenger")
    await page.waitForURL(/\/messenger$/)
    await waitForVisualReady(page, "main")

    await expect(page).toHaveScreenshot("vr-desktop-chat.png", SNAPSHOT_OPTS)
  })

  test("profile page matches desktop snapshot", async ({ page }) => {
    const { login } = await useMockApi(page)
    await login(page)

    await page.goto("/settings")
    await page.waitForURL(/\/settings$/)
    await waitForVisualReady(page, '[data-testid="settings-root"], main')

    await expect(page).toHaveScreenshot("vr-desktop-profile.png", SNAPSHOT_OPTS)
  })

  test("schedule page matches desktop snapshot", async ({ page }) => {
    const { login } = await useMockApi(page)
    await login(page)

    await page.goto("/schedule")
    await page.waitForURL(/\/schedule$/)
    await waitForVisualReady(page, "main h1, main")

    await expect(page).toHaveScreenshot("vr-desktop-schedule.png", SNAPSHOT_OPTS)
  })
})

// ─── Mobile viewport ───────────────────────────────────────────────────────
test.describe("Visual regression — mobile (375×812)", () => {
  test.skip(({ browserName }) => browserName !== "chromium", "Snapshot baselines are Chromium-only")
  test.skip(
    SKIP_PLATFORM,
    "Visual baselines run on Windows, and on Linux only with VISUAL_LINUX_E2E=true"
  )

  test.use({ viewport: { width: 375, height: 812 }, timezoneId: "UTC" })

  test.beforeEach(async ({ page }) => {
    await page.clock.install({ time: new Date("2026-06-27T10:00:00Z") })
  })

  test("dashboard page matches mobile snapshot", async ({ page }) => {
    const { login } = await useMockApi(page)
    await login(page)

    await waitForVisualReady(page, "main h1, main")

    await expect(page).toHaveScreenshot("vr-mobile-dashboard.png", SNAPSHOT_OPTS)
  })

  test("events page matches mobile snapshot", async ({ page }) => {
    const { login } = await useMockApi(page)
    await login(page)

    await page.goto("/events")
    await page.waitForURL(/\/events$/)
    await waitForVisualReady(page, "main h1, main")

    await expect(page).toHaveScreenshot("vr-mobile-events.png", SNAPSHOT_OPTS)
  })

  test("messenger page matches mobile snapshot", async ({ page }) => {
    const { login } = await useMockApi(page)
    await login(page)

    await page.goto("/messenger")
    await page.waitForURL(/\/messenger$/)
    await waitForVisualReady(page, "main")

    await expect(page).toHaveScreenshot("vr-mobile-chat.png", SNAPSHOT_OPTS)
  })

  test("profile page matches mobile snapshot", async ({ page }) => {
    const { login } = await useMockApi(page)
    await login(page)

    await page.goto("/settings")
    await page.waitForURL(/\/settings$/)
    await waitForVisualReady(page, '[data-testid="settings-root"], main')

    await expect(page).toHaveScreenshot("vr-mobile-profile.png", SNAPSHOT_OPTS)
  })

  test("schedule page matches mobile snapshot", async ({ page }) => {
    const { login } = await useMockApi(page)
    await login(page)

    await page.goto("/schedule")
    await page.waitForURL(/\/schedule$/)
    await waitForVisualReady(page, "main h1, main")

    await expect(page).toHaveScreenshot("vr-mobile-schedule.png", SNAPSHOT_OPTS)
  })
})
