import { expect, test } from "./test"
import { useMockApi } from "./utils/mockApi"

test.use({ hasTouch: false, isMobile: false })

test("dashboard panels stay centered and an event date scales on hover", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "light", reducedMotion: "no-preference" })
  // The shared mock has an event on this date in the campus time zone.
  await page.clock.setFixedTime(new Date("2026-06-28T10:00:00Z"))
  await useMockApi(page, { authenticated: true, language: "ru" })
  await page.goto("/dashboard", { waitUntil: "domcontentloaded" })
  await page.waitForFunction(() => window.__APP_HYDRATED === true)
  await expect(page.locator("html")).toHaveAttribute("lang", "ru")
  await expect(page.locator("html")).toHaveAttribute("data-color-scheme", "light")

  for (const width of [1440, 1280]) {
    await page.setViewportSize({ width, height: width === 1440 ? 900 : 720 })
    for (const name of ["schedule", "news", "events"] as const) {
      const panel = page.locator(`.dash-panel-${name}`)
      await expect(panel).toBeVisible()
      // These real dashboard panels have a hover treatment.
      await panel.hover({ position: { x: 8, y: 8 } })
      await expect
        .poll(() =>
          panel.evaluate((element) => {
            const style = getComputedStyle(element)
            const matrix = new DOMMatrixReadOnly(
              style.transform === "none" ? undefined : style.transform
            )
            return {
              translate: style.translate,
              scale: style.scale,
              x: matrix.m41,
              y: matrix.m42,
              scaleX: matrix.m11,
              scaleY: matrix.m22,
            }
          })
        )
        .toEqual({ translate: "none", scale: "none", x: 0, y: 0, scaleX: 1.01, scaleY: 1.01 })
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

  const event = page.getByRole("list", { name: "События сегодня" }).getByRole("button", {
    name: "Событие uuid-10",
  })
  await expect(event).toBeVisible()
  const bullet = event.locator('[data-tooltip][aria-hidden="true"]')
  await expect(bullet).toHaveCount(1)
  await page.mouse.move(0, 0)
  const borders = await event.evaluate((element) => {
    const original = getComputedStyle(element).borderTopColor
    const probe = document.createElement("span")
    probe.style.color = "color-mix(in srgb, var(--brand-main) 25%, transparent)"
    element.append(probe)
    const hovered = getComputedStyle(probe).color
    probe.remove()
    return { original, hovered }
  })
  expect(borders.original).not.toBe(borders.hovered)
  await expect(event).toHaveCSS("border-top-style", "solid")
  await expect(event).toHaveCSS("border-top-width", "1px")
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
  await expect
    .poll(() => bullet.evaluate((element) => getComputedStyle(element).scale))
    .toBe("1.05")
  await expect
    .poll(() => event.evaluate((element) => getComputedStyle(element).borderTopColor))
    .toBe(borders.hovered)

  await page.emulateMedia({ reducedMotion: "reduce" })
  for (const name of ["schedule", "news", "events"] as const) {
    const panel = page.locator(`.dash-panel-${name}`)
    await panel.hover({ position: { x: 8, y: 8 } })
    await expect
      .poll(() => panel.evaluate((element) => getComputedStyle(element).transform))
      .toBe("none")
  }
})
