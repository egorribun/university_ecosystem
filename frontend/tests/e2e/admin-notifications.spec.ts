import { expect, test } from "./test"
import { useMockApi } from "./utils/mockApi"

const TARGET_USER_ID = "11111111-1111-4111-8111-111111111111"

test.describe("Admin notifications", () => {
  test("allows admins to manage user push topics and view release announcements", async ({
    page,
  }) => {
    const mock = await useMockApi(page)
    mock.state.profile.role = "admin"

    await mock.login(page)
    await page.waitForFunction(() => window.__APP_HYDRATED === true, null, { timeout: 15_000 })

    // The explicit E2E SSR marker intentionally models a student. Enter the
    // admin route through the hydrated router so this scenario exercises the
    // admin profile returned by the hermetic API fixture.
    await page
      .getByRole("button", {
        name: /Дополнительная навигация|Открыть меню|Additional navigation|Open menu/i,
      })
      .click()
    // Desktop overflow uses an ARIA `menuitem`, while the mobile drawer is a
    // navigation list of links. Both are the same accessible destination; use
    // the visible semantic contract without coupling the journey to a viewport.
    const notificationsLink = page
      .getByRole("menuitem", { name: /^(Уведомления|Notifications)$/i })
      .or(page.getByRole("link", { name: /^(Уведомления|Notifications)$/i }))
      .first()
    await notificationsLink.click()
    await page.waitForURL(/\/admin\/notifications$/)

    await expect(
      page.getByRole("heading", { level: 1, name: /^(Уведомления|Notifications)$/i })
    ).toBeVisible({ timeout: 15000 })
    await expect(page.getByRole("heading", { name: /Темы уведомлений|User topics/i })).toBeVisible()
    await expect(
      page.getByRole("heading", { name: /Объявление о релизе|Release announcement/i })
    ).toBeVisible()

    await page.getByRole("textbox", { name: /ID пользователя|User ID/i }).fill(TARGET_USER_ID)
    await page.getByRole("button", { name: /Загрузить темы|Load topics/i }).click()

    const newsTopic = page.getByRole("checkbox", {
      name: /Опубликованные новости|Published news/i,
    })
    const eventsTopic = page.getByRole("checkbox", {
      name: /Опубликованные мероприятия|Published events/i,
    })
    await expect(newsTopic).toBeChecked()
    await expect(eventsTopic).not.toBeChecked()

    await newsTopic.uncheck()
    await eventsTopic.check()
    await page.getByRole("button", { name: /^(Сохранить|Save topics)$/i }).click()

    await expect(
      page
        .getByRole("status")
        .filter({ hasText: /Темы успешно обновлены|Topics updated successfully/i })
    ).toBeVisible()
    await expect(newsTopic).not.toBeChecked()
    await expect(eventsTopic).toBeChecked()
  })

  test("redirects non-admin users away from the notifications page", async ({ page }) => {
    const mock = await useMockApi(page)
    await mock.login(page)
    await page.waitForFunction(() => window.__APP_HYDRATED === true, null, { timeout: 15_000 })

    await page.goto("/admin/notifications", { waitUntil: "domcontentloaded" })
    await expect(page).toHaveURL(/\/dashboard$/, { timeout: 15000 })
  })
})
