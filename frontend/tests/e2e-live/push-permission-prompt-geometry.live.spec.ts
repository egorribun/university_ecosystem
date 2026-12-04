import { randomUUID } from "node:crypto"
import type { Locator, Page } from "@playwright/test"
import { expect, freshPassword, loginAs, loginWith, ownedSessionOrigin } from "./fixtures"
import { test } from "./native-push-profile-fixtures"
import {
  TABLET_VIEWPORT,
  bottomNavigationExpected,
  promptGeometryVerdict,
  selectRegistrableEvent,
  type PromptRect,
} from "./push-permission-prompt-geometry.decisions.mjs"

test.use({ channel: "chromium" })
// This scenario never calls pushManager.subscribe, so it keeps the locked Chromium build.
test.use({ nativePushChannel: "chromium" })

type JsonStatus = { status: number; body: Record<string, unknown> | null }

async function fetchWithBrowserCsrf(
  page: Page,
  route: string,
  method: "POST" | "DELETE",
  payload?: Record<string, unknown>
): Promise<JsonStatus> {
  return page.evaluate(
    async ({ requestRoute, requestMethod, requestPayload }) => {
      const csrfCookie = document.cookie
        .split(";")
        .map((part) => part.trim())
        .find((part) => part.startsWith("csrf_token="))
      if (!csrfCookie) return { status: 0, body: null }
      const response = await fetch(requestRoute, {
        method: requestMethod,
        credentials: "same-origin",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          "X-CSRF-Token": decodeURIComponent(csrfCookie.slice("csrf_token=".length)),
          "X-Requested-With": "XMLHttpRequest",
        },
        body: requestPayload === undefined ? undefined : JSON.stringify(requestPayload),
      })
      const body = (await response.json().catch(() => null)) as Record<string, unknown> | null
      return { status: response.status, body }
    },
    { requestRoute: route, requestMethod: method, requestPayload: payload }
  )
}

async function promptRect(closeButton: Locator): Promise<PromptRect | null> {
  return closeButton.evaluate((button) => {
    // The prompt root is the nearest fixed-position ancestor of its own close control.
    let element: Element | null = button
    while (element && getComputedStyle(element).position !== "fixed") {
      element = element.parentElement
    }
    if (!element) return null
    const rect = element.getBoundingClientRect()
    return { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom }
  })
}

async function expectPromptFits(
  page: Page,
  closeButton: Locator,
  bottomNavigation: Locator
): Promise<void> {
  const viewport = page.viewportSize()
  if (!viewport) throw new Error("The push prompt geometry needs a fixed viewport")
  if (bottomNavigationExpected(viewport.width)) {
    await expect(bottomNavigation).toBeVisible()
  } else {
    await expect(bottomNavigation).toBeHidden()
  }
  await expect(closeButton).toBeVisible()
  await expect
    .poll(
      async () => {
        const navigationBox = bottomNavigationExpected(viewport.width)
          ? await bottomNavigation.boundingBox()
          : null
        return promptGeometryVerdict(
          await promptRect(closeButton),
          viewport,
          navigationBox ? navigationBox.y : null
        )
      },
      { message: `the push prompt fits ${viewport.width}x${viewport.height}` }
    )
    .toEqual({ insideViewport: true, clearsNavigation: true })
}

test("the push permission prompt fits the viewport and clears the bottom navigation at the project width and 768 px", async ({
  browser,
  page,
}) => {
  const email = `live-push-prompt-${randomUUID()}@university.dev`
  const fullName = `Live Push Prompt ${randomUUID()}`
  const password = freshPassword()
  const adminContext = await browser.newContext({
    baseURL: ownedSessionOrigin(),
    ignoreHTTPSErrors: true,
    locale: "ru-RU",
  })
  const adminPage = await adminContext.newPage()
  let createdUserId: string | null = null
  let registeredEventId: string | null = null

  try {
    await loginAs(adminPage, "admin")
    const creation = await fetchWithBrowserCsrf(adminPage, "/api/v1/users", "POST", {
      email,
      full_name: fullName,
      password,
      role: "student",
    })
    if (typeof creation.body?.id === "string") createdUserId = creation.body.id
    expect(creation.status, "admin creates a synthetic student owned by this test").toBe(200)
    if (!createdUserId) throw new Error("Synthetic student creation returned no account id")

    await loginWith(page, email, password)
    const pushState = await page.evaluate(async () => {
      const supported =
        "serviceWorker" in navigator &&
        "PushManager" in window &&
        typeof Notification !== "undefined"
      if (!supported) return { supported, permission: "unsupported" }
      await navigator.serviceWorker.ready
      return { supported, permission: Notification.permission }
    })
    expect(pushState.supported, "the profile exposes the native push APIs").toBe(true)
    expect(pushState.permission, "the fresh profile has not decided notifications").toBe("default")

    const eventsResponse = await page.request.get("/api/v1/events?limit=100")
    expect(eventsResponse.ok(), "the synthetic student can list live events").toBe(true)
    const events = (await eventsResponse.json()) as { items?: unknown }
    const eventId = selectRegistrableEvent(events.items, Date.now())
    if (!eventId) throw new Error("The live seed has no open event for registration")

    await page.goto(`/events/${encodeURIComponent(eventId)}`)
    const closeButton = page.getByRole("button", {
      name: "Скрыть подсказки об уведомлениях",
      exact: true,
    })
    const bottomNavigation = page.getByRole("navigation", {
      name: "Основная навигация",
      exact: true,
    })
    const registerButton = page.getByRole("button", { name: "Зарегистрироваться", exact: true })
    await expect(registerButton).toBeVisible()
    await expect(closeButton, "only a successful registration opens the prompt").toHaveCount(0)

    const registrationPromise = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname === "/api/v1/events/attendance"
    )
    await registerButton.click()
    const registration = await registrationPromise
    if (registration.ok()) registeredEventId = eventId
    expect(registration.status(), "the real backend registers the synthetic student").toBe(200)
    await expect(
      page.getByRole("button", { name: "Отменить регистрацию", exact: true })
    ).toBeVisible()

    await expectPromptFits(page, closeButton, bottomNavigation)
    await expect(page.getByRole("button", { name: "Разрешить", exact: true })).toBeVisible()

    await page.setViewportSize(TABLET_VIEWPORT)
    await expectPromptFits(page, closeButton, bottomNavigation)

    expect(
      await page.evaluate(() => Notification.permission),
      "showing the prompt must not request permission"
    ).toBe("default")
  } finally {
    try {
      if (registeredEventId) {
        const unregister = await fetchWithBrowserCsrf(page, "/api/v1/events/attendance", "DELETE", {
          event_id: registeredEventId,
        })
        expect(unregister.status, "cleanup cancels only this test's registration").toBe(200)
        expect(unregister.body?.ok).toBe(true)
      }
    } finally {
      try {
        if (createdUserId) {
          const deletion = await fetchWithBrowserCsrf(
            adminPage,
            `/api/v1/users/${encodeURIComponent(createdUserId)}`,
            "DELETE"
          )
          expect(deletion.status, "cleanup deletes only the synthetic student").toBe(200)
          expect(deletion.body?.deleted).toBe(true)
        }
      } finally {
        await adminContext.close()
      }
    }
  }
})
