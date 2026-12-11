import { expect, test } from "./test"
import { useMockApi } from "./utils/mockApi"

test("profile grid remains responsive at mobile, tablet, and desktop widths", async ({ page }) => {
  const { login } = await useMockApi(page)
  await login(page)

  // The profile is the default Settings "Account" tab; its details form a
  // one-column list on phones and two columns from the small breakpoint up.
  await page.goto("/settings", { waitUntil: "domcontentloaded" })
  await page.waitForURL(/\/settings$/)
  await page.waitForFunction(() => window.__APP_HYDRATED === true, null, { timeout: 15_000 })

  const profileGrid = page.locator('[data-testid="profile-root"] dl.grid.grid-cols-1')
  await expect(profileGrid).toHaveCount(1)
  const columns = profileGrid.locator(":scope > div")
  await expect(columns.nth(1)).toBeVisible()

  for (const { width, layout } of [
    { width: 390, layout: "stacked" },
    { width: 768, layout: "columns" },
    { width: 1440, layout: "columns" },
  ] as const) {
    await page.setViewportSize({ width, height: 900 })
    await expect
      .poll(async () => {
        const left = await columns.nth(0).boundingBox()
        const right = await columns.nth(1).boundingBox()
        const viewportWidth = await page.evaluate(() => document.documentElement.clientWidth)
        if (!left || !right) return false

        const fitsViewport =
          left.x >= -1 &&
          right.x >= -1 &&
          left.x + left.width <= viewportWidth + 1 &&
          right.x + right.width <= viewportWidth + 1
        const matchesLayout =
          layout === "stacked"
            ? Math.abs(left.x - right.x) <= 1 && right.y >= left.y + left.height - 1
            : right.x >= left.x + left.width - 1 && Math.abs(left.y - right.y) <= 1

        return fitsViewport && matchesLayout
      })
      .toBe(true)
  }
})
