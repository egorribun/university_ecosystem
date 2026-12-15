import { expect, test } from "./test"
import { useMockApi } from "./utils/mockApi"

// Selected route and the transient pressed surface are independent states.
// The API is mocked; live acceptance remains a separate requirement.
for (const theme of ["light", "dark"] as const) {
  for (const motion of ["reduce", "no-preference"] as const) {
    test(`bottom navigation shows held press feedback in ${theme} with ${motion} motion`, async ({
      page,
    }) => {
      await page.setViewportSize({ width: 390, height: 844 })
      await page.emulateMedia({ colorScheme: theme, reducedMotion: motion })
      const mock = await useMockApi(page, { authenticated: true, language: "ru" })
      await page.addInitScript((mode) => localStorage.setItem("ue-mode", mode), theme)
      const baseURL = test.info().project.use.baseURL ?? "http://127.0.0.1:5173"
      await page.context().addCookies([{ name: "ue-mode", value: theme, url: baseURL }])
      await mock.login(page)
      await page.waitForFunction(() => window.__APP_HYDRATED === true)
      await expect(page.locator("html")).toHaveAttribute("data-color-scheme", theme)
      // The login redirect enters /dashboard through a route view transition,
      // and its overlay is the hit target until it ends: a press that starts or
      // ends inside it lands on <html> and never becomes a click. The heading
      // renders inside that transition, so once it shows the transition has
      // begun and hover() waits for the link to be reachable again.
      await expect(page.getByRole("main").getByRole("heading", { level: 1 })).toBeVisible()

      const navigation = page.locator('nav:has(a[data-tab-key="/dashboard"])')
      for (const { width, from, to } of [
        { width: 390, from: "/dashboard", to: "/news" },
        { width: 360, from: "/news", to: "/dashboard" },
      ] as const) {
        await page.setViewportSize({ width, height: 844 })
        const selected = navigation.locator(`a[data-tab-key="${from}"]`)
        const target = navigation.locator(`a[data-tab-key="${to}"]`)
        await expect(selected).toHaveAttribute("aria-current", "page")
        await expect(target).not.toHaveAttribute("aria-current", "page")
        await target.hover()
        const resting = await target.evaluate(
          (element) => getComputedStyle(element).backgroundColor
        )
        await page.mouse.down()
        try {
          await expect
            .poll(() => target.evaluate((element) => element.matches(":active")))
            .toBe(true)
          const pressed = await target.evaluate(
            (element) => getComputedStyle(element).backgroundColor
          )
          expect(pressed, `${width}px held press has visible surface feedback`).not.toBe(resting)
          await expect(selected).toHaveAttribute("aria-current", "page")
          await expect(target).not.toHaveAttribute("aria-current", "page")
        } finally {
          await page.mouse.up()
        }
        await expect.poll(() => new URL(page.url()).pathname).toBe(to)
        await expect(target).toHaveCSS("background-color", resting)
        await expect(target).toHaveAttribute("aria-current", "page")
        await expect(selected).not.toHaveAttribute("aria-current", "page")
        await expect(navigation.locator('a[aria-current="page"]')).toHaveCount(1)
      }
    })
  }
}
