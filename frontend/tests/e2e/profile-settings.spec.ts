/**
 * E2E: Profile / Settings page flows.
 *
 * WHY: Settings pages contain critical user-data flows (password change,
 * notification prefs, avatar upload). These smoke tests confirm the shell
 * renders without crashes before a user even authenticates, catching bundler
 * regressions that would otherwise only surface in production.
 */
import { test, expect } from "./test"
import { useMockApi } from "./utils/mockApi"

test.describe("Profile Settings — ", () => {
  test("opens an achievement detail dialog", async ({ page }) => {
    const mock = await useMockApi(page, { language: "ru" })
    mock.state.profile.profile_detail = {
      ...mock.state.profile.profile_detail,
      achievements: "Научная награда | Университет | 2026 | https://example.org/award",
    }
    await mock.login(page)
    await page.goto("/settings")

    const profile = page.getByRole("tabpanel", { name: "Аккаунт", exact: true })
    await expect(profile.getByRole("heading", { name: "Достижения", exact: true })).toBeVisible()
    await profile.getByRole("button", { name: "Научная награда", exact: true }).click()

    const dialog = page.getByRole("dialog", { name: "Научная награда", exact: true })
    await expect(dialog).toBeVisible()
    await expect(dialog.getByText("Университет", { exact: true })).toBeVisible()
    await expect(dialog.getByRole("link", { name: "Открыть ссылку", exact: true })).toHaveAttribute(
      "href",
      "https://example.org/award"
    )
    await dialog.getByRole("button", { name: "Закрыть", exact: true }).click()
    await expect(dialog).toHaveCount(0)
  })

  test("saving one field keeps what was changed elsewhere in the meantime", async ({ page }) => {
    const mock = await useMockApi(page, { language: "ru" })
    await mock.login(page)
    await page.goto("/settings?edit=1")
    const telegram = page.locator("#profile-telegram")
    await expect(telegram).toHaveValue("@ivan")

    // Another device writes to the account after this page has read it.
    mock.state.profile.profile_detail = {
      ...mock.state.profile.profile_detail!,
      about: "Изменено с телефона",
    }
    await telegram.fill("@ivan_new")
    await page.getByRole("button", { name: "Сохранить", exact: true }).click()

    await expect(telegram).toHaveCount(0)
    expect(mock.state.profile.profile_detail).toMatchObject({
      telegram: "@ivan_new",
      about: "Изменено с телефона",
    })
    await expect(page.getByText("Изменено с телефона", { exact: true })).toBeVisible()
  })

  test("settings route resolves to settings or login (no crash)", async ({ page }) => {
    const errors: string[] = []
    page.on("pageerror", (err) => {
      if (!err.message.includes("ResizeObserver")) errors.push(err.message)
    })

    await page.goto("/settings", { waitUntil: "domcontentloaded" })
    await expect(page).toHaveURL(/settings|profile|login|\/$/)
    expect(errors).toHaveLength(0)
  })

  test("anonymous settings navigation reaches a usable login and preserves its destination", async ({
    page,
  }) => {
    // A legacy numeric tab is canonicalised to its named tab before the
    // login redirect, so the preserved destination is the canonical URL.
    await page.goto("/settings?tab=2", { waitUntil: "domcontentloaded" })

    await expect(page).toHaveURL(
      (url) =>
        url.pathname === "/login" && url.searchParams.get("redirect") === "/settings?tab=security"
    )
    const email = page.getByRole("textbox", { name: /^e-?mail$/i })
    const password = page.getByLabel(/^(пароль|password)$/i)
    await expect(email).toBeVisible()
    await expect(email).toBeEnabled()
    await expect(password).toBeVisible()
    await expect(password).toBeEnabled()
  })

  test("settings page body has rendered content", async ({ page }) => {
    await page.goto("/settings")
    await expect(page.locator("body")).toBeVisible()
    const text = await page.locator("body").innerText()
    expect(text.trim().length).toBeGreaterThan(0)
  })

  test("profile route resolves without uncaught errors", async ({ page }) => {
    const errors: string[] = []
    page.on("pageerror", (err) => {
      if (
        !err.message.includes("ResizeObserver") &&
        !err.message.includes("AbortError") &&
        !err.message.includes("NetworkError")
      ) {
        errors.push(err.message)
      }
    })
    await page.goto("/profile", { waitUntil: "domcontentloaded" })
    expect(errors).toHaveLength(0)
  })
})
