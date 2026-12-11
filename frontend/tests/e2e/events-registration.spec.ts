import { expect, test, type Page, type Route } from "./test"
import { useMockApi } from "./utils/mockApi"
import { gotoWithTransientRetry } from "./utils/navigation"

/**
 * Events registration specs.
 *
 * Covers the event registration lifecycle against the real EventOut / EventAttendanceOut
 * API contracts (`POST /api/v1/events/attendance` and `DELETE /api/v1/events/attendance`):
 *   1. Full registration flow — student opens an active event and registers.
 *   2. Closed registration — when an event has ended (`is_active: false` / past `ends_at`),
 *      registration is hidden and the ended status is rendered.
 *   3. Cancellation flow — a registered student cancels registration and can register again.
 */

const now = Date.now()
const FUTURE_START = new Date(now + 48 * 60 * 60 * 1000).toISOString()
const FUTURE_END = new Date(now + 50 * 60 * 60 * 1000).toISOString()
const PAST_START = new Date(now - 72 * 60 * 60 * 1000).toISOString()
const PAST_END = new Date(now - 70 * 60 * 60 * 1000).toISOString()
const CREATED_AT = new Date(now - 96 * 60 * 60 * 1000).toISOString()

const MOCK_EVENT_OPEN = {
  id: "evt-open-1",
  title: "Open Registration Event",
  title_en: "Open Registration Event",
  description: "A test event with open registration",
  description_en: "A test event with open registration",
  location: "Main Hall",
  location_en: "Main Hall",
  event_type: "lecture",
  event_type_en: "lecture",
  starts_at: FUTURE_START,
  ends_at: FUTURE_END,
  created_at: CREATED_AT,
  created_by: "uuid-1",
  is_active: true,
  about: null,
  about_en: null,
  files: [],
  participant_count: 50,
  is_registered: false,
  my_qr_token: null as string | null,
}

const MOCK_EVENT_ENDED = {
  ...MOCK_EVENT_OPEN,
  id: "evt-ended-1",
  title: "Ended Registration Event",
  title_en: "Ended Registration Event",
  starts_at: PAST_START,
  ends_at: PAST_END,
  is_active: false,
  participant_count: 100,
  is_registered: false,
}

const MOCK_EVENT_REGISTERED = {
  ...MOCK_EVENT_OPEN,
  id: "evt-registered-1",
  title: "Already Registered Event",
  title_en: "Already Registered Event",
  participant_count: 51,
  is_registered: true,
  my_qr_token: "mock-qr-token-registered",
}

async function setupEventsMock(page: Page) {
  const registeredState = new Map<string, boolean>([
    [MOCK_EVENT_OPEN.id, false],
    [MOCK_EVENT_ENDED.id, false],
    [MOCK_EVENT_REGISTERED.id, true],
  ])

  const serializeEvent = (base: typeof MOCK_EVENT_OPEN) => {
    const isRegistered = registeredState.get(base.id) ?? base.is_registered
    const delta = isRegistered === base.is_registered ? 0 : isRegistered ? 1 : -1
    return {
      ...base,
      is_registered: isRegistered,
      participant_count: base.participant_count + delta,
      my_qr_token: isRegistered ? "mock-qr-token" : null,
    }
  }

  // Register after useMockApi so these LIFO handlers take precedence for events endpoints.
  await page.route("**/api/v1/events/attendance**", (route: Route) => {
    const method = route.request().method()
    const payload = route.request().postDataJSON() as { event_id?: string } | null
    const eventId = payload?.event_id ?? MOCK_EVENT_OPEN.id

    if (method === "POST") {
      registeredState.set(eventId, true)
      void route.fulfill({
        status: 201,
        contentType: "application/json",
        body: JSON.stringify({
          id: "att-uuid-1",
          event_id: eventId,
          user_id: "uuid-1",
          registered_at: new Date().toISOString(),
          qr_token: "mock-qr-token",
        }),
      })
      return
    }

    if (method === "DELETE") {
      registeredState.set(eventId, false)
      void route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ ok: true }),
      })
      return
    }

    void route.continue()
  })

  await page.route("**/api/v1/events**", (route: Route) => {
    const url = new URL(route.request().url())
    const path = url.pathname

    if (path.endsWith("/events") || path.endsWith("/events/")) {
      const items = [MOCK_EVENT_OPEN, MOCK_EVENT_ENDED, MOCK_EVENT_REGISTERED].map(serializeEvent)
      void route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          items,
          total: items.length,
          limit: 20,
          cursor: null,
          next_cursor: null,
          has_more: false,
        }),
      })
      return
    }

    if (path.endsWith(`/events/${MOCK_EVENT_OPEN.id}`)) {
      void route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(serializeEvent(MOCK_EVENT_OPEN)),
      })
      return
    }

    if (path.endsWith(`/events/${MOCK_EVENT_ENDED.id}`)) {
      void route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(serializeEvent(MOCK_EVENT_ENDED)),
      })
      return
    }

    if (path.endsWith(`/events/${MOCK_EVENT_REGISTERED.id}`)) {
      void route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(serializeEvent(MOCK_EVENT_REGISTERED)),
      })
      return
    }

    void route.fallback()
  })
}

test.describe("Events registration", () => {
  test("student can register for an open event", async ({ page }) => {
    const { login } = await useMockApi(page)
    await setupEventsMock(page)
    await login(page)

    await gotoWithTransientRetry(page, `/events/${MOCK_EVENT_OPEN.id}`, {
      waitUntil: "domcontentloaded",
      timeout: 30_000,
    })

    await expect(page.getByRole("heading", { name: MOCK_EVENT_OPEN.title })).toBeVisible()

    const registerButton = page.getByRole("button", {
      name: /Register|Зарегистрироваться/i,
    })
    await expect(registerButton).toBeVisible()
    await expect(registerButton).toBeEnabled()

    const responsePromise = page.waitForResponse(
      (resp) =>
        resp.url().includes("/events/attendance") &&
        resp.request().method() === "POST" &&
        resp.status() === 201
    )
    await registerButton.click()
    await responsePromise

    const cancelButton = page.getByRole("button", {
      name: /Cancel registration|Отменить регистрацию/i,
    })
    await expect(cancelButton).toBeVisible()
  })

  test("register button is hidden and ended status is announced when event is closed", async ({
    page,
  }) => {
    const { login } = await useMockApi(page)
    await setupEventsMock(page)
    await login(page)

    await gotoWithTransientRetry(page, `/events/${MOCK_EVENT_ENDED.id}`, {
      waitUntil: "domcontentloaded",
      timeout: 30_000,
    })

    await expect(page.getByRole("heading", { name: MOCK_EVENT_ENDED.title })).toBeVisible()

    const registerButton = page.getByRole("button", {
      name: /Register|Зарегистрироваться/i,
    })
    await expect(registerButton).not.toBeVisible()
    await expect(page.getByText(/Event ended|Мероприятие завершено/i)).toBeVisible()
  })

  test("registered student can cancel event registration", async ({ page }) => {
    const { login } = await useMockApi(page)
    await setupEventsMock(page)
    await login(page)

    await gotoWithTransientRetry(page, `/events/${MOCK_EVENT_REGISTERED.id}`, {
      waitUntil: "domcontentloaded",
      timeout: 30_000,
    })

    await expect(page.getByRole("heading", { name: MOCK_EVENT_REGISTERED.title })).toBeVisible()

    const cancelButton = page.getByRole("button", {
      name: /Cancel registration|Отменить регистрацию/i,
    })
    await expect(cancelButton).toBeVisible()

    const cancelResponsePromise = page.waitForResponse(
      (resp) =>
        resp.url().includes("/events/attendance") &&
        resp.request().method() === "DELETE" &&
        (resp.status() === 200 || resp.status() === 204)
    )
    await cancelButton.click()
    await cancelResponsePromise

    const registerAgain = page.getByRole("button", {
      name: /Register|Зарегистрироваться/i,
    })
    await expect(registerAgain).toBeVisible()
    await expect(registerAgain).toBeEnabled()
  })
})
