import { randomUUID } from "node:crypto"
import { expect, loginAs, test } from "./fixtures"

const ADMIN_TOPICS_PATH = "/api/v1/push/admin/topics"
const ADMIN_RELEASES_PATH = "/api/v1/push/admin/releases"

test("admin can read the seeded notification queue without changing it", async ({ page }) => {
  await loginAs(page, "admin")

  await page.goto("/admin/notifications")
  await expect(page).toHaveURL(/\/admin\/notifications$/u)
  await expect(
    page.getByRole("heading", {
      level: 1,
      name: /Notifications|Уведомления/u,
    })
  ).toBeVisible()
  await expect(page.getByRole("heading", { name: /User topics|Темы уведомлений/u })).toBeVisible()
  await expect(
    page.getByRole("heading", { name: /Release announcement|Объявление о релизе/u })
  ).toBeVisible()
})

for (const role of ["student", "teacher"] as const) {
  test(`${role} cannot view or mutate notification queue data`, async ({ page }) => {
    await loginAs(page, role)

    const identity = await page.request.get("/api/v1/users/me")
    expect(identity.status(), `${role} fixture is authenticated`).toBe(200)
    expect((await identity.json()).role, `${role} fixture has the expected role`).toBe(role)

    await page.goto("/admin/notifications")
    await expect(
      page,
      `${role} should be redirected from /admin/notifications to /dashboard`
    ).toHaveURL(/\/dashboard$/u)
    await expect(page.getByRole("heading", { name: /Notifications|Уведомления/u })).toHaveCount(0)

    await page.reload()
    await page.goto("/admin/notifications")
    await expect(
      page,
      `${role} remains denied after reload and a direct admin URL retry`
    ).toHaveURL(/\/dashboard$/u)

    const syntheticUserId = randomUUID()
    const topicsPath = `${ADMIN_TOPICS_PATH}/${syntheticUserId}`
    const response = await page.request.get(topicsPath)
    expect(response.status(), `${role} GET ${ADMIN_TOPICS_PATH}/{user_id} status`).toBe(403)

    const csrfToken = await page.evaluate(() => {
      const prefix = "csrf_token="
      const cookie = document.cookie
        .split(";")
        .map((part) => part.trim())
        .find((part) => part.startsWith(prefix))
      return cookie ? decodeURIComponent(cookie.slice(prefix.length)) : ""
    })
    expect(csrfToken, `${role} session has a CSRF token for safe authorization checks`).not.toBe("")

    const updateTopicsResponse = await page.request.put(topicsPath, {
      data: { topics: [] },
      headers: { "X-CSRF-Token": csrfToken },
    })
    expect(
      updateTopicsResponse.status(),
      `PUT ${ADMIN_TOPICS_PATH}/{user_id} must be forbidden`
    ).toBe(403)

    const releaseResponse = await page.request.post(ADMIN_RELEASES_PATH, {
      data: { version: "99.99.99" },
      headers: { "X-CSRF-Token": csrfToken },
    })
    expect(releaseResponse.status(), `POST ${ADMIN_RELEASES_PATH} must be forbidden`).toBe(403)
  })
}
