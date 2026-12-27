/**
 * E2E: Schedule view smoke + accessibility.
 *
 * WHY: The schedule page is one of the highest-traffic routes. These tests
 * verify the shell loads without JS errors and the initial URL state is correct
 * regardless of auth state. Tests are intentionally resilient to backend state
 * they pass whether the dev server is running or not (by checking for redirect).
 */
import { test, expect } from "./test"
import { useMockApi } from "./utils/mockApi"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import path from "node:path"

const AXE_SOURCE = readFileSync(
  path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "../../node_modules/axe-core/axe.min.js"
  ),
  "utf-8"
)

test.describe("Schedule View — ", () => {
  test("schedule route resolves without uncaught JS errors", async ({ page }) => {
    const errors: string[] = []
    page.on("pageerror", (err) => {
      // Filter known non-critical noise from third-party scripts / ResizeObserver
      if (!err.message.includes("ResizeObserver") && !err.message.includes("AbortError")) {
        errors.push(err.message)
      }
    })

    await page.goto("/schedule", { waitUntil: "domcontentloaded" })
    // Either the schedule page or the login redirect — both are valid
    await expect(page).toHaveURL(/schedule|login|\/$/)
    expect(errors).toHaveLength(0)
  })

  test("schedule page has a non-empty document title", async ({ page }) => {
    await page.goto("/schedule")
    const title = await page.title()
    expect(title.length).toBeGreaterThan(0)
  })

  test("body is rendered and visible (not blank white screen)", async ({ page }) => {
    await page.goto("/schedule")
    await expect(page.locator("body")).toBeVisible()
    // The document must have at least some rendered content
    const bodyText = await page.locator("body").innerText()
    expect(bodyText.trim().length).toBeGreaterThan(0)
  })

  test("schedule route has no critical axe violations on the landing page", async ({ page }) => {
    // A11y gate — even on unauthenticated shell, wcag2a must pass
    // The audit must not depend on a third-party CDN being reachable in CI.
    await page.route("https://cdnjs.cloudflare.com/**", (route) => route.abort())
    await page.addInitScript({ content: AXE_SOURCE })
    await page.goto("/schedule")

    type AxeViolation = { impact: string; description: string }
    const violations = await page.evaluate<AxeViolation[]>(async () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const results = await (window as any).axe.run()
      return results.violations as AxeViolation[]
    })
    const critical = violations.filter((v) => v.impact === "critical")
    expect(critical, `Critical a11y violations: ${JSON.stringify(critical, null, 2)}`).toHaveLength(
      0
    )
  })
})

// Layout, not markup: an icon with opacity or the animating type badge makes its
// own stacking context, paints above the stretched open button and takes its
// clicks. Only a real browser can tell which element a click would reach.
test("a click anywhere on a lesson card reaches its own controls", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.emulateMedia({ reducedMotion: "reduce" })
  const mock = await useMockApi(page, { authenticated: true, language: "en" })
  mock.state.profile.role = "teacher"
  await page.goto("/schedule", { waitUntil: "domcontentloaded" })
  await page.waitForFunction(() => window.__APP_HYDRATED === true)
  const card = page.locator("[id='lesson-card-uuid-101-1']")
  await expect(card).toBeVisible()
  await card.scrollIntoViewIfNeeded()
  // While the route's view transition runs, every hit goes to the root element.
  await expect
    .poll(() =>
      card.evaluate((root) => {
        const box = root.getBoundingClientRect()
        return root.contains(
          document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2)
        )
      })
    )
    .toBe(true)

  const hits = await card.evaluate((root) => {
    const opener = root.querySelector(":scope > button:not([id])")!
    const remove = root.querySelector(":scope > button[id^='delete-lesson-']")!
    const owner = (x: number, y: number) => {
      const hit = document.elementFromPoint(x, y)
      if (hit === opener) return "open"
      if (remove.contains(hit)) return "delete"
      return `${hit?.tagName} ${hit?.getAttribute("class")}`
    }
    const centre = (element: Element) => {
      const box = element.getBoundingClientRect()
      return owner(box.left + box.width / 2, box.top + box.height / 2)
    }
    const content = Array.from(root.querySelectorAll("*")).filter(
      (element) =>
        element !== opener && !remove.contains(element) && element.getBoundingClientRect().width > 0
    )
    const box = root.getBoundingClientRect()
    return {
      content: content.length,
      blocked: content.map(centre).filter((name) => name !== "open" && name !== "delete"),
      // The one-pixel border belongs to the card as well.
      border: owner(box.left + 0.5, box.top + box.height / 2),
      delete: centre(remove),
    }
  })

  expect(hits.content).toBeGreaterThan(5)
  expect(hits.blocked).toEqual([])
  expect(hits.border).toBe("open")
  expect(hits.delete).toBe("delete")
})
