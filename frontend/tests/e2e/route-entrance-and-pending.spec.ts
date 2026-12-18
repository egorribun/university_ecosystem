import type { Page } from "@playwright/test"
import { expect, test } from "./test"
import { MOCK_NEWS_ID, useMockApi } from "./utils/mockApi"

type EntranceWindow = Window & {
  __pageEntrances?: { path: string; opacity: string }[]
}

type ReadingWindow = Window & { __readingPosition?: { offset: number; articleTop: number } }

/**
 * Record the opacity each page shell is inserted with. Framer Motion renders
 * an entrance fade's first frame (`opacity: 0`) into the element before it is
 * attached, so the observer sees it however fast the fade later runs.
 */
const recordPageEntrances = (page: Page) =>
  page.addInitScript(() => {
    const entrances: { path: string; opacity: string }[] = []
    ;(window as EntranceWindow).__pageEntrances = entrances
    new MutationObserver((records) => {
      for (const record of records) {
        for (const node of record.addedNodes) {
          if (!(node instanceof HTMLElement)) continue
          const shells = node.matches("[data-scroll-root]")
            ? [node]
            : Array.from(node.querySelectorAll<HTMLElement>("[data-scroll-root]"))
          for (const shell of shells) {
            entrances.push({ path: location.pathname, opacity: shell.style.opacity })
          }
        }
      }
    }).observe(document, { childList: true, subtree: true })
  })

const pageEntrances = (page: Page) =>
  page.evaluate(() => (window as EntranceWindow).__pageEntrances ?? [])

const fadedEntrances = async (page: Page) =>
  (await pageEntrances(page)).filter(({ opacity }) => opacity === "0")

const waitForHydration = (page: Page) => page.waitForFunction(() => window.__APP_HYDRATED === true)

/** Follow the app's own link to the events page: a client-side route change. */
const openEventsInApp = async (page: Page) => {
  await page.locator('a[href="/events"]').filter({ visible: true }).first().click()
  await expect(page).toHaveURL((url) => url.pathname === "/events")
  await expect(page.getByRole("heading", { level: 1, name: "Мероприятия" })).toBeVisible()
}

test.describe("page entrance", () => {
  test("the first page of a document appears at once; later pages fade in", async ({ page }) => {
    await recordPageEntrances(page)
    await useMockApi(page)

    // Activity is `data-only`: its page mounts on the client after hydration.
    await page.goto("/activity")
    await waitForHydration(page)
    await expect(page.getByRole("heading", { level: 1, name: "Активность" })).toBeVisible()
    expect(await pageEntrances(page)).not.toEqual([])
    expect(await fadedEntrances(page)).toEqual([])

    // News is server-rendered and hydrated in place.
    await page.goto("/news")
    await waitForHydration(page)
    await expect(
      page.getByRole("heading", { level: 1, name: "Новости университета" })
    ).toBeVisible()
    expect(await fadedEntrances(page)).toEqual([])

    await openEventsInApp(page)
    await expect
      .poll(async () => (await fadedEntrances(page)).map(({ path }) => path))
      .toEqual(["/events"])
  })

  test("reduced motion skips the page fade on navigation as well", async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" })
    await recordPageEntrances(page)
    await useMockApi(page)

    await page.goto("/news")
    await waitForHydration(page)
    await expect(
      page.getByRole("heading", { level: 1, name: "Новости университета" })
    ).toBeVisible()
    await openEventsInApp(page)
    await expect
      .poll(async () => (await pageEntrances(page)).map(({ path }) => path))
      .toContain("/events")

    expect(await fadedEntrances(page)).toEqual([])
  })
})

test("Back from a still-loading article keeps the list reading position", async ({ page }) => {
  if (test.info().project.name !== "mobile-webkit") {
    await page.setViewportSize({ width: 1280, height: 700 })
  }
  await useMockApi(page)
  // A list long enough that the chosen article sits far below the shorter
  // pending screen, so a clamped offset cannot pass for the real one.
  await page.route(
    (url) => url.pathname === "/api/v1/news",
    (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          items: Array.from({ length: 24 }, (_, index) => ({
            id:
              index === 20
                ? MOCK_NEWS_ID
                : `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
            title: `Новость ${index}`,
            content: `Текст новости ${index}`,
            created_at: "2026-01-01T10:00:00Z",
            image_url: "/fallbacks/placeholder.png",
            image_url_optimized: null,
          })),
          has_more: false,
          next_cursor: null,
        }),
      })
  )
  // Hold the article until the reader has gone Back, then report it missing.
  let releaseArticle = () => {}
  const articleHeld = new Promise<void>((resolve) => {
    releaseArticle = resolve
  })
  await page.route(`**/api/v1/news/${MOCK_NEWS_ID}`, async (route) => {
    await articleHeld
    // Going Back aborts the request; a fulfil after that has nothing to reach.
    await route
      .fulfill({
        status: 404,
        contentType: "application/json",
        body: JSON.stringify({ detail: "News not found" }),
      })
      .catch(() => undefined)
  })

  await page.goto("/news")
  await waitForHydration(page)
  const article = page.locator(`a[href="/news/${MOCK_NEWS_ID}"]`).first()
  await expect(article).toBeVisible()
  await page.waitForFunction(() =>
    Array.from(document.images)
      .filter((image) => {
        const rect = image.getBoundingClientRect()
        return rect.bottom > 0 && rect.top < window.innerHeight
      })
      .every((image) => image.complete)
  )
  await article.evaluate((element) => {
    const top = window.scrollY + element.getBoundingClientRect().top - 200
    window.scrollTo({ top, behavior: "instant" })
    // Record what the reader saw as they left: the page offset and where the
    // article sat in the viewport.
    document.addEventListener(
      "click",
      () => {
        ;(window as ReadingWindow).__readingPosition = {
          offset: Math.round(window.scrollY),
          articleTop: Math.round(element.getBoundingClientRect().top),
        }
      },
      { capture: true, once: true }
    )
  })

  await article.click()
  await expect(page).toHaveURL((url) => url.pathname === `/news/${MOCK_NEWS_ID}`)
  const pending = page.getByRole("status").filter({ hasText: "Загружаем страницу…" })
  await expect(pending).toBeVisible()
  const left = await page.evaluate(() => (window as ReadingWindow).__readingPosition)
  expect(left?.offset, "the article must sit below the pending screen").toBeGreaterThan(1000)

  await page.goBack()
  await expect(page).toHaveURL(/\/news$/u)
  await expect(article).toBeVisible()
  // Compare where the article sits in the viewport rather than the raw
  // offset: content that settles above the list after the return moves the
  // offset, and the browser's scroll anchoring keeps the article in place.
  await expect
    .poll(
      async () =>
        Math.abs(
          Math.round((await article.boundingBox())?.y ?? Number.NaN) - (left?.articleTop ?? 0)
        ),
      { message: "Back returns the reader to the article they left from" }
    )
    .toBeLessThanOrEqual(2)

  releaseArticle()
})
