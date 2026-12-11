import { expect, loginAs, test } from "./fixtures"
import type { Locator, Page } from "@playwright/test"

const NEWS_LOCALIZATIONS = {
  en: {
    languageOption: /English|Английский/u,
    language: "en",
    listHeading: /^(?:University news|University news ?[0-9]+)$/u,
    categoryOption: /Science/u,
    articleTitle: "GUU ranks among the country's top 20 universities",
  },
  ru: {
    languageOption: /Русский|Russian/u,
    language: "ru",
    listHeading: /^(?:Новости университета|Новости университета ?[0-9]+)$/u,
    categoryOption: /Наука/u,
    articleTitle: "ГУУ вошёл в топ-20 лучших университетов страны",
  },
} as const

const WIDTHS = [360, 390, 768, 1024, 1440] as const
const VIEWPORT_HEIGHT = 900
const NEWS_VIEWPORT_DIAGNOSTIC_LIMIT = 20
const NEWS_VIEWPORT_DIAGNOSTIC_PIXEL_LIMIT = 999_999
const emittedNewsViewportTuples = new Set<string>()

function boundedNewsViewportPixel(value: number): number | undefined {
  if (!Number.isFinite(value)) return undefined
  const rounded = Math.round(value)
  const bounded = Math.max(
    -NEWS_VIEWPORT_DIAGNOSTIC_PIXEL_LIMIT,
    Math.min(NEWS_VIEWPORT_DIAGNOSTIC_PIXEL_LIMIT, rounded)
  )
  return Number.isSafeInteger(bounded) ? bounded : undefined
}

async function reportNewsHeadingViewport(
  page: Page,
  heading: Locator,
  language: keyof typeof NEWS_LOCALIZATIONS,
  width: (typeof WIDTHS)[number]
): Promise<void> {
  try {
    const project = test.info().project.name
    if ((project !== "desktop" && project !== "mobile") || !WIDTHS.includes(width)) {
      return
    }

    const tuple = project + "/" + language + "/" + width
    if (
      emittedNewsViewportTuples.has(tuple) ||
      emittedNewsViewportTuples.size >= NEWS_VIEWPORT_DIAGNOSTIC_LIMIT
    ) {
      return
    }

    const [bounds, viewport] = await Promise.all([
      heading.boundingBox(),
      page.evaluate(() => ({ height: window.innerHeight, scrollY: window.scrollY })),
    ])
    if (bounds === null) return

    const values = {
      viewportHeight: boundedNewsViewportPixel(viewport.height),
      scrollY: boundedNewsViewportPixel(viewport.scrollY),
      top: boundedNewsViewportPixel(bounds.y),
      bottom: boundedNewsViewportPixel(bounds.y + bounds.height),
      left: boundedNewsViewportPixel(bounds.x),
      right: boundedNewsViewportPixel(bounds.x + bounds.width),
    }
    if (Object.values(values).some((value) => value === undefined)) return

    process.stdout.write(
      "UE_LIVE_NEWS_VIEWPORT_V1 project=" +
        project +
        " language=" +
        language +
        " width=" +
        width +
        " viewportHeight=" +
        values.viewportHeight +
        " scrollY=" +
        values.scrollY +
        " top=" +
        values.top +
        " bottom=" +
        values.bottom +
        " left=" +
        values.left +
        " right=" +
        values.right +
        "\n"
    )
    emittedNewsViewportTuples.add(tuple)
  } catch {
    // Diagnostics must never replace the existing viewport assertion.
  }
}

const NEWS_OVERFLOW_DIAGNOSTIC_LIMIT = 4
const NEWS_OVERFLOW_DIAGNOSTIC_COUNT_LIMIT = 99_999
const emittedNewsOverflowTuples = new Set<string>()

function boundedNewsOverflowCount(value: number): number | undefined {
  if (!Number.isFinite(value)) return undefined
  const rounded = Math.round(value)
  return rounded >= 0 && rounded <= NEWS_OVERFLOW_DIAGNOSTIC_COUNT_LIMIT ? rounded : undefined
}

// Names the widest in-page element when the document overflows. Only tag and
// first-class names, rounded geometry and a text length are emitted, never text.
async function reportNewsOverflowDiagnostic(
  page: Page,
  language: keyof typeof NEWS_LOCALIZATIONS,
  width: (typeof WIDTHS)[number],
  documentWidth: number,
  viewportWidth: number
): Promise<void> {
  try {
    const project = test.info().project.name
    if ((project !== "desktop" && project !== "mobile") || !WIDTHS.includes(width)) {
      return
    }

    const tuple = project + "/" + language + "/" + width
    if (
      emittedNewsOverflowTuples.has(tuple) ||
      emittedNewsOverflowTuples.size >= NEWS_OVERFLOW_DIAGNOSTIC_LIMIT
    ) {
      return
    }

    const widest = await page.evaluate(() => {
      const body = document.body
      let best: Element | null = null
      let bestRight = Number.NEGATIVE_INFINITY
      let bestDepth = -1
      // Only boxes that can widen the document count: skip fixed boxes and
      // anything inside a horizontal clip or scroll container.
      const clipsHorizontally = (node: Element) => {
        const overflowX = getComputedStyle(node).overflowX
        return overflowX !== "visible"
      }
      for (const element of Array.from(body.querySelectorAll("*"))) {
        if (getComputedStyle(element).position === "fixed") continue
        const right = element.getBoundingClientRect().right
        let depth = 0
        let clipped = false
        for (let node: Element | null = element; node && node !== body; node = node.parentElement) {
          depth += 1
          if (node !== element && clipsHorizontally(node)) clipped = true
        }
        if (clipped) continue
        if (right > bestRight || (right === bestRight && depth > bestDepth)) {
          best = element
          bestRight = right
          bestDepth = depth
        }
      }
      if (best === null) return null
      const chain: Element[] = []
      for (let node: Element | null = best; node; node = node.parentElement) {
        chain.unshift(node)
        if (node === body) break
      }
      const path = chain
        .slice(-8)
        .map((node) => {
          const tag = node.tagName.toLowerCase()
          const firstClass = node.classList.item(0) ?? ""
          return /^[a-z][a-z0-9-]{0,23}$/u.test(firstClass) ? tag + "." + firstClass : tag
        })
        .join(">")
      const rect = best.getBoundingClientRect()
      return {
        right: rect.right,
        elWidth: rect.width,
        textLength: Math.min((best.textContent ?? "").length, 99_999),
        path,
      }
    })
    if (widest === null) return

    const values = {
      documentWidth: boundedNewsOverflowCount(documentWidth),
      innerWidth: boundedNewsOverflowCount(viewportWidth),
      right: boundedNewsOverflowCount(widest.right),
      elWidth: boundedNewsOverflowCount(widest.elWidth),
      textLength: boundedNewsOverflowCount(widest.textLength),
    }
    if (Object.values(values).some((value) => value === undefined)) return
    if (!/^[a-z0-9.>-]{1,200}$/u.test(widest.path)) return

    process.stdout.write(
      "UE_LIVE_NEWS_OVERFLOW_V1 project=" +
        project +
        " language=" +
        language +
        " width=" +
        width +
        " docWidth=" +
        values.documentWidth +
        " innerWidth=" +
        values.innerWidth +
        " right=" +
        values.right +
        " elWidth=" +
        values.elWidth +
        " textLength=" +
        values.textLength +
        " path=" +
        widest.path +
        "\n"
    )
    emittedNewsOverflowTuples.add(tuple)
  } catch {
    // Diagnostics must never replace the existing overflow assertion.
  }
}

test.use({ trace: "off", screenshot: "off", video: "off" })

async function selectLanguageThroughSettings(
  page: Page,
  language: keyof typeof NEWS_LOCALIZATIONS
) {
  const locale = NEWS_LOCALIZATIONS[language]
  await page.goto("/settings?tab=general")
  await expect(page.getByRole("heading", { name: /Settings|Настройки/u })).toBeVisible()

  const languageAccordion = page
    .locator("h3 > button")
    .filter({ hasText: /Язык интерфейса|Interface language/u })
    .first()
  await expect(languageAccordion).toBeVisible()
  if ((await languageAccordion.getAttribute("aria-expanded")) !== "true") {
    await languageAccordion.click()
  }
  await expect(languageAccordion).toHaveAttribute("aria-expanded", "true")

  const option = page.getByRole("radio", { name: locale.languageOption })
  await expect(option).toBeVisible()
  await option.locator("xpath=ancestor::label").click()
  await expect(option).toBeChecked()
  await expect(page.locator("html")).toHaveAttribute("lang", locale.language)
}

async function waitForLayout(page: Page): Promise<void> {
  await page.evaluate(async () => {
    await document.fonts.ready
    await new Promise<void>((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
    )
  })
}

async function verifyNewsWidths(
  page: Page,
  language: keyof typeof NEWS_LOCALIZATIONS
): Promise<void> {
  const locale = NEWS_LOCALIZATIONS[language]
  await page.goto("/news")
  await expect.poll(() => new URL(page.url()).pathname).toBe("/news")
  await expect(page.locator("html")).toHaveAttribute("lang", locale.language)
  await expect(page.getByRole("heading", { name: locale.listHeading, exact: true })).toBeVisible()
  await waitForLayout(page)

  const scienceFilter = page.getByRole("button", { name: locale.categoryOption })
  await scienceFilter.click()
  await expect.poll(() => new URL(page.url()).searchParams.get("cat")).toBe("science")
  await expect(scienceFilter).toHaveAttribute("aria-current", "page")
  await waitForLayout(page)

  const heading = page.getByRole("heading", { name: locale.listHeading, exact: true })
  const seededArticle = page.getByRole("link", { name: locale.articleTitle })
  await expect(seededArticle).toBeVisible()

  for (const width of WIDTHS) {
    await page.setViewportSize({ width, height: VIEWPORT_HEIGHT })
    await waitForLayout(page)
    await expect(page.locator("html")).toHaveAttribute("lang", locale.language)
    await expect(heading).toBeVisible()
    await reportNewsHeadingViewport(page, heading, language, width)
    await expect(heading).toBeInViewport()
    await expect(seededArticle).toBeVisible()

    const metrics = await page.evaluate(() => {
      const main = document.querySelector<HTMLElement>("#main-content")
      if (!main) throw new Error("main content landmark is missing")
      const rect = main.getBoundingClientRect()
      return {
        viewportWidth: window.innerWidth,
        documentWidth: Math.max(document.documentElement.scrollWidth, document.body.scrollWidth),
        mainLeft: rect.left,
        mainRight: rect.right,
      }
    })
    const articleBounds = await seededArticle.boundingBox()

    if (metrics.documentWidth > width + 1 || metrics.viewportWidth !== width) {
      await reportNewsOverflowDiagnostic(
        page,
        language,
        width,
        metrics.documentWidth,
        metrics.viewportWidth
      )
    }
    expect(metrics.viewportWidth, `${language} viewport width`).toBe(width)
    expect(
      metrics.documentWidth,
      `${language} document overflow at ${width}px`
    ).toBeLessThanOrEqual(width + 1)
    expect(
      metrics.mainLeft,
      `${language} main content starts in viewport at ${width}px`
    ).toBeGreaterThanOrEqual(0)
    expect(
      metrics.mainRight,
      `${language} main content ends in viewport at ${width}px`
    ).toBeLessThanOrEqual(width + 1)
    expect(articleBounds, `${language} seeded article is rendered at ${width}px`).not.toBeNull()
    if (articleBounds) {
      expect(
        articleBounds.x,
        `${language} article starts in viewport at ${width}px`
      ).toBeGreaterThanOrEqual(0)
      expect(
        articleBounds.x + articleBounds.width,
        `${language} article ends in viewport at ${width}px`
      ).toBeLessThanOrEqual(width + 1)
    }
  }
}

test("seeded News core content reflows without page overflow in RU and EN", async ({ page }) => {
  await loginAs(page, "student")

  for (const language of ["ru", "en"] as const) {
    await selectLanguageThroughSettings(page, language)
    await verifyNewsWidths(page, language)
  }
})

// R62 (§12 / §2 «200% zoom»). The traceability gap asks to "complete the News corrective
// recheck" at 720x450 in RU and EN, light: the 200%-equivalent CSS viewport of a 1440x900
// desktop. The earlier finding was a 36 px search field and a 39.23 px English "All" pill,
// so the 44 px target from frontend/AGENTS.md is measured on the rendered controls.
const REFLOW_VIEWPORT = { width: 720, height: 450 } as const
const REFLOW_MIN_TARGET_PX = 44

test("seeded News reflows at the 720x450 200%-equivalent viewport in RU and EN", async ({
  page,
}) => {
  await page.setViewportSize(REFLOW_VIEWPORT)
  await page.emulateMedia({ colorScheme: "light" })
  await loginAs(page, "student")

  for (const language of ["ru", "en"] as const) {
    const locale = NEWS_LOCALIZATIONS[language]
    await selectLanguageThroughSettings(page, language)
    // SSR leaves the feed pending, so the seeded article comes only from the
    // browser's first-page request. Neither language's 12-item feed has been
    // read in this context before (the dashboard reads 4 items), so no
    // persisted or ETag copy can answer it without the network.
    const newsFeed = page.waitForResponse((response) => {
      const url = new URL(response.url())
      return (
        response.request().method() === "GET" &&
        url.pathname === "/api/v1/news" &&
        url.searchParams.get("limit") === "12" &&
        !url.searchParams.has("cursor")
      )
    })
    await page.goto("/news")
    await expect.poll(() => new URL(page.url()).pathname).toBe("/news")
    await expect(page.locator("html")).toHaveAttribute("lang", locale.language)
    await expect(page.locator("html")).toHaveAttribute("data-color-scheme", "light")
    const heading = page.getByRole("heading", { name: locale.listHeading, exact: true })
    await expect(heading).toBeVisible()
    await waitForLayout(page)

    const toolbar = page.getByRole("toolbar", { name: /Фильтр новостей|Filter news/u })
    const scienceFilter = toolbar.getByRole("button", { name: locale.categoryOption })
    await scienceFilter.focus()
    await page.keyboard.press("ArrowLeft")
    await expect(scienceFilter).not.toBeFocused()
    await page.keyboard.press("ArrowRight")
    await expect(scienceFilter).toBeFocused()
    await page.keyboard.press("Enter")
    await expect.poll(() => new URL(page.url()).searchParams.get("cat")).toBe("science")
    await expect(scienceFilter).toHaveAttribute("aria-current", "page")
    await waitForLayout(page)

    const seededArticle = page.getByRole("link", { name: locale.articleTitle })
    expect((await newsFeed).status(), `${language} News feed loads`).toBe(200)
    await expect(seededArticle).toBeVisible()
    await expect(heading).toBeInViewport()

    const metrics = await page.evaluate(() => {
      const main = document.querySelector<HTMLElement>("#main-content")
      if (!main) throw new Error("main content landmark is missing")
      const rect = main.getBoundingClientRect()
      return {
        viewportWidth: window.innerWidth,
        viewportHeight: window.innerHeight,
        documentWidth: Math.max(document.documentElement.scrollWidth, document.body.scrollWidth),
        mainLeft: rect.left,
        mainRight: rect.right,
      }
    })
    const width = REFLOW_VIEWPORT.width
    expect(metrics.viewportWidth, `${language} viewport width`).toBe(width)
    expect(metrics.viewportHeight, `${language} viewport height`).toBe(REFLOW_VIEWPORT.height)
    expect(
      metrics.documentWidth,
      `${language} document overflow at ${width}px`
    ).toBeLessThanOrEqual(width + 1)
    expect(metrics.mainLeft, `${language} main content starts in viewport`).toBeGreaterThanOrEqual(
      0
    )
    expect(metrics.mainRight, `${language} main content ends in viewport`).toBeLessThanOrEqual(
      width + 1
    )
    const articleBounds = await seededArticle.boundingBox()
    expect(articleBounds, `${language} seeded article is rendered`).not.toBeNull()
    if (articleBounds) {
      expect(articleBounds.x, `${language} article starts in viewport`).toBeGreaterThanOrEqual(0)
      expect(
        articleBounds.x + articleBounds.width,
        `${language} article ends in viewport`
      ).toBeLessThanOrEqual(width + 1)
    }

    const search = page.getByRole("textbox", { name: /Поиск новостей|Search news/u })
    await expect(search).toBeVisible()
    const searchBounds = await search.boundingBox()
    expect(searchBounds, `${language} search field is rendered`).not.toBeNull()
    expect(searchBounds?.height ?? 0, `${language} search field height`).toBeGreaterThanOrEqual(
      REFLOW_MIN_TARGET_PX
    )
    const categoryTargets = await toolbar.getByRole("button").evaluateAll((buttons) =>
      buttons.map((button) => {
        const rect = button.getBoundingClientRect()
        return { width: rect.width, height: rect.height }
      })
    )
    expect(categoryTargets.length, `${language} category pills`).toBeGreaterThan(1)
    expect(
      categoryTargets.filter(
        ({ width: targetWidth, height }) =>
          targetWidth < REFLOW_MIN_TARGET_PX || height < REFLOW_MIN_TARGET_PX
      ),
      `${language} category pills are at least 44x44 px`
    ).toEqual([])
  }
})
