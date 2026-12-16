import type { Locator } from "@playwright/test"
import { expect, test, type Page } from "./test"
import { MOCK_NEWS_ID, useMockApi as setupMockApi } from "./utils/mockApi"

/**
 * The news feed renders its cards before the WASM sanitizer has turned the
 * bodies into previews, so every excerpt starts empty and fills a moment
 * later. A card must already be as tall as it will be: otherwise each later
 * row moves down while the reader looks at it.
 */

const NEWS_ITEMS = Array.from({ length: 12 }, (_, index) => ({
  id: index === 10 ? MOCK_NEWS_ID : `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
  title: `Новость ${index + 1} о жизни университета`,
  content: `**Текст** новости ${index + 1}. Студенты и преподаватели собрались в главном корпусе, чтобы обсудить планы на новый семестр, расписание и мероприятия кампуса.`,
  created_at: new Date(Date.UTC(2026, 11, 7, 9, 30 - index)).toISOString(),
  image_url: "/fallbacks/placeholder.png",
  image_url_optimized: null,
}))

/** The element's top in the document's layout, ignoring entrance transforms. */
const layoutTop = (locator: Locator) =>
  locator.evaluate((element) => {
    let top = 0
    for (let node = element as HTMLElement | null; node; node = node.offsetParent as HTMLElement) {
      top += node.offsetTop
    }
    return top
  })

/** Holds the sanitizer's WASM download until the returned release is called. */
async function holdSanitizer(page: Page) {
  let release!: () => void
  const released = new Promise<void>((resolve) => {
    release = resolve
  })
  await page.route("**/wasm_sanitizer_bg-*.wasm", async (route) => {
    await released
    await route.fallback()
  })
  return release
}

async function openFeed(page: Page) {
  await setupMockApi(page)
  await page.route(
    (url) => url.pathname === "/api/v1/news",
    (route) =>
      route.request().method() === "GET"
        ? route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({ items: NEWS_ITEMS, has_more: false, next_cursor: null }),
          })
        : route.fallback()
  )
}

for (const viewport of [
  { width: 1440, height: 900 },
  { width: 390, height: 844 },
]) {
  test.describe(`news feed at ${viewport.width}px`, () => {
    test.use({ viewport })

    test("keeps every card in place when the previews arrive", async ({ page }) => {
      await openFeed(page)
      const release = await holdSanitizer(page)
      try {
        await page.goto("/news")
        await page.waitForFunction(() => window.__APP_HYDRATED === true)
        const cards = page.getByTestId("news-card")
        await expect(cards).toHaveCount(NEWS_ITEMS.length)
        const excerpts = cards.locator('[data-card-clip="excerpt"]')
        // The sanitizer is held, so no preview has arrived yet.
        await expect(excerpts.first()).toBeEmpty()
        const lastCard = cards.last()
        const before = await layoutTop(lastCard)

        release()
        for (const excerpt of await excerpts.all()) await expect(excerpt).not.toBeEmpty()

        expect(await layoutTop(lastCard)).toBe(before)
      } finally {
        release()
      }
    })

    test("keeps the opened card in place after returning to the feed", async ({ page }) => {
      await openFeed(page)
      await page.goto("/news")
      await page.waitForFunction(() => window.__APP_HYDRATED === true)
      const card = page.getByTestId("news-card").filter({
        has: page.locator(`a[href="/news/${MOCK_NEWS_ID}"]`),
      })
      const excerpts = page.getByTestId("news-card").locator('[data-card-clip="excerpt"]')
      for (const excerpt of await excerpts.all()) await expect(excerpt).not.toBeEmpty()

      await card.getByRole("link").first().click()
      await expect(page).toHaveURL((url) => url.pathname === `/news/${MOCK_NEWS_ID}`)
      await page.goBack()
      await expect(page).toHaveURL((url) => url.pathname === "/news")
      await expect(card).toBeVisible()
      const returned = await layoutTop(card)

      for (const excerpt of await excerpts.all()) await expect(excerpt).not.toBeEmpty()
      await page.waitForFunction(() =>
        Array.from(document.images)
          .filter((image) => {
            const rect = image.getBoundingClientRect()
            return rect.bottom > 0 && rect.top < window.innerHeight
          })
          .every((image) => image.complete)
      )
      expect(await layoutTop(card)).toBe(returned)
    })
  })
}
