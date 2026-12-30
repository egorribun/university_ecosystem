import AxeBuilder from "@axe-core/playwright"
import { expect, test } from "./test"
import { useMockApi } from "./utils/mockApi"

/**
 * The confirmation mail for a new address links to /settings/email-confirm
 * with a one-time token in the fragment. The browser answers are synthetic: they check the
 * page and the request it sends, not the backend.
 */

const COPY = {
  en: {
    title: "Confirm new email",
    successTitle: "Email updated",
    success:
      "Your account now uses new.student@example.com. You've been signed out of all sessions. Sign in again with your new address.",
    rejectedTitle: "This link can't be used",
    missing:
      "The link has no token. Open the link from the email again, or request a new one in Settings → Security.",
    hint: "Request a new link in Settings → Security.",
    toSecurity: "Security settings",
    signIn: "Sign in",
    serverReason: "The email confirmation link is invalid or has expired",
  },
  ru: {
    title: "Подтверждение нового email",
    successTitle: "Email обновлён",
    success:
      "Теперь аккаунт использует new.student@example.com. Все сессии завершены — войдите снова с новым адресом.",
    rejectedTitle: "Ссылка недействительна",
    missing:
      "В ссылке нет токена. Откройте ссылку из письма ещё раз или запросите новую в разделе «Настройки» → «Безопасность».",
    hint: "Запросите новую ссылку в разделе «Настройки» → «Безопасность».",
    toSecurity: "Настройки безопасности",
    signIn: "Войти",
    serverReason: "Ссылка для подтверждения email недействительна или устарела",
  },
} as const

const CONFIRM_PATH = /\/users\/me\/email\/confirm$/u
const PROFILE = {
  id: "uuid-1",
  email: "new.student@example.com",
  full_name: "Иван Иванов",
  role: "student",
  is_active: true,
}

for (const language of ["en", "ru"] as const) {
  const copy = COPY[language]

  test.describe(`email change confirmation (${language.toUpperCase()})`, () => {
    test(`confirms the mailed token once and clears it from the address bar (${language})`, async ({
      page,
    }) => {
      await page.emulateMedia({ reducedMotion: "reduce" })
      await useMockApi(page, { authenticated: true, language })
      const confirmRequests: { token?: string }[] = []
      await page.route("**/*", async (route) => {
        const request = route.request()
        if (request.method() !== "POST" || !CONFIRM_PATH.test(new URL(request.url()).pathname)) {
          await route.fallback()
          return
        }
        confirmRequests.push(request.postDataJSON() as { token?: string })
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify(PROFILE),
        })
      })

      await page.goto("/settings/email-confirm#token=mailed-token-123", {
        waitUntil: "domcontentloaded",
      })
      await page.waitForFunction(() => window.__APP_HYDRATED === true)

      await expect(page.getByRole("heading", { level: 1, name: copy.title })).toBeVisible()
      await expect(page.getByText(copy.successTitle)).toBeVisible()
      await expect(page.getByRole("status").filter({ hasText: copy.success })).toBeVisible()
      await expect(page.getByRole("link", { name: copy.toSecurity })).toHaveCount(0)
      await expect(page.getByRole("button", { name: copy.signIn })).toBeVisible()
      expect(confirmRequests).toEqual([{ token: "mailed-token-123" }])
      // The one-time token must not stay in the URL, history or a bookmark.
      await expect(page).toHaveURL(/\/settings\/email-confirm$/u)

      const violations = await new AxeBuilder({ page })
        .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
        .disableRules(["color-contrast", "color-contrast-enhanced"])
        .analyze()
      expect(violations.violations).toEqual([])
    })

    test(`still accepts the query form of an earlier mail (${language})`, async ({ page }) => {
      await useMockApi(page, { authenticated: true, language })
      const confirmRequests: { token?: string }[] = []
      await page.route("**/*", async (route) => {
        const request = route.request()
        if (request.method() !== "POST" || !CONFIRM_PATH.test(new URL(request.url()).pathname)) {
          await route.fallback()
          return
        }
        confirmRequests.push(request.postDataJSON() as { token?: string })
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify(PROFILE),
        })
      })

      await page.goto("/settings/email-confirm?token=earlier-token", {
        waitUntil: "domcontentloaded",
      })

      await expect(page.getByText(copy.successTitle)).toBeVisible()
      expect(confirmRequests).toEqual([{ token: "earlier-token" }])
      await expect(page).toHaveURL(/\/settings\/email-confirm$/u)
    })

    test(`explains a link the server rejects (${language})`, async ({ page }) => {
      await page.emulateMedia({ reducedMotion: "reduce" })
      await useMockApi(page, { authenticated: true, language })
      await page.route("**/*", async (route) => {
        const request = route.request()
        if (request.method() !== "POST" || !CONFIRM_PATH.test(new URL(request.url()).pathname)) {
          await route.fallback()
          return
        }
        await route.fulfill({
          status: 400,
          contentType: "application/json",
          body: JSON.stringify({ detail: copy.serverReason }),
        })
      })

      await page.goto("/settings/email-confirm#token=expired-token", {
        waitUntil: "domcontentloaded",
      })
      await page.waitForFunction(() => window.__APP_HYDRATED === true)

      const alert = page.getByRole("alert").filter({ hasText: copy.rejectedTitle })
      await expect(alert).toBeVisible()
      await expect(alert).toContainText(copy.serverReason)
      await expect(alert).toContainText(copy.hint)
      await expect(page).toHaveURL(/\/settings\/email-confirm$/u)
    })

    test(`keeps the token out of the address when sign-in comes first (${language})`, async ({
      page,
    }) => {
      await useMockApi(page, { authenticated: false, language })
      const addresses: string[] = []
      page.on("framenavigated", (frame) => {
        if (frame === page.mainFrame()) addresses.push(frame.url())
      })

      await page.goto("/settings/email-confirm#token=mailed-token-123", {
        waitUntil: "domcontentloaded",
      })

      await expect(page).toHaveURL(/\/login\?redirect=%2Fsettings%2Femail-confirm$/u)
      // Sign-in never gets it, in any address on the way there.
      const signIn = addresses.filter((url) => url.includes("/login"))
      expect(signIn.filter((url) => url.includes("mailed-token-123"))).toEqual([])
    })

    test(`uses a second link pasted into the open page (${language})`, async ({ page }) => {
      await useMockApi(page, { authenticated: true, language })
      const confirmRequests: { token?: string }[] = []
      await page.route("**/*", async (route) => {
        const request = route.request()
        if (request.method() !== "POST" || !CONFIRM_PATH.test(new URL(request.url()).pathname)) {
          await route.fallback()
          return
        }
        confirmRequests.push(request.postDataJSON() as { token?: string })
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify(PROFILE),
        })
      })
      await page.goto("/settings/email-confirm#token=first-token", {
        waitUntil: "domcontentloaded",
      })
      await expect(page.getByText(copy.successTitle)).toBeVisible()
      await expect(page).toHaveURL(/\/settings\/email-confirm$/u)

      await page.evaluate(() => {
        window.location.hash = "token=second-token"
      })

      await expect
        .poll(() => confirmRequests)
        .toEqual([{ token: "first-token" }, { token: "second-token" }])
      await expect(page).toHaveURL(/\/settings\/email-confirm$/u)
    })

    test(`confirms after sign-in without the token in any address (${language})`, async ({
      page,
    }) => {
      await useMockApi(page, { authenticated: false, language })
      const confirmRequests: { token?: string }[] = []
      await page.route("**/*", async (route) => {
        const request = route.request()
        if (request.method() !== "POST" || !CONFIRM_PATH.test(new URL(request.url()).pathname)) {
          await route.fallback()
          return
        }
        confirmRequests.push(request.postDataJSON() as { token?: string })
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify(PROFILE),
        })
      })
      await page.goto("/settings/email-confirm#token=mailed-token-123", {
        waitUntil: "domcontentloaded",
      })
      await expect(page).toHaveURL(/\/login\?redirect=%2Fsettings%2Femail-confirm$/u)
      await page.waitForFunction(() => window.__APP_HYDRATED === true)

      await page.locator("#email").fill("student@example.com")
      await page.locator("#password").fill("Lantern-Orbit-Maple-42")
      await page.locator("#password").press("Enter")

      await expect(page.getByText(copy.successTitle)).toBeVisible()
      expect(confirmRequests).toEqual([{ token: "mailed-token-123" }])
      await expect(page).toHaveURL(/\/settings\/email-confirm$/u)
    })

    test(`reports a link without a token and sends nothing (${language})`, async ({ page }) => {
      await page.emulateMedia({ reducedMotion: "reduce" })
      await useMockApi(page, { authenticated: true, language })
      let confirmRequests = 0
      await page.route("**/*", async (route) => {
        const request = route.request()
        if (request.method() === "POST" && CONFIRM_PATH.test(new URL(request.url()).pathname)) {
          confirmRequests += 1
        }
        await route.fallback()
      })

      await page.goto("/settings/email-confirm", { waitUntil: "domcontentloaded" })
      await page.waitForFunction(() => window.__APP_HYDRATED === true)

      const alert = page.getByRole("alert").filter({ hasText: copy.rejectedTitle })
      await expect(alert).toBeVisible()
      await expect(alert).toContainText(copy.missing)
      expect(confirmRequests).toBe(0)
    })
  })
}
