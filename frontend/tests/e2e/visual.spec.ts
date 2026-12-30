import { expect, test } from "./test"
import type { Page } from "@playwright/test"
import { useMockApi } from "./utils/mockApi"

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

test.describe("Visual regression tests", () => {
  // Restrict to chromium to prevent minor font/layout rendering variations between browser engines
  test.skip(({ browserName }) => browserName !== "chromium", "Visual tests are chromium-only")
  // Linux baselines run only in the advisory Linux visual job, which opts in;
  // every other Linux e2e run keeps skipping this suite.
  test.skip(
    process.platform !== "win32" &&
      !(process.platform === "linux" && process.env.VISUAL_LINUX_E2E === "true"),
    "Visual baselines run on Windows, and on Linux only with VISUAL_LINUX_E2E=true"
  )
  // Baselines render clocks and countdowns, and the stands and CI run in UTC.
  test.use({ timezoneId: "UTC" })

  test.beforeEach(async ({ page }) => {
    // Freeze time to Saturday, June 27, 2026, matching the baseline creation date
    await page.clock.install({ time: new Date("2026-06-27T10:00:00Z") })
  })

  test("dashboard page matches snapshot", async ({ page }) => {
    const { login } = await useMockApi(page)
    await login(page)

    await waitForVisualReady(page, "main h1")

    await expect(page).toHaveScreenshot("dashboard.png", {
      maxDiffPixelRatio: 0.005, // 0.5% threshold
      animations: "disabled",
    })
  })

  test("news page matches snapshot", async ({ page }) => {
    const { login } = await useMockApi(page)
    await login(page)

    await page.goto("/news")
    await page.waitForURL(/\/news$/)
    await waitForVisualReady(page, "main h1")

    await expect(page).toHaveScreenshot("news-list.png", {
      maxDiffPixelRatio: 0.005, // 0.5% threshold
      animations: "disabled",
    })
  })

  test("schedule page matches snapshot", async ({ page }) => {
    const { login } = await useMockApi(page)
    await login(page)

    await page.goto("/schedule")
    await page.waitForURL(/\/schedule$/)
    await waitForVisualReady(page, "main h1")

    await expect(page).toHaveScreenshot("schedule.png", {
      maxDiffPixelRatio: 0.005, // 0.5% threshold
      animations: "disabled",
    })
  })

  test("messenger page matches snapshot", async ({ page }) => {
    const { login } = await useMockApi(page)
    await login(page)

    await page.goto("/messenger")
    await page.waitForURL(/\/messenger$/)
    await waitForVisualReady(page, "main h1")
    await page.waitForFunction(() => {
      const nodes = Array.from(document.querySelectorAll('main [role="status"] > div'))
      return (
        nodes.length >= 2 &&
        nodes.every((element) => {
          const style = getComputedStyle(element)
          return (
            style.opacity === "1" &&
            (style.transform === "none" || style.transform === "matrix(1, 0, 0, 1, 0, 0)")
          )
        })
      )
    })

    await expect(page).toHaveScreenshot("messenger.png", {
      maxDiffPixelRatio: 0.005, // 0.5% threshold
      animations: "disabled",
    })
  })

  test("profile page matches snapshot", async ({ page }) => {
    const { login } = await useMockApi(page)
    await login(page)

    await page.goto("/settings")
    await page.waitForURL(/\/settings$/)
    await waitForVisualReady(page, '[data-testid="settings-root"]')

    await expect(page).toHaveScreenshot("profile.png", {
      maxDiffPixelRatio: 0.005, // 0.5% threshold
      animations: "disabled",
    })
  })
})
