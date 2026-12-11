import { expect, test } from "./test"
import { validateResponseBody } from "../../src/tests/contractValidator"
import { useMockApi } from "./utils/mockApi"

test("mock API answers credentialed requests to the same-origin API base", async ({ page }) => {
  await useMockApi(page, { authenticated: false })
  await page.goto("/login")

  const result = await page.evaluate(async () => {
    const response = await fetch("/api/v1/news?limit=1", { credentials: "include" })
    return { ok: response.ok, status: response.status, body: await response.json() }
  })

  expect(result.ok).toBe(true)
  expect(result.status).toBe(200)
  expect(result.body).toHaveProperty("items")
})

test("the page CSP refuses a cross-origin API host", async ({ page }) => {
  // The app only calls its own origin. A request to another API host must be
  // stopped by connect-src before any mock or network sees it.
  await useMockApi(page, { authenticated: false })
  await page.goto("/login")

  const outcome = await page.evaluate(async () => {
    try {
      await fetch("http://api/v1/news?limit=1", { credentials: "include" }) // intentional cross-origin probe
      return "fetched"
    } catch (error) {
      return error instanceof TypeError ? "blocked" : "other"
    }
  })

  expect(outcome).toBe("blocked")
})

test("mock API provides a stable WebSocket for authenticated pages", async ({ page }) => {
  await useMockApi(page, { authenticated: false })
  await page.goto("/login")

  const opened = await page.evaluate(
    () =>
      new Promise<boolean>((resolve) => {
        const socket = new WebSocket("ws://api/ws/chat?ticket=mock-ws-ticket") // intentional local mock service-host test
        const finish = (value: boolean) => {
          clearTimeout(timeout)
          socket.close()
          resolve(value)
        }
        const timeout = setTimeout(() => finish(false), 1000)

        socket.addEventListener("open", () => finish(true), { once: true })
        socket.addEventListener("error", () => finish(false), { once: true })
      })
  )

  expect(opened).toBe(true)
})

test("mock API notification collections satisfy their declared contracts", async ({ page }) => {
  const mock = await useMockApi(page)
  mock.state.profile.role = "admin"
  await page.goto("/login")

  const responses = await page.evaluate(async () => {
    const notificationsResponse = await fetch("/api/v1/notifications")
    const deadLetterResponse = await fetch("/api/v1/notifications/admin/dead-letter")

    return {
      notifications: {
        status: notificationsResponse.status,
        body: (await notificationsResponse.json()) as unknown,
      },
      deadLetter: {
        status: deadLetterResponse.status,
        body: (await deadLetterResponse.json()) as unknown,
      },
    }
  })

  expect(responses.notifications.status).toBe(200)
  validateResponseBody({
    path: "/api/v1/notifications",
    method: "GET",
    statusCode: responses.notifications.status,
    body: responses.notifications.body,
  })
  expect(responses.notifications.body).toEqual({
    items: [],
    unread_count: 0,
    has_more: false,
    next_cursor: null,
  })

  expect(responses.deadLetter.status).toBe(200)
  expect(responses.deadLetter.body).toMatchObject({
    items: expect.any(Array),
    total: 2,
  })
  expect(Object.keys(responses.deadLetter.body as Record<string, unknown>).sort()).toEqual([
    "items",
    "total",
  ])
  const deadLetterItems = (responses.deadLetter.body as { items: unknown[] }).items
  expect(deadLetterItems).toHaveLength(2)
  for (const item of deadLetterItems) {
    expect(Object.keys(item as Record<string, unknown>).sort()).toEqual([
      "attempts",
      "claimed_at",
      "enqueued_at",
      "id",
      "kind",
      "last_error",
      "locale",
      "next_retry_at",
      "record_id",
    ])
  }
})

test("mock API rejects unauthenticated notification dead-letter access", async ({ page }) => {
  await useMockApi(page, { authenticated: false })
  await page.goto("/login")

  const response = await page.evaluate(async () => {
    const result = await fetch("/api/v1/notifications/admin/dead-letter")
    return { status: result.status, body: await result.json() }
  })

  expect(response).toEqual({ status: 401, body: { detail: "Unauthorized" } })
})

test("mock API answers the remaining shell and settings calls with their contracts", async ({
  page,
}) => {
  const mock = await useMockApi(page)
  await page.goto("/login")

  type CallInit = { method?: string; headers?: Record<string, string>; body?: string }
  const call = (path: string, init: CallInit = {}) =>
    page.evaluate(
      async ({ path, init }) => {
        const response = await fetch(path, init)
        const text = await response.text()
        return { status: response.status, body: text ? (JSON.parse(text) as unknown) : null }
      },
      { path, init }
    )
  const expectContract = (
    path: string,
    method: string,
    response: { status: number; body: unknown }
  ) => validateResponseBody({ path, method, statusCode: response.status, body: response.body })

  const cspReport = await call("/api/v1/csp-report", {
    method: "POST",
    headers: { "Content-Type": "application/csp-report" },
    body: JSON.stringify({ "csp-report": { "violated-directive": "img-src" } }),
  })
  expect(cspReport).toEqual({ status: 204, body: null })

  const stepUp = await call("/api/v1/auth/mfa/step-up", { method: "POST" })
  expect(stepUp.status).toBe(202)
  expectContract("/api/v1/auth/mfa/step-up", "POST", stepUp)
  expect(stepUp.body).toEqual(mock.state.mfa.stepUpChallenge)

  // The hook rejects a page whose limit, cursor or has_more/next_cursor pair
  // disagrees with the request, so assert the same invariants here.
  const myEvents = await call("/api/v1/events/my/page?limit=2")
  expect(myEvents.status).toBe(200)
  expectContract("/api/v1/events/my/page", "GET", myEvents)
  expect(myEvents.body).toMatchObject({
    total: null,
    limit: 2,
    cursor: null,
    next_cursor: "2",
    has_more: true,
  })
  const lastMyEvents = await call("/api/v1/events/my/page?limit=2&cursor=2")
  expectContract("/api/v1/events/my/page", "GET", lastMyEvents)
  expect(lastMyEvents.body).toMatchObject({ cursor: "2", next_cursor: null, has_more: false })
  const registrations = [
    ...(myEvents.body as { items: unknown[] }).items,
    ...(lastMyEvents.body as { items: unknown[] }).items,
  ]
  expect(registrations).toHaveLength(3)
  for (const event of registrations) {
    expect(event).toMatchObject({ is_registered: true, my_qr_token: null })
  }

  const directory = await call("/api/v1/users?limit=10&full_name=%D1%80%D0%BE")
  expect(directory.status).toBe(200)
  expectContract("/api/v1/users", "GET", directory)
  expect(directory.body).toEqual([
    expect.objectContaining({ full_name: "Мария Петрова", role: "teacher" }),
    expect.objectContaining({ full_name: "Пётр Сидоров", role: "student" }),
  ])
  for (const user of directory.body as Record<string, unknown>[]) {
    expect(user).not.toHaveProperty("email")
  }

  mock.state.profile.role = "admin"
  const adminList = await call(`/api/v1/users?group_id=${mock.state.profile.group_id}`)
  expect(adminList.status).toBe(200)
  expectContract("/api/v1/users", "GET", adminList)
  expect(adminList.body).toEqual([
    expect.objectContaining({ id: mock.state.profile.id, email: mock.state.profile.email }),
    expect.objectContaining({ email: "classmate@example.com", is_active: true }),
  ])
})
