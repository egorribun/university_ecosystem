import { readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import type { Locator } from "@playwright/test"
import { expect, test, type Page } from "./test"
import { openAnchoringMap, reachableMarker, settleMap } from "./utils/mapMarkerAnchoring"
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
 *   5. The OpenStreetMap attribution is a 24px target clear of the map
 *      controls, and it, the building popup's letter badge and structure id
 *      and the pins' event count keep WCAG AA contrast in both themes.
 */

/** Open /map at `width` (the test installs the API mocks first) and return its search. */
async function openMap(page: Page, width: number) {
  await page.setViewportSize({ width, height: 800 })
  await page.emulateMedia({ reducedMotion: "reduce" })
  await page.goto("/map")
  const search = page.getByRole("combobox", { name: "Поиск по карте кампуса" })
  await expect(search).toBeVisible()
  await page.waitForFunction(() => window.__APP_HYDRATED === true)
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
    const option = page.getByRole("option", { name: /Корпус поточных аудиторий/i }).first()
    await expect(option).toBeVisible()
    await option.click()
    const sidebar = page.locator(".map-sidebar-container")
    await expect(sidebar).toBeVisible()
    await sidebar.getByRole("radiogroup").getByRole("radio").nth(1).click()
    const room = sidebar.getByRole("button", { name: /^ПА-2/ }).first()
    await room.click()
    await expect(sidebar.locator(".map-accent-tint-light")).toHaveCount(1)
    await expectAnimationsSettled(sidebar)

    const { violations } = await colorContrast(page, [".map-sidebar-container"])
    expect(violations, JSON.stringify(violations, null, 2)).toEqual([])
  })
}

for (const width of [360, 1280]) {
  test(`the OpenStreetMap attribution is a 24px target clear of the map controls at ${width}px`, async ({
    page,
  }) => {
    await useMockApi(page)
    await openAnchoringMap(page, {
      width,
      height: 800,
      zoom: 16.5,
      theme: "light",
      mobileTouch: false,
    })
    const controls = page.locator(".map-control-panel")
    await expectAnimationsSettled(controls)
    const [link, panel, map] = await Promise.all([
      page.getByRole("link", { name: "© OpenStreetMap" }).boundingBox(),
      controls.boundingBox(),
      page.locator(".maplibregl-canvas").boundingBox(),
    ])
    expect(link && panel && map, "the map, its controls and the link must be laid out").toBeTruthy()
    expect(link!.width).toBeGreaterThanOrEqual(24)
    expect(link!.height).toBeGreaterThanOrEqual(24)
    // On the map, and off the controls: phones centre them along the bottom edge.
    expect(link!.x).toBeGreaterThanOrEqual(map!.x)
    expect(link!.y).toBeGreaterThanOrEqual(map!.y)
    expect(link!.x + link!.width).toBeLessThanOrEqual(map!.x + map!.width)
    expect(link!.y + link!.height).toBeLessThanOrEqual(map!.y + map!.height)
    const apart =
      link!.x + link!.width <= panel!.x ||
      panel!.x + panel!.width <= link!.x ||
      link!.y + link!.height <= panel!.y ||
      panel!.y + panel!.height <= link!.y
    expect(apart, JSON.stringify({ link, panel })).toBe(true)
  })
}

for (const colorScheme of ["light", "dark"] as const) {
  test(`the attribution, popup badge, structure id and event count keep AA contrast (${colorScheme})`, async ({
    page,
  }) => {
    await page.addInitScript({ content: AXE_SOURCE })
    await useMockApi(page)
    await openAnchoringMap(page, {
      width: 1280,
      height: 900,
      zoom: 16.5,
      theme: colorScheme,
      mobileTouch: false,
    })

    // The count on a pin's amber event dot, set in the shared badge size.
    const count = page.locator(".map-event-badge").first()
    await expect(count).toBeVisible()
    await expectAnimationsSettled(count)
    const countContrast = await renderedContrast(count)
    expect(countContrast.opaque, JSON.stringify(countContrast)).toBe(true)
    expect(countContrast.ratio, JSON.stringify(countContrast)).toBeGreaterThanOrEqual(4.5)
    const countSize = await count.evaluate((node) => {
      const token = getComputedStyle(document.documentElement).getPropertyValue("--fs-badge").trim()
      if (!token.endsWith("rem")) throw new Error(`Unsupported --fs-badge "${token}"`)
      return {
        rendered: Number.parseFloat(getComputedStyle(node).fontSize),
        badge:
          Number.parseFloat(token) *
          Number.parseFloat(getComputedStyle(document.documentElement).fontSize),
      }
    })
    expect(countSize.rendered, JSON.stringify(countSize)).toBeGreaterThanOrEqual(countSize.badge)

    await (await reachableMarker(page, ".map-building-pin")).click()
    const popup = page.locator(".maplibregl-popup.map-popup-premium")
    await expect(popup).toHaveCount(1)
    await settleMap(page)
    const badge = popup.locator(".map-popup-badge")
    await expectAnimationsSettled(badge)
    await expectAnimationsSettled(page.getByRole("link", { name: "© OpenStreetMap" }))

    // The attribution sits on its own opaque fill, so axe reaches a verdict.
    const result = await colorContrast(page, [".map-attribution"])
    expect(result.violations, JSON.stringify(result.violations, null, 2)).toEqual([])
    expect(result.incomplete, JSON.stringify(result.incomplete, null, 2)).toEqual([])
    expect(result.passed).toBe(1)

    // axe leaves the popup header undecided: its accent-bar pseudo element
    // stops it from settling the background. Measure the rendered colours of
    // the letter badge and of the structure id on the card.
    for (const label of [badge, popup.locator(".map-popup-structure")]) {
      await expect(label).toBeVisible()
      const rendered = await renderedContrast(label)
      expect(rendered.opaque, JSON.stringify(rendered)).toBe(true)
      expect(rendered.ratio, JSON.stringify(rendered)).toBeGreaterThanOrEqual(4.5)
    }
  })
}

/**
 * The WCAG contrast of an element's text as rendered on the nearest fill
 * behind it (its own background or an ancestor's), and whether text, fill and
 * every ancestor are fully opaque, which makes that fill the colour behind the
 * text.
 */
async function renderedContrast(element: Locator) {
  return element.evaluate((node) => {
    const parse = (color: string) => {
      // "rgb(r, g, b)" or "rgba(r, g, b, a)" in 0-255 channels.
      if (color.startsWith("rgb")) {
        const [red, green, blue, alpha = 1] = color
          .slice(color.indexOf("(") + 1, -1)
          .split(",")
          .map(Number)
        return { rgb: [red!, green!, blue!], alpha }
      }
      // "color(srgb r g b)" or "color(srgb r g b / a)" in 0-1 channels, as
      // Chromium computes a color-mix() in srgb.
      if (color.startsWith("color(srgb ")) {
        const [channels, alpha = "1"] = color.slice("color(srgb ".length, -1).split("/")
        const [red, green, blue] = channels!
          .trim()
          .split(" ")
          .map((channel) => Number(channel) * 255)
        return { rgb: [red!, green!, blue!], alpha: Number(alpha) }
      }
      throw new Error(`Unsupported computed colour "${color}"`)
    }
    const luminance = (rgb: number[]) => {
      const [red, green, blue] = rgb.map((channel) => {
        const value = channel / 255
        return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4
      })
      return 0.2126 * red! + 0.7152 * green! + 0.0722 * blue!
    }
    const style = getComputedStyle(node)
    const text = parse(style.color)
    let fillColor = "rgba(0, 0, 0, 0)"
    for (let element: Element | null = node; element; element = element.parentElement) {
      const background = getComputedStyle(element).backgroundColor
      if (parse(background).alpha > 0) {
        fillColor = background
        break
      }
    }
    const fill = parse(fillColor)
    let opaque = text.alpha === 1 && fill.alpha === 1
    for (let element: Element | null = node; element; element = element.parentElement) {
      opaque &&= getComputedStyle(element).opacity === "1"
    }
    const [light, dark] = [luminance(text.rgb), luminance(fill.rgb)].sort((a, b) => b - a)
    return {
      ratio: (light! + 0.05) / (dark! + 0.05),
      opaque,
      text: style.color,
      fill: fillColor,
    }
  })
}

/**
 * The page shell fades in for 700ms after the client mounts /map; axe would
 * measure the half-transparent colours, so wait until no animation is
 * running on `element` or on any of its ancestors or descendants.
 */
async function expectAnimationsSettled(element: Locator) {
  await expect
    .poll(() =>
      element.evaluate(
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
}

type AxeNodeResults = { id: string; nodes: { html: string; failureSummary?: string }[] }[]

/** axe's color-contrast results inside the elements matching `selectors`. */
async function colorContrast(page: Page, selectors: readonly string[]) {
  return page.evaluate(async (include) => {
    const axe = (
      window as unknown as {
        axe: {
          run: (
            context: object,
            options: object
          ) => Promise<{
            violations: AxeNodeResults
            incomplete: AxeNodeResults
            passes: AxeNodeResults
          }>
        }
      }
    ).axe
    const result = await axe.run(
      { include: include.map((selector) => [selector]) },
      { runOnly: { type: "rule", values: ["color-contrast"] } }
    )
    return {
      violations: result.violations,
      incomplete: result.incomplete,
      passed: result.passes.reduce((count, rule) => count + rule.nodes.length, 0),
    }
  }, selectors)
}
