import { expect, test, type Page } from "./test"
import { useMockApi } from "./utils/mockApi"
import { assertControlTarget } from "./utils/targetSize"

/**
 * What reaches past the sides of the window: the page's extra scroll width, and
 * the Account panel's elements outside it, which a clipping ancestor would hide
 * without any scroll width.
 */
async function sidewaysOverflow(page: Page) {
  return page.evaluate(() => {
    const viewport = document.documentElement.clientWidth
    const panel = document.querySelector('[data-testid="profile-root"]')
    if (!panel) throw new Error("the Account panel is missing")
    const scrollWidth = Math.max(document.documentElement.scrollWidth, document.body.scrollWidth)
    return {
      // One CSS pixel of tolerance absorbs sub-pixel rounding.
      page: Math.max(0, scrollWidth - viewport - 1),
      elements: Array.from(panel.querySelectorAll("*"))
        .filter((element) => {
          const box = element.getBoundingClientRect()
          return box.width > 0 && (box.left < -1 || box.right > viewport + 1)
        })
        .map((element) => element.outerHTML.slice(0, 120)),
    }
  })
}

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

// 720x450 is a 1440x900 window at 200 % browser zoom (WCAG 1.4.10, reflow).
test("the Account tab reflows at 200 % zoom without sideways scrolling, also while editing", async ({
  page,
}) => {
  await page.setViewportSize({ width: 720, height: 450 })
  const { login } = await useMockApi(page, { language: "ru" })
  await login(page)
  await page.goto("/settings?tab=account", { waitUntil: "domcontentloaded" })
  await page.waitForFunction(() => window.__APP_HYDRATED === true, null, { timeout: 15_000 })

  const panel = page.getByRole("tabpanel")
  const edit = panel.getByRole("button", { name: "Редактировать", exact: true })
  await expect(edit).toBeVisible()
  await expect.poll(() => sidewaysOverflow(page)).toEqual({ page: 0, elements: [] })

  await edit.focus()
  await page.keyboard.press("Enter")
  const save = panel.getByRole("button", { name: "Сохранить", exact: true })
  const cancel = panel.getByRole("button", { name: "Отмена", exact: true })
  await assertControlTarget(save, "200 % zoom: save")
  await assertControlTarget(cancel, "200 % zoom: cancel")
  await expect.poll(() => sidewaysOverflow(page)).toEqual({ page: 0, elements: [] })

  await cancel.focus()
  await page.keyboard.press("Enter")
  await expect(edit).toBeVisible()
})
