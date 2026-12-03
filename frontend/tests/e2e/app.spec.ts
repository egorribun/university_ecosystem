import { expect, test, type Page } from "./test"
import { MOCK_NEWS_ID, useMockApi } from "./utils/mockApi"
import { gotoWithTransientRetry } from "./utils/navigation"

const TEST_TIMEOUTS = {
  short: 5000,
  medium: 10000,
  long: 15000,
  extended: 25000,
}

const trackHydrationErrors = (page: Page): string[] => {
  const errors: string[] = []
  const capture = (message: string) => {
    if (/Hydration failed|hydration mismatch|Minified React error #418/i.test(message)) {
      errors.push(message)
    }
  }
  page.on("console", (message) => {
    if (message.type() === "error") capture(message.text())
  })
  page.on("pageerror", (error) => capture(error.message))
  return errors
}

const expectPersistedNews = async (page: Page, owner: string, timeout: number) => {
  // The fixture confirms this account and forces Russian on every document.
  // A shared legacy entry or another account's snapshot must not satisfy this.
  const cacheKey = `news:list:account:${encodeURIComponent(owner)}:ru`
  await expect(async () => {
    const cached = await page.evaluate((key) => localStorage.getItem(key), cacheKey)
    expect(cached, `Expected a news snapshot for ${cacheKey}`).not.toBeNull()
    const snapshot: unknown = JSON.parse(cached ?? "null")
    expect(snapshot).toEqual(expect.any(Array))
    expect(snapshot).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: MOCK_NEWS_ID, title: "Новость дня" })])
    )
    for (const item of snapshot as unknown[]) {
      expect(item).toEqual(
        expect.objectContaining({
          id: expect.any(String),
          title: expect.any(String),
          content: expect.any(String),
          created_at: expect.any(String),
        })
      )
    }
  }).toPass({ timeout })
}

test.describe("University ecosystem app", () => {
  test("allows a student to login and reach the dashboard", async ({ page }) => {
    const { login } = await useMockApi(page)
    await login(page)

    await expect(page.getByText(/Иван|Ivan/i)).toBeVisible({ timeout: TEST_TIMEOUTS.extended })
    const newsLink = page.getByRole("link", { name: /Новости|News/i }).first()
    await expect(newsLink).toBeVisible({ timeout: TEST_TIMEOUTS.extended })
  })

  test("supports navigation between main sections", async ({ page }) => {
    const { login } = await useMockApi(page)
    await login(page)

    await page.getByRole("link", { name: /Посмотреть все новости|See all news/i }).click()
    await expect(page).toHaveURL(/\/news$/)
    await expect(page.getByRole("heading", { name: /Новости|News/i })).toBeVisible()

    // A mobile WebKit view transition has previously left the News snapshot
    // over the Dashboard and kept the schedule link geometrically unstable.
    // Count actual transitions during the return navigation, so this regression
    // fails deterministically even when the renderer happens not to stall.
    if (test.info().project.name === "mobile-webkit") {
      await page.evaluate(() => {
        if (typeof document.startViewTransition !== "function") return
        const startViewTransition = document.startViewTransition.bind(document)
        document.startViewTransition = (update) => {
          sessionStorage.setItem("e2e:route-view-transitions", "1")
          return startViewTransition(update)
        }
      })
    }

    await page
      .getByRole("link", { name: /На главную|На главну|Home/i })
      .first()
      .click()
    await expect(page).toHaveURL(/\/dashboard$/)

    if (test.info().project.name === "mobile-webkit") {
      expect(
        await page.evaluate(() => sessionStorage.getItem("e2e:route-view-transitions"))
      ).toBeNull()
    }

    await page.getByRole("link", { name: /Полное расписание|Full schedule/i }).click()
    await expect(page).toHaveURL(/\/schedule$/)
    await expect(page.getByText(/Расписание|Schedule/i).first()).toBeVisible()
  })

  test("does not send a stale conditional news request after a reload", async ({ page }) => {
    const hydrationErrors = trackHydrationErrors(page)

    const mock = await useMockApi(page)
    await mock.login(page)

    await page.getByRole("link", { name: /Посмотреть все новости|See all news/i }).click()
    // The card's title link: a hover quick view repeats the title as a heading.
    await expect(page.getByRole("link", { name: /Новость дня|News of the day/i })).toBeVisible()

    // Wait for the authenticated account's cache effect to persist the feed.
    await expectPersistedNews(page, mock.state.profile.id, TEST_TIMEOUTS.medium)

    // The production cache deliberately batches localStorage writes and
    // flushes them when a tab becomes hidden. Reproduce that lifecycle edge
    // synchronously before creating a fresh document.
    await page.evaluate(() => {
      Object.defineProperty(document, "visibilityState", {
        configurable: true,
        value: "hidden",
      })
      document.dispatchEvent(new Event("visibilitychange"))
    })
    await page.reload({ waitUntil: "networkidle" })
    await expect(page.getByRole("link", { name: /Новость дня|News of the day/i })).toBeVisible()

    // Response bodies live only in memory (RZ-NEW-04), so a new document has no
    // signed copy to revalidate. It must fetch the feed in full rather than send
    // If-None-Match and then be unable to render a 304.
    expect(mock.state.newsLog.length).toBeGreaterThan(1)
    expect(mock.state.newsLog.every((entry) => entry.header === undefined)).toBe(true)
    expect(mock.state.newsLog.every((entry) => entry.status === 200)).toBe(true)
    expect(hydrationErrors).toEqual([])
  })

  test("reuses cached news data when the API is offline", async ({ page }) => {
    const mock = await useMockApi(page)
    await mock.login(page)

    // 1. Visit news page to populate localStorage
    await page.getByRole("link", { name: /Посмотреть все новости|See all news/i }).click()
    await expect(page.getByRole("link", { name: /Новость дня|News of the day/i })).toBeVisible()

    // 2. Verify the exact account's snapshot before testing the cold load.
    await expectPersistedNews(page, mock.state.profile.id, TEST_TIMEOUTS.short)

    // Keep the document server and auth endpoints available while making only
    // the news API unavailable. A fresh document must hydrate from the cache,
    // not from TanStack Query's previous in-memory result.
    await mock.setNewsOffline(true)
    try {
      await page.reload({ waitUntil: "domcontentloaded" })
      await expect(page.getByRole("link", { name: /Новость дня|News of the day/i })).toBeVisible({
        timeout: TEST_TIMEOUTS.long,
      })
    } finally {
      await mock.setNewsOffline(false)
    }
  })

  test("allows revoking secondary sessions from settings", async ({ page }) => {
    const hydrationErrors = trackHydrationErrors(page)
    const mock = await useMockApi(page)
    await mock.login(page)

    await gotoWithTransientRetry(page, "/settings")
    await expect(page.getByRole("heading", { name: /Settings|Настройки/i })).toBeVisible()

    // Sessions is a dedicated settings section. Keep the test aligned with
    // the product IA instead of relying on the security accordion from the
    // pre-split settings navigation.
    await page.getByRole("tab", { name: /Сессии|Sessions/i }).click()

    // Verify sessions list
    const sessionsAccordion = page.getByRole("button", {
      name: /Устройства и сессии|Devices (?:&|and) sessions/i,
    })
    await expect(sessionsAccordion).toBeVisible()
    await sessionsAccordion.click()
    await expect(page.getByText("Safari/17.0")).toBeVisible()

    const revokeButton = page.getByRole("button", { name: /^Завершить$|^Revoke$/i })
    await expect(revokeButton).toBeVisible()
    await expect(revokeButton).toBeEnabled()

    // Set up response listener first
    const responsePromise = page.waitForResponse(
      (resp) => resp.url().includes("/auth/sessions/") && resp.request().method() === "DELETE",
      { timeout: TEST_TIMEOUTS.extended }
    )

    // Use standard click which handles scrolling and visibility checks
    await revokeButton.click()

    const response = await responsePromise
    expect(response.ok()).toBeTruthy()

    // 1. Wait for success toast
    await expect(page.getByText(/Сессия завершена|Session ended/i).first()).toBeVisible({
      timeout: TEST_TIMEOUTS.long,
    })

    // 2. Reload to ensure persistence
    await page.reload()
    await page.getByRole("tab", { name: /Сессии|Sessions/i }).click()
    await page
      .getByRole("button", { name: /Устройства и сессии|Devices (?:&|and) sessions/i })
      .click()

    // 3. Verify the revoked state persists and the action is no longer offered.
    await expect(page.getByText(/^Завершена$|^Revoked$/i).first()).toBeVisible({
      timeout: TEST_TIMEOUTS.long,
    })
    await expect(page.getByRole("button", { name: /^Завершить$|^Revoke$/i })).toBeHidden()
    expect(hydrationErrors).toEqual([])
  })

  test("allows loading additional events from the events page", async ({ page }) => {
    const mock = await useMockApi(page)
    await mock.login(page)

    // The sentinel can be inside the viewport as soon as the SSR-hydrated
    // first page mounts. Arm the listener before navigation so an eager
    // IntersectionObserver fetch cannot race past the assertion.
    const nextEventsResponse = page.waitForResponse(
      (response) => {
        const url = new URL(response.url())
        return (
          response.request().method() === "GET" &&
          // The production client may target `http://api/v1/events` in the
          // preview harness, while the browser-gateway path is `/api/v1/events`.
          // Both represent the same endpoint; match the stable `/v1/events`
          // suffix so the assertion is origin-independent.
          url.pathname.endsWith("/v1/events") &&
          url.searchParams.has("cursor")
        )
      },
      { timeout: TEST_TIMEOUTS.extended }
    )

    // The initial page is SSR-prefetched, so its request may complete on the
    // server before the browser can observe it. Assert hydrated content rather
    // than waiting for a client-side response that is intentionally absent.
    await page.goto("/events")
    await page.waitForURL(/\/events$/)

    await expect(page.getByText(/(?:Событие|Event) uuid-10/i).first()).toBeVisible({
      timeout: TEST_TIMEOUTS.long,
    })

    // The current feed uses an IntersectionObserver sentinel instead of a
    // manual "load more" button. Reaching the last card on page one must
    // fetch the next cursor page.
    await page.getByTestId("events-next-page-sentinel").scrollIntoViewIfNeeded()
    await nextEventsResponse
    await expect(page.getByText(/(?:Событие|Event) uuid-25/i).first()).toBeVisible()
  })

  test("persists theme preference across reloads", async ({ page }) => {
    const mock = await useMockApi(page)
    await mock.login(page)

    await gotoWithTransientRetry(page, "/settings", { waitUntil: "networkidle" })
    await expect(page.getByRole("heading", { name: /Settings|Настройки/i })).toBeVisible()

    await page.evaluate(() => {
      localStorage.setItem("ue-mode", "dark")
    })

    await page.reload()
    await expect(page.locator("html")).toHaveClass(/dark/)
  })

  test("allows updating user profile settings", async ({ page }) => {
    const mock = await useMockApi(page)
    await mock.login(page)

    await gotoWithTransientRetry(page, "/settings?edit=1", { waitUntil: "networkidle" })

    const saveBtn = page.getByRole("button", { name: /Сохранить|Save/i })
    await expect(saveBtn).toBeVisible()

    const aboutInput = page.getByRole("textbox", { name: /О себе|About/i })
    const newBio = `Updated bio ${Date.now()}`
    await aboutInput.fill(newBio)
    const saveResponsePromise = page.waitForResponse((response) => {
      const request = response.request()
      const url = new URL(response.url())
      return request.method() === "PUT" && url.pathname === "/api/v1/users/me"
    })
    await saveBtn.click()

    const saveResponse = await saveResponsePromise
    expect(saveResponse.status()).toBe(200)
    const savedProfile = await saveResponse.json()
    expect(savedProfile).toMatchObject({
      id: mock.state.profile.id,
      profile_detail: { about: newBio },
    })
    await expect(aboutInput).toBeHidden()
    await expect(page.getByText(newBio, { exact: true })).toBeVisible()
    await page.reload()
    await expect(page.getByText(newBio, { exact: true })).toBeVisible()
  })
})
