import { readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { expect, test, type Page } from "./test"
import { MOCK_NEWS_ID, useMockApi as setupMockApi } from "./utils/mockApi"

// Layout and contrast checks for the news feed, a news article, the schedule
// and the activity page, against the mocked API in both colour schemes.

const AXE_SOURCE = readFileSync(
  path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "../../node_modules/axe-core/axe.min.js"
  ),
  "utf-8"
)

type Theme = "light" | "dark"

// The API path without its /api or /api/v1 prefix; "" for any other request.
const apiPath = (url: URL) =>
  url.pathname.startsWith("/api/") ? url.pathname.replace(/^\/api(?:\/v1)?/u, "") : ""

const UNBROKEN_TITLE = "Неразрывноедлинноесловобезпробеловкотороедолжнопереноситьсякорректно"

const NEWS_ITEMS = [
  { title: "Новость дня", content: "Кампус переходит на новую систему расписаний." },
  {
    title:
      "Очень длинный заголовок новости о том, что в университете открывается новый исследовательский центр",
    content:
      "Центр объединит лаборатории. Запись открыта до конца месяца, подробности на сайте университета.",
  },
  { title: UNBROKEN_TITLE, content: "Текст." },
  { title: "Спортивный турнир", content: "Соревнования по волейболу пройдут в субботу." },
].map((item, index) => ({
  id: index === 0 ? MOCK_NEWS_ID : `bbbbbbbb-bbbb-4bbb-8bbb-${String(index).padStart(12, "0")}`,
  ...item,
  title_en: item.title,
  content_en: item.content,
  created_at: new Date(Date.UTC(2026, 11, 7 - index, 9, 30)).toISOString(),
  image_url: "/fallbacks/placeholder.png",
  image_url_optimized: null,
}))

const STATS_SUMMARY = {
  attendance: {
    percent: 87,
    present: 52,
    total: 60,
    trend: 4,
    streak_days: 6,
    period_key: "90d",
    // The API's own caption; the page phrases the period itself.
    period_label: "За последние 90 дней",
    daily: [
      { date: "2026-11-09", registered: 2, total: 3 },
      { date: "2026-11-10", registered: 3, total: 3 },
      { date: "2026-11-11", registered: 1, total: 3 },
    ],
    recent: [{ date: "2026-11-11", status: "present", course: "Математика" }],
  },
  grades: {
    average: 4.4,
    scale: "5",
    trend: -0.2,
    recent: [
      { course: "Математика", score: 5, max: 5, date: "2026-11-10" },
      { course: "История", score: 4, max: 5, date: "2026-11-09" },
    ],
  },
  participation: {
    events: 5,
    hours: 14,
    groups: 2,
    trend: 1,
    recent: [{ title: "Хакатон университета", date: "2026-11-10", role: "Участник" }],
  },
}

async function openApp(page: Page, theme: Theme = "light") {
  await page.emulateMedia({ colorScheme: theme, reducedMotion: "reduce" })
  await page.addInitScript((mode) => window.localStorage.setItem("ue-mode", mode), theme)
  const baseURL = test.info().project.use.baseURL ?? "http://127.0.0.1:5173"
  await page.context().addCookies([{ name: "ue-mode", value: theme, url: baseURL }])
  const mock = await setupMockApi(page, { authenticated: true, language: "ru" })
  // Registered after the shared mock, so these answer first.
  await page.route(
    (url) => /^\/news\/?$/u.test(apiPath(url)),
    (route) =>
      route.request().method() === "GET"
        ? route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({ items: NEWS_ITEMS, has_more: false, next_cursor: null }),
          })
        : route.fallback()
  )
  await page.route(
    (url) => /^\/stats\/summary\/?$/u.test(apiPath(url)),
    (route) =>
      route.request().method() === "GET"
        ? route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify(STATS_SUMMARY),
          })
        : route.fallback()
  )
  await mock.login(page)
}

async function goTo(page: Page, pathname: string) {
  await page.goto(pathname)
  await page.waitForURL((url) => url.pathname === pathname)
  await page.waitForFunction(() => window.__APP_HYDRATED === true)
}

test.use({ timezoneId: "Europe/Istanbul" })

test.describe("news feed cards", () => {
  test.use({ viewport: { width: 1280, height: 900 } })

  test("align their footers in a row and wrap an unbroken title inside the card", async ({
    page,
  }) => {
    await openApp(page)
    await goTo(page, "/news")
    const cards = page.getByTestId("news-card")
    await expect(cards).toHaveCount(NEWS_ITEMS.length)

    const geometry = await cards.evaluateAll((elements) =>
      elements.map((card) => {
        const box = card.getBoundingClientRect()
        const like = card.querySelector("button[aria-label^='Нравится']")
        const title = card.querySelector("h2")
        return {
          top: Math.round(box.top),
          footerGap: Math.round(box.bottom - (like?.getBoundingClientRect().bottom ?? 0)),
          titleOverflow: title ? title.scrollWidth - title.clientWidth : -1,
        }
      })
    )
    const firstRow = geometry.filter((card) => card.top === geometry[0]?.top)
    expect(firstRow.length).toBeGreaterThan(1)
    // Cards stretch to the row height; every footer sits at the card's bottom.
    expect(new Set(firstRow.map((card) => card.footerGap)).size).toBe(1)
    for (const card of geometry) expect(card.titleOverflow).toBe(0)
  })
})

test.describe("activity summary cards", () => {
  test.use({ viewport: { width: 1024, height: 900 } })

  test("keep each figure and its trend chip on one line", async ({ page }) => {
    await openApp(page)
    await goTo(page, "/activity")

    const lineCount = (text: string) =>
      page.getByText(text, { exact: true }).evaluate((element) => {
        const range = document.createRange()
        range.selectNodeContents(element)
        return new Set(Array.from(range.getClientRects(), (rect) => Math.round(rect.top))).size
      })
    for (const text of ["5 событий", "+1 событие", "-0,2 балла", "+4,0 п.п."]) {
      await expect(page.getByText(text, { exact: true })).toBeVisible()
      expect(await lineCount(text), text).toBe(1)
    }
  })

  test("phrase the attendance period in the interface language", async ({ page }) => {
    await openApp(page)
    await goTo(page, "/activity")

    await expect(page.getByText("52/60 за 90 дней", { exact: true })).toBeVisible()
    await expect(page.getByText(/За последние 90 дней/u)).toHaveCount(0)
  })
})

test.describe("activity heatmap", () => {
  const heatmapGeometry = async (page: Page) => {
    const card = page.getByRole("group", { name: "Тепловая карта активности по дням" })
    await expect(card).toBeVisible()
    return card.evaluate((element) => {
      const grid = element.querySelector<HTMLElement>("[data-heatmap-grid]")
      const scroller = grid?.parentElement
      const cells = Array.from(grid?.querySelectorAll(".activity-heatmap-cell") ?? [], (cell) =>
        cell.getBoundingClientRect()
      )
      return {
        gridWidth: grid?.getBoundingClientRect().width ?? 0,
        scrollerWidth: scroller?.clientWidth ?? 0,
        cellCount: cells.length,
        minCellWidth: Math.min(...cells.map((cell) => cell.width)),
        minCellHeight: Math.min(...cells.map((cell) => cell.height)),
      }
    })
  }

  test("spreads its weeks across the whole card on a wide screen", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 })
    await openApp(page)
    await goTo(page, "/activity")

    const geometry = await heatmapGeometry(page)
    expect(geometry.cellCount).toBe(90)
    // The grid spans the card's content box instead of a third of it.
    expect(geometry.gridWidth).toBeGreaterThanOrEqual(geometry.scrollerWidth - 1)
    // Wider columns give larger, still square-ish cells.
    expect(geometry.minCellWidth).toBeGreaterThan(20)
    expect(geometry.minCellHeight).toBeGreaterThan(20)
  })

  test("keeps every day legible on a phone", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    await openApp(page)
    await goTo(page, "/activity")

    const geometry = await heatmapGeometry(page)
    expect(geometry.cellCount).toBe(90)
    expect(geometry.minCellWidth).toBeGreaterThanOrEqual(8)
    expect(geometry.minCellHeight).toBeGreaterThanOrEqual(8)
  })
})

type AxeViolation = { id: string; nodes: Array<{ target: string[] }> }

for (const theme of ["light", "dark"] as const) {
  test.describe(`content pages in the ${theme} theme`, () => {
    test.use({ viewport: { width: 1440, height: 900 } })

    for (const { name, pathname, ready } of [
      { name: "news article", pathname: `/news/${MOCK_NEWS_ID}`, ready: "Новость дня" },
      { name: "schedule", pathname: "/schedule", ready: "Моё расписание" },
      { name: "activity", pathname: "/activity", ready: "Сравнение периодов" },
    ]) {
      test(`${name} keeps text contrast and a sequential heading outline`, async ({
        page,
        browserName,
      }) => {
        // axe runs on Chromium only, like the other axe suites: the bundle
        // exhausts WebKit's renderer memory. Other engines still load the page.
        const scan = browserName === "chromium"
        if (scan) await page.addInitScript({ content: AXE_SOURCE })
        await openApp(page, theme)
        await goTo(page, pathname)
        await expect(page.getByRole("heading", { name: ready }).first()).toBeVisible()
        await expect(page.locator("html")).toHaveAttribute("data-color-scheme", theme)
        // Measure settled colours: entrance fades and theme transitions blend
        // foreground and background while they run. A transition replaced by
        // a re-render is cancelled, and its finished promise rejects.
        await page.evaluate(() =>
          Promise.all(
            document
              .getAnimations()
              .filter((animation) => animation.effect?.getComputedTiming().endTime !== Infinity)
              .map((animation) => animation.finished.catch(() => undefined))
          )
        )

        if (!scan) return
        const violations = await page.evaluate(async () => {
          type Axe = {
            run: (
              context: Document,
              options: { runOnly: { type: "rule"; values: string[] } }
            ) => Promise<{ violations: AxeViolation[] }>
          }
          const { axe } = window as unknown as { axe: Axe }
          const result = await axe.run(document, {
            runOnly: { type: "rule", values: ["color-contrast", "heading-order"] },
          })
          return result.violations.map((violation) => ({
            id: violation.id,
            nodes: violation.nodes.map((node) => ({ target: node.target })),
          }))
        })
        expect(violations).toEqual([])
      })
    }
  })
}
