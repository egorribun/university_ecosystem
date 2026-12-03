import { expect, test } from "./test"
import { useMockApi } from "./utils/mockApi"

const FOOTER_PATHS = [
  "/dashboard",
  "/news",
  "/schedule",
  "/events",
  "/map",
  "/settings",
  "/settings?tab=general",
] as const

// R13: check the rendered icon geometry and each unified navigation link.
// This does not establish the provenance of the inline Telegram artwork.
for (const language of ["ru", "en"] as const) {
  test(`footer links and Telegram SVG render at phone and desktop widths in ${language}`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.emulateMedia({ colorScheme: "light", reducedMotion: "reduce" })
    const mock = await useMockApi(page, { authenticated: true, language })
    await page.addInitScript(() => localStorage.setItem("ue-mode", "light"))
    const baseURL = test.info().project.use.baseURL ?? "http://127.0.0.1:5173"
    await page.context().addCookies([{ name: "ue-mode", value: "light", url: baseURL }])
    await mock.login(page)
    await page.waitForFunction(() => window.__APP_HYDRATED === true)
    await expect(page.locator("html")).toHaveAttribute("lang", language)
    await expect(page.locator("html")).toHaveAttribute("data-color-scheme", "light")

    const footer = page.getByRole("contentinfo")
    const links = footer.locator("a:not(.footer-social-btn)")
    const telegram = footer.locator('a[href="https://t.me/GUUmsk"]')
    const icon = telegram.locator('svg[data-icon="telegram"]')
    const path = icon.locator("path")

    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 844 })
      await footer.scrollIntoViewIfNeeded()
      await expect(links).toHaveCount(7)
      for (const href of FOOTER_PATHS) {
        const link = footer.locator(`a[href="${href}"]`)
        await expect(link, `${width}px ${language} ${href}`).toHaveCount(1)
        await expect(link).toBeVisible()
        await expect(link).toHaveClass(/\bfooter-link-premium\b/u)
      }
      await expect(telegram).toBeVisible()
      await expect(icon).toHaveAttribute("viewBox", "0 0 24 24")
      await expect(path).toHaveCount(1)
      const geometry = await path.evaluate((element) => {
        const svgPath = element as SVGPathElement
        const box = svgPath.getBBox()
        return {
          width: box.width,
          height: box.height,
          length: svgPath.getTotalLength(),
          upperRim: svgPath.isPointInFill(new DOMPoint(12.5, 3.5)),
          lowerRim: svgPath.isPointInFill(new DOMPoint(12.5, 20.5)),
          planeCutout: svgPath.isPointInFill(new DOMPoint(12.5, 12.5)),
          outside: svgPath.isPointInFill(new DOMPoint(0.5, 0.5)),
        }
      })
      expect(geometry.width).toBeGreaterThan(20)
      expect(geometry.height).toBeGreaterThan(20)
      expect(geometry.length).toBeGreaterThan(50)
      expect(geometry).toMatchObject({
        upperRim: true,
        lowerRim: true,
        planeCutout: false,
        outside: false,
      })
    }
  })
}
