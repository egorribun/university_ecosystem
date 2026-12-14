import type { Page, Route } from "@playwright/test"

import { expect, test } from "./test"
import { useMockApi } from "./utils/mockApi"

/**
 * Layout regressions in the messenger and the notification surfaces that a
 * DOM-only unit test cannot see: each case measures real boxes in Chromium.
 *
 * - A long peer name stays on one line inside the chat header.
 * - A multi-line draft grows the composer without hiding the latest message.
 * - At exactly 768 px the messenger uses its two-pane layout (the bottom nav
 *   is already hidden there).
 * - The notification panel fits a short landscape phone and takes focus.
 * - Clearing every notification asks first; only the confirmation deletes.
 * - A long push toast wraps inside a 360 px viewport.
 */

const ME = "uuid-1"
const CHAT_ID = "00000000-0000-4000-9000-000000000001"
const LONG_NAME = "Константин Константинопольский-Великолепнейший Александрович фон Штрудельбергер"

const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString()
const person = (id: string, fullName: string) => ({
  id,
  email: `${id}@example.test`,
  full_name: fullName,
  avatar_url: null,
  is_active: true,
})
const me = person(ME, "Иван Иванов")
const peer = person("00000000-0000-4000-8000-000000000101", LONG_NAME)

const messages = Array.from({ length: 16 }, (_, index) => {
  const mine = index % 3 === 0
  return {
    id: `00000000-0000-4000-a000-${String(index).padStart(12, "0")}`,
    chat_id: CHAT_ID,
    sender_id: mine ? ME : peer.id,
    content: `Сообщение ${index + 1}: ${mine ? "моё" : "от собеседника"}`,
    created_at: minutesAgo((16 - index) * 30),
    read_status: mine,
    read_at: mine ? minutesAgo((16 - index) * 30 - 1) : null,
    sender: mine ? me : peer,
    reactions: [],
  }
})

const chat = {
  id: CHAT_ID,
  chat_type: "dm",
  name: null,
  created_by: null,
  participants: [me, peer],
  last_message: {
    id: messages.at(-1)!.id,
    chat_id: CHAT_ID,
    sender_id: messages.at(-1)!.sender_id,
    content: messages.at(-1)!.content,
    created_at: messages.at(-1)!.created_at,
    read_status: true,
  },
  unread_count: 0,
  created_at: minutesAgo(10_000),
  updated_at: messages.at(-1)!.created_at,
}

const notifications = Array.from({ length: 10 }, (_, index) => ({
  id: `00000000-0000-4000-b000-${String(index).padStart(12, "0")}`,
  title: `Уведомление ${index + 1}`,
  body: `Текст уведомления номер ${index + 1}, достаточно длинный для двух строк.`,
  type: "news.published",
  url: null,
  created_at: minutesAgo(index * 60),
  read: index >= 3,
  read_at: index >= 3 ? minutesAgo(1) : null,
}))

const fulfillJson = (route: Route, body: unknown, status = 200) =>
  route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) })

// Chat and notification routes on top of the shared mock API (registered
// after it, so these handlers answer first).
async function routeMessengerData(page: Page) {
  await page.route(
    (url) => /^\/api(\/v1)?\/chats(\/|$|\?)/u.test(url.pathname),
    async (route) => {
      const request = route.request()
      const path = new URL(request.url()).pathname.replace(/^\/api(\/v1)?/u, "")
      if (path === "/chats") return fulfillJson(route, { items: [chat], has_more: false })
      if (path === `/chats/${CHAT_ID}`) return fulfillJson(route, chat)
      if (path === `/chats/${CHAT_ID}/messages` && request.method() === "GET") {
        return fulfillJson(route, { items: messages, has_more: false, next_cursor: null })
      }
      if (path === `/chats/${CHAT_ID}/read` || path === `/chats/${CHAT_ID}/typing`) {
        return fulfillJson(route, { status: "ok" })
      }
      return route.fallback()
    }
  )
  await page.route(
    (url) => /^\/api(\/v1)?\/notifications(\/|$|\?)/u.test(url.pathname),
    (route) =>
      fulfillJson(route, {
        items: notifications,
        unread_count: 3,
        has_more: false,
        next_cursor: null,
      })
  )
}

const distanceFromEnd = (page: Page) =>
  page
    .getByRole("log")
    .first()
    .evaluate((element) => element.scrollHeight - element.scrollTop - element.clientHeight)

test.describe("messenger and notification layout", () => {
  test.beforeEach(async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" })
  })

  test("a long peer name stays on one line inside the chat header", async ({ page }) => {
    await page.setViewportSize({ width: 360, height: 800 })
    await useMockApi(page, { authenticated: true, language: "ru" })
    await routeMessengerData(page)
    await page.goto(`/messenger/${CHAT_ID}`)

    const heading = page.getByRole("heading", { level: 2, name: LONG_NAME })
    await expect(heading).toBeVisible()
    const toggle = page.locator("#chat-menu-toggle")
    const headingBox = (await heading.boundingBox())!
    const toggleBox = (await toggle.boundingBox())!
    // One line of text, ending before the header actions instead of under them.
    expect(headingBox.height).toBeLessThan(32)
    expect(headingBox.x + headingBox.width).toBeLessThanOrEqual(toggleBox.x)
    await expect(heading.locator("xpath=..")).toHaveAttribute("title", LONG_NAME)
  })

  test("a multi-line draft grows the composer and keeps the latest message in view", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 })
    await useMockApi(page, { authenticated: true, language: "ru" })
    await routeMessengerData(page)
    await page.goto(`/messenger/${CHAT_ID}`)
    const latest = page.getByRole("log").getByText("Сообщение 16: моё")
    await expect(latest).toBeVisible()
    await expect.poll(() => distanceFromEnd(page)).toBeLessThanOrEqual(1)

    const composer = page.locator("#chat-message-input")
    const singleLine = (await composer.boundingBox())!.height
    await composer.fill(["один", "два", "три", "четыре", "пять"].join("\n"))

    await expect
      .poll(async () => (await composer.boundingBox())!.height)
      .toBeGreaterThan(singleLine * 2)
    await expect.poll(() => distanceFromEnd(page)).toBeLessThanOrEqual(1)
    await expect(latest).toBeInViewport({ ratio: 1 })
  })

  test("at exactly 768 px the messenger shows the list beside the open chat", async ({ page }) => {
    await page.setViewportSize({ width: 768, height: 1024 })
    await useMockApi(page, { authenticated: true, language: "ru" })
    await routeMessengerData(page)
    await page.goto(`/messenger/${CHAT_ID}`)

    await expect(page.getByRole("heading", { level: 2, name: LONG_NAME })).toBeVisible()
    await expect(page.locator("#messenger-new-chat-btn")).toBeVisible()
  })

  test("the notification panel fits a short landscape phone and takes focus", async ({ page }) => {
    await page.setViewportSize({ width: 568, height: 320 })
    await useMockApi(page, { authenticated: true, language: "ru" })
    await routeMessengerData(page)
    await page.goto("/dashboard")

    const bell = page.getByRole("button", { name: "Открыть уведомления: 3 непрочитанных" })
    await expect(bell).toBeVisible()
    await bell.focus()
    await page.keyboard.press("Enter")

    const panel = page.getByRole("dialog", { name: "Уведомления" })
    await expect(panel).toBeFocused()
    await expect(panel.getByText("3 новых")).toBeVisible()
    const box = (await panel.boundingBox())!
    expect(box.y + box.height).toBeLessThanOrEqual(320)

    await page.keyboard.press("Tab")
    await expect(panel.getByRole("button", { name: "Прочитать все" })).toBeFocused()
    await page.keyboard.press("Shift+Tab")
    await expect(panel).toBeHidden()
    await expect(bell).toBeFocused()
  })

  test("each notification tells when it arrived", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 })
    await useMockApi(page, { authenticated: true, language: "ru" })
    await routeMessengerData(page)
    await page.goto("/dashboard")

    await page.getByRole("button", { name: "Открыть уведомления: 3 непрочитанных" }).click()
    const panel = page.getByRole("dialog", { name: "Уведомления" })
    const times = panel.locator("time")
    await expect(times).toHaveCount(notifications.length)

    const newest = times.first()
    await expect(newest).toHaveAttribute("datetime", notifications[0]!.created_at)
    await expect(newest).toHaveText(/^(только что|\d+ минут[уы]? назад)$/u)
    // The full date and time stay available on hover.
    await expect(newest).toHaveAttribute("title", /\d{4}.*\d{2}:\d{2}/u)
    await expect(newest).toBeVisible()
    await expect(times.nth(3)).toHaveAttribute("datetime", notifications[3]!.created_at)
  })

  test("clearing every notification asks first, and cancelling deletes nothing", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 })
    await useMockApi(page, { authenticated: true, language: "ru" })
    await routeMessengerData(page)
    const deletions: string[] = []
    await page.route(
      (url) => /^\/api(\/v1)?\/notifications$/u.test(url.pathname),
      (route) => {
        if (route.request().method() !== "DELETE") return route.fallback()
        deletions.push(route.request().url())
        return fulfillJson(route, { ok: true })
      }
    )
    await page.goto("/dashboard")

    const bell = page.getByRole("button", { name: "Открыть уведомления: 3 непрочитанных" })
    await bell.click()
    const panel = page.getByRole("dialog", { name: "Уведомления" })
    const clear = panel.getByRole("button", { name: "Очистить" })
    await clear.click()

    const confirmation = page.getByRole("alertdialog", { name: "Удалить все уведомления?" })
    await expect(confirmation).toBeVisible()
    // Focus is inside the question, and the panel behind it stays open.
    await expect(confirmation.getByRole("button", { name: "Отмена" })).toBeFocused()
    await expect(panel).toBeVisible()

    await page.keyboard.press("Escape")
    await expect(confirmation).toBeHidden()
    await expect(panel).toBeVisible()
    await expect(clear).toBeFocused()
    await expect(panel.getByText("Уведомление 1", { exact: true })).toBeVisible()
    expect(deletions).toEqual([])

    await clear.click()
    await confirmation.getByRole("button", { name: "Отмена" }).click()
    await expect(confirmation).toBeHidden()
    await expect(clear).toBeFocused()
    expect(deletions).toEqual([])
  })

  test("confirming the question deletes every notification once and closes the panel", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 })
    await useMockApi(page, { authenticated: true, language: "ru" })
    await routeMessengerData(page)
    const deletions: string[] = []
    await page.route(
      (url) => /^\/api(\/v1)?\/notifications$/u.test(url.pathname),
      (route) => {
        if (route.request().method() !== "DELETE") return route.fallback()
        deletions.push(route.request().url())
        return fulfillJson(route, { ok: true })
      }
    )
    await page.goto("/dashboard")

    const bell = page.getByRole("button", { name: "Открыть уведомления: 3 непрочитанных" })
    await bell.click()
    const panel = page.getByRole("dialog", { name: "Уведомления" })
    await panel.getByRole("button", { name: "Очистить" }).click()
    await page
      .getByRole("alertdialog", { name: "Удалить все уведомления?" })
      .getByRole("button", { name: "Удалить" })
      .click()

    await expect(panel).toBeHidden()
    await expect(bell).toBeFocused()
    expect(deletions).toHaveLength(1)
  })

  test("a long push toast wraps inside a 360 px viewport", async ({ page }) => {
    await page.addInitScript(() => {
      const listeners = new Set<EventListener>()
      const registration = {
        active: null,
        waiting: null,
        installing: null,
        showNotification: () => Promise.resolve(),
        unregister: () => Promise.resolve(true),
        addEventListener() {},
        removeEventListener() {},
      }
      const container = {
        controller: {},
        ready: Promise.resolve(registration),
        register: async () => registration,
        getRegistration: async () => registration,
        getRegistrations: async () => [registration],
        addEventListener: (type: string, listener: EventListener) => {
          if (type === "message") listeners.add(listener)
        },
        removeEventListener: (_type: string, listener: EventListener) => {
          listeners.delete(listener)
        },
        // Firefox and WebKit: useMockApi keeps a marked double instead of
        // replacing it with its own stub, whose listeners receive nothing.
        __e2eMockServiceWorker: true,
      }
      Object.defineProperty(navigator, "serviceWorker", { configurable: true, value: container })
      Object.assign(window, {
        __emitServiceWorkerMessage: (data: unknown) =>
          listeners.forEach((listener) => listener(new MessageEvent("message", { data }))),
        __serviceWorkerListeners: () => listeners.size,
      })
    })
    await page.setViewportSize({ width: 360, height: 800 })
    await useMockApi(page, { authenticated: true, language: "ru", serviceWorker: "preserve" })
    await routeMessengerData(page)
    await page.goto("/dashboard")
    await page.waitForFunction(
      () =>
        (
          window as unknown as { __serviceWorkerListeners: () => number }
        ).__serviceWorkerListeners() > 0
    )

    const title =
      "Очень длинный заголовок push-уведомления, который не помещается в одну строку на телефоне"
    await expect
      .poll(async () => {
        await page.evaluate((toastTitle) => {
          ;(
            window as unknown as { __emitServiceWorkerMessage: (data: unknown) => void }
          ).__emitServiceWorkerMessage({
            type: "PUSH_NOTIFICATION",
            recipientUserId: "uuid-1",
            toast: {
              title: toastTitle,
              body: "Расписание изменилось, проверьте новое время занятий.",
              data: { severity: "info", recipientUserId: "uuid-1" },
              timestamp: Date.now(),
            },
          })
        }, title)
        return page.getByRole("heading", { name: title }).count()
      })
      .toBe(1)

    const toast = page
      .getByRole("status")
      .filter({ has: page.getByRole("heading", { name: title }) })
    const box = (await toast.boundingBox())!
    const viewportWidth = await page.evaluate(() => document.documentElement.clientWidth)
    expect(box.x).toBeGreaterThanOrEqual(16)
    expect(box.x + box.width).toBeLessThanOrEqual(viewportWidth - 16)
    await expect(page.getByRole("heading", { name: title })).toBeInViewport({ ratio: 1 })
  })
})
