import { expect, test, type Page } from "./test"
import { useMockApi as setupMockApi } from "./utils/mockApi"

// The mobile schedule (≤1280 px) changes week on a horizontal swipe, and a
// failed schedule request must read as a failure, not as a week without
// classes. Both run against the mocked API in the campus time zone.

test.use({ timezoneId: "Europe/Istanbul" })

// GET /api/v1/schedule/{group_id}: the lessons of the student's group.
const isLessonsRequest = (url: URL) =>
  url.pathname.startsWith("/api/") &&
  /^\/schedule\/[^/]+$/u.test(url.pathname.replace(/^\/api(?:\/v1)?/u, ""))

async function openSchedule(page: Page) {
  await page.emulateMedia({ reducedMotion: "reduce" })
  const mock = await setupMockApi(page, { authenticated: true, language: "ru" })
  await mock.login(page)
  await page.goto("/schedule")
  await page.waitForURL(/\/schedule$/u)
  // The page is server-rendered: gestures need the hydrated handlers.
  await page.waitForFunction(() => window.__APP_HYDRATED === true)
}

test.describe("mobile schedule swipe", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true })

  test("a horizontal touch swipe moves to the next week and keeps vertical panning", async ({
    page,
    browserName,
  }) => {
    await openSchedule(page)
    const panel = page.getByRole("tabpanel").first()
    await expect(panel).toBeVisible()

    // Without pan-y the browser claims a horizontal drag for panning and
    // cancels the pointer stream, so the week gesture never completes.
    const swipeArea = page.getByRole("tablist").locator("xpath=../..")
    await expect(swipeArea).toHaveCSS("touch-action", "pan-y")

    // Real touch input is only scriptable through Chromium's CDP.
    if (browserName === "chromium") {
      // Start on the visible panel, at a point whose hit test lands inside
      // the swipe area, once that point has held still between two polls:
      // the page can still shift while the lessons and status settle.
      const gestureStart = () =>
        swipeArea.evaluate((area) => {
          const visiblePanel = area.querySelector('[role="tabpanel"]:not([hidden])')
          if (!visiblePanel) return null
          const box = visiblePanel.getBoundingClientRect()
          const point = { x: box.right - 40, y: box.top + Math.min(80, box.height / 2) }
          const hit = document.elementFromPoint(point.x, point.y)
          return hit && area.contains(hit) ? point : null
        })
      let previous = ""
      await expect
        .poll(async () => {
          const current = JSON.stringify(await gestureStart())
          const settled = current !== "null" && current === previous
          previous = current
          return settled
        })
        .toBe(true)
      const start = await gestureStart()
      expect(start).not.toBeNull()
      const y = start?.y ?? 0
      const startX = start?.x ?? 0
      const cdp = await page.context().newCDPSession(page)
      await cdp.send("Input.dispatchTouchEvent", {
        type: "touchStart",
        touchPoints: [{ x: startX, y }],
      })
      for (let step = 1; step <= 8; step += 1) {
        await cdp.send("Input.dispatchTouchEvent", {
          type: "touchMove",
          touchPoints: [{ x: startX - 25 * step, y }],
        })
      }
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] })
      await expect(page).toHaveURL(/[?&]w=1(?:&|$)/u)
    }
  })
})

test.describe("schedule load failure", () => {
  test.use({ viewport: { width: 1280, height: 900 } })

  test("shows the failure without an empty-week or day-complete status", async ({ page }) => {
    // Registered after the shared mock, so it answers the lessons request.
    await page.route(isLessonsRequest, (route) =>
      route.request().method() === "GET"
        ? route.fulfill({
            status: 500,
            contentType: "application/json",
            body: JSON.stringify({ detail: "Internal Server Error" }),
          })
        : route.fallback()
    )
    await openSchedule(page)

    const alert = page.getByRole("alert").filter({ hasText: "Не удалось загрузить расписание" })
    await expect(alert).toBeVisible()
    await expect(alert.getByRole("button", { name: "Повторить" })).toBeVisible()
    await expect(page.getByText("Сегодня больше нет занятий")).toHaveCount(0)
    await expect(page.getByText("В этот день занятий нет")).toHaveCount(0)
  })

  test("keeps the empty-day message on one balanced block for a day without lessons", async ({
    page,
  }) => {
    await page.route(isLessonsRequest, (route) =>
      route.request().method() === "GET"
        ? route.fulfill({ status: 200, contentType: "application/json", body: "[]" })
        : route.fallback()
    )
    await openSchedule(page)

    const message = page.getByText("В этот день занятий нет")
    await expect(message).toBeVisible()
    // One line: the short message must not leave a single word on a second line.
    const lines = await message.evaluate((element) => {
      const range = document.createRange()
      range.selectNodeContents(element)
      return new Set(Array.from(range.getClientRects(), (rect) => Math.round(rect.top))).size
    })
    expect(lines).toBe(1)
  })
})
