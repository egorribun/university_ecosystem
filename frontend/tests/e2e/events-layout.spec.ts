import { expect, test, type Page, type Route } from "./test"
import { useMockApi } from "./utils/mockApi"

/**
 * Events list and detail layout regressions (pre-release UI audit).
 *
 *   1. The admin actions trigger sits in the card's top-right corner at the
 *      same 12px inset as the badges, clear of the live/soon status badge.
 *   2. The loading skeleton has the card's height, so the grid does not jump
 *      when the cards replace it.
 *   3. Long attachment names wrap inside the files section, keeping every
 *      delete button on screen, and the section keeps its heading.
 */

const minutesFromNow = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString()

function makeEvent(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    title: `Лекция ${id}`,
    title_en: `Lecture ${id}`,
    description: "Короткое описание",
    description_en: "Short description",
    location: "ГУК, 101",
    location_en: "Main building, 101",
    event_type: "lecture",
    event_type_en: "lecture",
    starts_at: minutesFromNow(60 * 24 * 3),
    ends_at: minutesFromNow(60 * 24 * 3 + 120),
    created_at: minutesFromNow(-1000),
    created_by: "uuid-1",
    is_active: true,
    about: null,
    about_en: null,
    files: [],
    participant_count: 12,
    is_registered: false,
    my_qr_token: null,
    ...overrides,
  }
}

const LIVE_EVENT = makeEvent("evt-live", {
  starts_at: minutesFromNow(-30),
  ends_at: minutesFromNow(90),
})
const EVENTS = [LIVE_EVENT, makeEvent("evt-2"), makeEvent("evt-3"), makeEvent("evt-4")]
const LONG_FILE_NAME =
  "Программа_конференции_2026_финальная_версия_с_исправлениями_и_приложениями.pdf"
const DETAIL_WITH_FILES = makeEvent("evt-files", {
  files: [
    { id: "f-1", event_id: "evt-files", description: LONG_FILE_NAME, file_url: "/static/p.pdf" },
    { id: "f-2", event_id: "evt-files", description: "Схема.png", file_url: "/static/s.png" },
  ],
})

const NEXT_PAGE = [makeEvent("evt-5"), makeEvent("evt-6"), makeEvent("evt-7")]

/**
 * Serve the feed and the detail fixtures. With `nextPage`, the first page
 * announces a second one whose response waits for that promise, so the
 * next-page skeletons stay on screen until the test releases it.
 */
async function routeEvents(page: Page, nextPage?: Promise<void>) {
  await page.route("**/api/v1/events**", async (route: Route) => {
    const url = new URL(route.request().url())
    const path = url.pathname
    if (/\/events\/?$/.test(path)) {
      const secondPage = Boolean(url.searchParams.get("cursor"))
      if (secondPage) await nextPage
      const items = secondPage ? NEXT_PAGE : EVENTS
      const hasMore = !secondPage && nextPage !== undefined
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          items,
          total: EVENTS.length + (nextPage ? NEXT_PAGE.length : 0),
          limit: 12,
          cursor: null,
          next_cursor: hasMore ? "page-2" : null,
          has_more: hasMore,
        }),
      })
      return
    }
    const detail = [DETAIL_WITH_FILES, ...EVENTS].find((event) =>
      path.endsWith(`/events/${event.id}`)
    )
    if (detail) {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(detail),
      })
      return
    }
    await route.fallback()
  })
}

for (const width of [360, 1280]) {
  test(`admin actions stay in the card corner, clear of the live badge (${width}px)`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 900 })
    const api = await useMockApi(page)
    api.state.profile.role = "admin"
    await routeEvents(page)
    await page.goto("/events")

    const card = page.getByTestId("event-card").first()
    await expect(card).toBeVisible()
    const trigger = card.getByRole("button", { name: /Действия|actions/i })
    const live = card.getByText("Идёт сейчас", { exact: true })
    await expect(live).toBeVisible()

    const [cardBox, triggerBox, liveBox] = await Promise.all([
      card.boundingBox(),
      trigger.boundingBox(),
      live.boundingBox(),
    ])
    expect(cardBox && triggerBox && liveBox).toBeTruthy()
    // One 12px inset (top-3 / right-3), not the wrapper's and the trigger's added together.
    expect(Math.abs(triggerBox!.y - cardBox!.y - 12)).toBeLessThanOrEqual(1)
    expect(
      Math.abs(cardBox!.x + cardBox!.width - (triggerBox!.x + triggerBox!.width) - 12)
    ).toBeLessThanOrEqual(1)
    const overlaps =
      liveBox!.x < triggerBox!.x + triggerBox!.width &&
      triggerBox!.x < liveBox!.x + liveBox!.width &&
      liveBox!.y < triggerBox!.y + triggerBox!.height &&
      triggerBox!.y < liveBox!.y + liveBox!.height
    expect(overlaps).toBe(false)
  })

  test(`the empty part of the hero badge band still opens the event (${width}px)`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 900 })
    await useMockApi(page)
    await routeEvents(page)
    await page.goto("/events")

    const card = page.getByTestId("event-card").nth(1)
    await expect(card).toBeVisible()
    const time = card.locator("time").first()
    // Centre it: on phones the bottom navigation covers the viewport's last rows.
    await time.evaluate((element) => element.scrollIntoView({ block: "center" }))
    const [cardBox, timeBox] = await Promise.all([card.boundingBox(), time.boundingBox()])
    // A real pointer click right of the badges, inside the badge row's band.
    await page.mouse.click(cardBox!.x + cardBox!.width - 24, timeBox!.y + timeBox!.height / 2)
    await expect(page).toHaveURL(/\/events\/evt-2$/)
  })

  test(`the loading skeleton keeps the card height (${width}px)`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 })
    await useMockApi(page)
    let release!: () => void
    await routeEvents(
      page,
      new Promise<void>((resolve) => {
        release = resolve
      })
    )
    await page.goto("/events")
    const cards = page.getByTestId("event-card")
    await expect(cards).toHaveCount(EVENTS.length)
    const cardBox = await cards.first().boundingBox()

    // Reaching the end of the feed shows next-page skeletons on their own row.
    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight))
    const skeleton = page
      .locator('#events-tabpanel .events-card-container:not([data-testid="event-card"])')
      .first()
    await expect(skeleton).toBeVisible()
    const skeletonBox = await skeleton.boundingBox()
    expect(Math.abs(skeletonBox!.height - cardBox!.height)).toBeLessThanOrEqual(1)

    release()
    await expect(cards).toHaveCount(EVENTS.length + NEXT_PAGE.length)
  })
}

test("long attachment names wrap and every delete button stays on screen", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 800 })
  const api = await useMockApi(page)
  api.state.profile.role = "admin"
  await routeEvents(page)
  await page.goto(`/events/${DETAIL_WITH_FILES.id}`)

  const files = page.locator('section[aria-labelledby="event-files-heading"]')
  await expect(files.getByRole("heading", { level: 2, name: "Файлы" })).toBeVisible()
  const deleteButtons = files.getByRole("button", { name: /^Удалить файл / })
  await expect(deleteButtons).toHaveCount(2)
  await expect(files.getByRole("button", { name: `Удалить файл ${LONG_FILE_NAME}` })).toBeVisible()

  for (const button of await deleteButtons.all()) {
    await button.scrollIntoViewIfNeeded()
    const box = await button.boundingBox()
    expect(box!.x + box!.width).toBeLessThanOrEqual(360)
    expect(box!.width).toBeGreaterThanOrEqual(44)
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360)

  // The upload controls come after the heading and the list, not above the heading.
  const heading = await files.getByRole("heading", { level: 2 }).boundingBox()
  const picker = await files.getByRole("button", { name: "Выбрать файл" }).boundingBox()
  expect(picker!.y).toBeGreaterThan(heading!.y + heading!.height)
})

test("an event without files still titles its files section", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 800 })
  await useMockApi(page)
  await routeEvents(page)
  await page.goto("/events/evt-2")

  const files = page.locator('section[aria-labelledby="event-files-heading"]')
  await expect(files.getByRole("heading", { level: 2, name: "Файлы" })).toBeVisible()
  await expect(files.getByText("Файлы пока не загружены")).toBeVisible()
})
