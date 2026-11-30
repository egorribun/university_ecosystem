import { expect, test } from "./test"
import { useMockApi } from "./utils/mockApi"

type DrawerSample = { x: number; width: number }
type DrawerProbe = { stop: () => { samples: DrawerSample[]; overflow: boolean; invalid: boolean } }
type DrawerProbeWindow = Window & { __r56DrawerProbe?: DrawerProbe }

// Sample the computed transform from real browser frames; this is motion
// evidence, not an FPS measurement or a new performance budget.
function installDrawerTransformProbe(): void {
  const probeWindow = window as DrawerProbeWindow
  if (probeWindow.__r56DrawerProbe) throw new Error("drawer transform probe already exists")
  const samples: DrawerSample[] = []
  let overflow = false
  let invalid = false
  let frame = 0
  const sample = () => {
    const drawer = document.querySelector<HTMLElement>('#mobile-drawer[role="dialog"]')
    if (drawer) {
      try {
        const value = getComputedStyle(drawer).transform
        const x = value === "none" ? 0 : new DOMMatrixReadOnly(value).m41
        const width = drawer.getBoundingClientRect().width
        if (!Number.isFinite(x) || !Number.isFinite(width) || width <= 0) invalid = true
        else if (samples.length < 600) samples.push({ x, width })
        else overflow = true
      } catch {
        invalid = true
      }
    }
    frame = requestAnimationFrame(sample)
  }
  frame = requestAnimationFrame(sample)
  probeWindow.__r56DrawerProbe = {
    stop: () => {
      cancelAnimationFrame(frame)
      delete probeWindow.__r56DrawerProbe
      return { samples, overflow, invalid }
    },
  }
}

for (const width of [390, 360]) {
  for (const motion of ["no-preference", "reduce"] as const) {
    test(`drawer transition settles at ${width}px with ${motion} motion`, async ({ page }) => {
      await page.setViewportSize({ width, height: 844 })
      await page.emulateMedia({ colorScheme: "light", reducedMotion: motion })
      const mock = await useMockApi(page, { authenticated: true, language: "ru" })
      await page.addInitScript(() => localStorage.setItem("ue-mode", "light"))
      const baseURL = test.info().project.use.baseURL ?? "http://127.0.0.1:5173"
      await page.context().addCookies([{ name: "ue-mode", value: "light", url: baseURL }])
      await mock.login(page)
      await page.waitForFunction(() => window.__APP_HYDRATED === true)
      await expect(page.locator("html")).toHaveAttribute("lang", "ru")
      await expect(page.locator("html")).toHaveAttribute("data-color-scheme", "light")
      await expect(page.locator(".dashboard-theme h1")).toBeVisible()
      expect(
        await page.evaluate(() => matchMedia("(prefers-reduced-motion: reduce)").matches)
      ).toBe(motion === "reduce")

      const trigger = page.locator('button[aria-controls="mobile-drawer"]')
      const drawer = page.locator('#mobile-drawer[role="dialog"]')
      await expect(trigger).toHaveAttribute("aria-expanded", "false")
      await page.evaluate(installDrawerTransformProbe)
      let result: { samples: DrawerSample[]; overflow: boolean; invalid: boolean }
      try {
        await trigger.click()
        await expect(drawer).toBeVisible()
        await expect(trigger).toHaveAttribute("aria-expanded", "true")
        await expect
          .poll(() =>
            drawer.evaluate((element) => {
              const value = getComputedStyle(element).transform
              return value === "none" ? 0 : new DOMMatrixReadOnly(value).m41
            })
          )
          .toBeCloseTo(0, 0)
        await page.evaluate(
          () =>
            new Promise<void>((resolve) =>
              requestAnimationFrame(() =>
                requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
              )
            )
        )
      } finally {
        result = await page.evaluate(() => {
          const probe = (window as DrawerProbeWindow).__r56DrawerProbe
          if (!probe) throw new Error("drawer transform probe is missing")
          return probe.stop()
        })
      }

      expect(result.overflow, "drawer transform capture must not truncate").toBe(false)
      expect(result.invalid, "drawer transform samples must be valid").toBe(false)
      expect(result.samples.length, "drawer is sampled across browser frames").toBeGreaterThan(1)
      const intermediate = result.samples.filter(
        ({ x, width: drawerWidth }) => x > 1 && x < drawerWidth - 1
      )
      if (motion === "reduce") {
        expect(intermediate, "reduced motion has no interpolated drawer frames").toHaveLength(0)
      } else {
        expect(
          intermediate.length,
          "normal motion has an interpolated drawer frame"
        ).toBeGreaterThan(0)
      }
      expect(result.samples.at(-1)?.x, "drawer ends at translateX(0)").toBeCloseTo(0, 0)
      await page.keyboard.press("Escape")
      await expect(drawer).toBeHidden()
      await expect(trigger).toHaveAttribute("aria-expanded", "false")
      await expect(trigger).toBeFocused()
      await test.info().attach("r56-drawer-motion", {
        body: JSON.stringify({
          width,
          motion,
          sampledFrames: result.samples.length,
          intermediateFrames: intermediate.length,
          settledX: result.samples.at(-1)?.x,
        }),
        contentType: "application/json",
      })
    })
  }
}
