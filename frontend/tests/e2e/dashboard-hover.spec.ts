import { expect, test } from "./test"
import { useMockApi } from "./utils/mockApi"

test.use({ hasTouch: false, isMobile: false })

test("dashboard panels stay flat and centered and an event row tints on hover", async ({
  page,
}) => {
  await page.emulateMedia({ colorScheme: "light", reducedMotion: "no-preference" })
  // The shared mock has an event on this date in the campus time zone.
  await page.clock.setFixedTime(new Date("2026-06-28T10:00:00Z"))
  await useMockApi(page, { authenticated: true, language: "ru" })
  await page.goto("/dashboard", { waitUntil: "domcontentloaded" })
  await page.waitForFunction(() => window.__APP_HYDRATED === true)
  await expect(page.locator("html")).toHaveAttribute("lang", "ru")
  await expect(page.locator("html")).toHaveAttribute("data-color-scheme", "light")

  const readTransform = (element: Element) => {
    const style = getComputedStyle(element)
    const matrix = new DOMMatrixReadOnly(style.transform === "none" ? undefined : style.transform)
    return {
      translate: style.translate,
      scale: style.scale,
      x: matrix.m41,
      y: matrix.m42,
      scaleX: matrix.m11,
      scaleY: matrix.m22,
    }
  }
  const flat = { translate: "none", scale: "none", x: 0, y: 0, scaleX: 1, scaleY: 1 }

  for (const width of [1440, 1280]) {
    await page.setViewportSize({ width, height: width === 1440 ? 900 : 720 })
    for (const name of ["schedule", "news", "events"] as const) {
      const panel = page.locator(`.vt-dash-${name} .refetch-shimmer`)
      await expect(panel).toBeVisible()
      const resting = await panel.evaluate((element) => getComputedStyle(element).backgroundColor)
      // Flat minimalism: hovering a panel never lifts, scales, glows or tints it.
      // The panel corner is rounded by 2rem, so 8px in from both edges lies outside
      // the curve and over whatever sits behind it; 16px is on the panel itself.
      await panel.hover({ position: { x: 16, y: 16 } })
      await expect.poll(() => panel.evaluate(readTransform)).toEqual(flat)
      await expect(panel).toHaveCSS("background-color", resting)
      await expect(panel).toHaveCSS("background-image", "none")
      await expect(panel).toHaveCSS("border-top-width", "1px")
      await expect(panel).toHaveCSS("backdrop-filter", "none")
      const bounds = await panel.evaluate((element) => {
        const rect = element.getBoundingClientRect()
        return {
          left: rect.left,
          right: rect.right,
          viewport: document.documentElement.clientWidth,
          documentWidth: document.documentElement.scrollWidth,
        }
      })
      expect(bounds.left).toBeGreaterThanOrEqual(0)
      expect(bounds.right).toBeLessThanOrEqual(bounds.viewport)
      expect(bounds.documentWidth).toBeLessThanOrEqual(bounds.viewport)
    }
  }

  const event = page.getByRole("list", { name: "Мероприятия сегодня" }).getByRole("button", {
    name: "Событие uuid-10",
  })
  await expect(event).toBeVisible()
  const bullet = event.locator('[data-tooltip][aria-hidden="true"]')
  await expect(bullet).toHaveCount(1)
  await page.mouse.move(0, 0)
  const restingRow = await event.evaluate((element) => getComputedStyle(element).backgroundColor)
  await expect(event).toHaveCSS("border-top-style", "solid")
  await expect(event).toHaveCSS("border-top-width", "1px")
  await expect(bullet).toHaveCSS("background-image", "none")
  // Move over the date marker through the real event button.
  const position = await event.evaluate((element) => {
    const marker = element.querySelector('[data-tooltip][aria-hidden="true"]')
    if (!marker) throw new Error("event date marker is missing")
    const buttonRect = element.getBoundingClientRect()
    const markerRect = marker.getBoundingClientRect()
    return {
      x: markerRect.left - buttonRect.left + markerRect.width / 2,
      y: markerRect.top - buttonRect.top + markerRect.height / 2,
    }
  })
  await event.hover({ position })
  // The row answers hover with a solid surface tint; the date marker stays still.
  await expect
    .poll(() => event.evaluate((element) => getComputedStyle(element).backgroundColor))
    .not.toBe(restingRow)
  await expect.poll(() => bullet.evaluate(readTransform)).toEqual(flat)

  await page.emulateMedia({ reducedMotion: "reduce" })
  for (const name of ["schedule", "news", "events"] as const) {
    const panel = page.locator(`.vt-dash-${name} .refetch-shimmer`)
    await panel.hover({ position: { x: 16, y: 16 } })
    await expect
      .poll(() => panel.evaluate((element) => getComputedStyle(element).transform))
      .toBe("none")
  }
})
