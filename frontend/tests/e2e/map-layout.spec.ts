import { readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { expect, test, type Page } from "./test"
import { useMockApi } from "./utils/mockApi"

const AXE_SOURCE = readFileSync(
  path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "../../node_modules/axe-core/axe.min.js"
  ),
  "utf-8"
)

/**
 * Map page layout regressions (pre-release UI audit). Marker and overlay
 * positioning are covered elsewhere; these specs hold the page chrome:
 *
 *   1. Phones keep the category chips on one scrolling row (ADR-057).
 *   2. The search field keeps one 44px height while typing, fits its
 *      placeholder, keeps the clear button inside and reports no matches.
 *   3. The phone bottom sheet, a modal dialog, can be closed by touch.
 *   4. Text in a building's colour (letter tile, selected floor and room)
 *      keeps WCAG AA contrast in both themes, amber being the lightest.
 */

/** Open /map at `width` (the test installs the API mocks first) and return its search. */
async function openMap(page: Page, width: number) {
  await page.setViewportSize({ width, height: 800 })
  await page.emulateMedia({ reducedMotion: "reduce" })
  await page.goto("/map")
  const search = page.getByRole("combobox", { name: "Поиск по карте кампуса" })
  await expect(search).toBeVisible()
  return search
}

test("category chips stay on one scrolling row on a phone", async ({ page }) => {
  await useMockApi(page)
  await openMap(page, 360)
  const group = page.getByRole("radiogroup", { name: /категори/i })
  const radios = group.getByRole("radio")
  const tops = await radios.evaluateAll((nodes) =>
    nodes.map((node) => Math.round(node.getBoundingClientRect().top))
  )
  expect(new Set(tops).size).toBe(1)
  expect(await group.evaluate((node) => node.scrollWidth > node.clientWidth)).toBe(true)
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360)

  // Keyboard selection scrolls the chosen chip into the row's view.
  await radios.first().focus()
  await page.keyboard.press("End")
  const last = radios.last()
  await expect(last).toBeFocused()
  const [groupBox, lastBox] = await Promise.all([group.boundingBox(), last.boundingBox()])
  expect(lastBox!.x + lastBox!.width).toBeLessThanOrEqual(groupBox!.x + groupBox!.width + 1)
})

test("the search field fits its placeholder and keeps its height and clear button", async ({
  page,
}) => {
  await useMockApi(page)
  const search = await openMap(page, 1280)
  const field = search.locator("xpath=..")
  const placeholderFits = await search.evaluate((input: HTMLInputElement) => {
    const context = document.createElement("canvas").getContext("2d")!
    context.font = getComputedStyle(input).font
    return context.measureText(input.placeholder).width <= input.clientWidth
  })
  expect(placeholderFits).toBe(true)
  const before = await field.boundingBox()
  expect(Math.round(before!.height)).toBe(44)

  await search.fill("zzzz")
  await expect(page.getByRole("status").filter({ hasText: "Ничего не найдено" })).toBeVisible()
  const clear = page.getByRole("button", { name: "Очистить поиск" })
  const [after, clearBox] = await Promise.all([field.boundingBox(), clear.boundingBox()])
  expect(after!.height).toBe(before!.height)
  expect(clearBox!.x + clearBox!.width).toBeLessThanOrEqual(after!.x + after!.width + 0.5)

  await search.press("Escape")
  await expect(search).toHaveValue("")
  await expect(page.getByText("Ничего не найдено")).toHaveCount(0)
})

test("the phone building sheet has a close button", async ({ page }) => {
  await useMockApi(page)
  const search = await openMap(page, 390)
  await search.fill("Главный")
  await page.getByRole("option").first().click()

  const sheet = page.getByRole("dialog")
  await expect(sheet).toBeVisible()
  const close = sheet.getByRole("button", { name: "Закрыть панель" })
  const box = await close.boundingBox()
  expect(box!.width).toBeGreaterThanOrEqual(44)
  expect(box!.height).toBeGreaterThanOrEqual(44)
  await close.click()
  await expect(sheet).toHaveCount(0)
})

for (const colorScheme of ["light", "dark"] as const) {
  test(`building-coloured sidebar text keeps AA contrast (${colorScheme})`, async ({ page }) => {
    await page.emulateMedia({ colorScheme })
    await page.addInitScript({ content: AXE_SOURCE })
    await useMockApi(page)
    const search = await openMap(page, 1280)
    // ПА: amber, the lightest building colour.
    await search.fill("ПА")
    await page.getByRole("option").first().click()
    const sidebar = page.locator(".map-sidebar-container")
    await sidebar.getByRole("radiogroup").getByRole("radio").nth(1).click()
    const room = sidebar.getByRole("button", { name: /^ПА-2/ }).first()
    await room.click()
    await expect(sidebar.locator(".map-accent-tint-light")).toHaveCount(1)
    // The page shell fades in for 700ms after the client mounts /map; axe would
    // measure the half-transparent colours, so wait until no animation is
    // running on the sidebar or on any of its ancestors.
    await expect
      .poll(() =>
        sidebar.evaluate(
          (node) =>
            document.getAnimations().filter((animation) => {
              const target = (animation.effect as KeyframeEffect | null)?.target
              return (
                animation.playState === "running" &&
                target instanceof Element &&
                (target.contains(node) || node.contains(target))
              )
            }).length
        )
      )
      .toBe(0)

    type Violation = { id: string; nodes: { html: string; failureSummary?: string }[] }
    const violations = await page.evaluate(async () => {
      const axe = (
        window as unknown as {
          axe: { run: (context: string, options: object) => Promise<{ violations: Violation[] }> }
        }
      ).axe
      const result = await axe.run(".map-sidebar-container", {
        runOnly: { type: "rule", values: ["color-contrast"] },
      })
      return result.violations
    })
    expect(violations, JSON.stringify(violations, null, 2)).toEqual([])
  })
}
