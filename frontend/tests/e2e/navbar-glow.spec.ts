import { expect, test } from "./test"
import { useMockApi } from "./utils/mockApi"

// R12: inspect the actual navbar and compact pill after a real scroll. This
// checks computed shadows, not the visual/aesthetic approval of the navbar.
for (const theme of ["light", "dark"] as const) {
  test(`navbar shell and compact pill have no shadow after scroll in ${theme}`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.emulateMedia({ colorScheme: theme, reducedMotion: "reduce" })
    const mock = await useMockApi(page, { authenticated: true, language: "ru" })
    await page.addInitScript((mode) => localStorage.setItem("ue-mode", mode), theme)
    const baseURL = test.info().project.use.baseURL ?? "http://127.0.0.1:5173"
    await page.context().addCookies([{ name: "ue-mode", value: theme, url: baseURL }])
    await mock.login(page)
    await page.waitForFunction(() => window.__APP_HYDRATED === true)
    await expect(page.locator("html")).toHaveAttribute("data-color-scheme", theme)
    // The URL can change before the router has rendered the Dashboard and
    // restored its scroll. Wait for the route content and its layout frames.
    await expect(page.locator(".dashboard-theme h1")).toBeVisible()
    await page.evaluate(
      () =>
        new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
        )
    )

    const navbar = page.locator("nav.vt-navbar")
    const pill = navbar.locator(":scope > div")
    await expect(navbar).toBeVisible()
    await expect(pill).toHaveCount(1)

    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 844 })
      await page.evaluate(() => window.scrollTo(0, 0))
      await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(0)
      await expect
        .poll(() =>
          pill.evaluate((element) =>
            element.classList.contains("rounded-[var(--navbar-pill-radius)]")
          )
        )
        .toBe(false)
      await page.evaluate(() => window.scrollTo(0, 400))
      await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(80)
      await expect
        .poll(() =>
          pill.evaluate((element) =>
            element.classList.contains("rounded-[var(--navbar-pill-radius)]")
          )
        )
        .toBe(true)

      for (const element of [navbar, pill]) {
        const shadows = await element.evaluate((node) => ({
          element: getComputedStyle(node).boxShadow,
          before: getComputedStyle(node, "::before").boxShadow,
          after: getComputedStyle(node, "::after").boxShadow,
        }))
        expect(shadows, `${width}px ${theme} navbar shadows`).toEqual({
          element: "none",
          before: "none",
          after: "none",
        })
      }
    }
  })
}
