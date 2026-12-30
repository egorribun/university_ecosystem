import { readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import type { Locator } from "@playwright/test"
import { expect, test, type Page } from "./test"
import { useMockApi } from "./utils/mockApi"

/**
 * Browser-only regressions for the sign-in forms, Settings and the admin
 * pages: focus that a disabled control drops, layout that jsdom does not
 * compute, and axe rules that need real styles.
 */

const AXE_SOURCE = readFileSync(
  path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "../../node_modules/axe-core/axe.min.js"
  ),
  "utf-8"
)

type AxeResult = { violations: { id: string; nodes: { target: string[] }[] }[] }

/**
 * Runs the given axe rules on the page, or only inside `include`, once the
 * route and tab fade-ins have finished: mid-fade text is measured as faded.
 *
 * A route change's view transition is awaited through the document's own
 * transition, and the remaining animations are those of the root element and
 * of the head and body subtrees, which is every animation of the page's own
 * elements. `document.getAnimations()` also lists the root's view-transition
 * pseudo-element animations, and listing those crashes WebKit's web process.
 */
const axeViolations = (page: Page, rules: string[], include?: string) =>
  page.evaluate(
    async ({ rules, include }) => {
      const runner = window as unknown as {
        axe: { run: (context: unknown, options: object) => Promise<AxeResult> }
      }
      await document.activeViewTransition?.finished.catch((error: unknown) => {
        if (!(error instanceof DOMException && error.name === "AbortError")) throw error
      })
      await Promise.all(
        [
          ...document.documentElement.getAnimations(),
          ...document.head.getAnimations({ subtree: true }),
          ...document.body.getAnimations({ subtree: true }),
        ]
          .filter((animation) => animation.effect?.getTiming().iterations !== Infinity)
          .map((animation) =>
            animation.finished.catch((error: unknown) => {
              if (!(error instanceof DOMException && error.name === "AbortError")) throw error
            })
          )
      )
      const result = await runner.axe.run(include ? { include: [[include]] } : document, {
        runOnly: { type: "rule", values: rules },
      })
      return result.violations.map(
        (violation) =>
          `${violation.id}: ${violation.nodes.map((node) => node.target.join(" ")).join(", ")}`
      )
    },
    { rules, include }
  )

const box = async (locator: Locator) => {
  const rect = await locator.boundingBox()
  if (!rect) throw new Error("element has no box")
  return rect
}

/** Vertical centre of an element's box, for "on the same line" checks. */
const centreY = async (locator: Locator) => {
  const rect = await box(locator)
  return rect.y + rect.height / 2
}

const openAdminPage = async (page: Page, name: RegExp, url: RegExp) => {
  // The E2E SSR marker models a student, so admin routes are entered through
  // the hydrated router, as the admin notification journey does.
  await page
    .getByRole("button", {
      name: /Дополнительная навигация|Открыть меню|Additional navigation|Open menu/i,
    })
    .click()
  await page.getByRole("menuitem", { name }).or(page.getByRole("link", { name })).first().click()
  await page.waitForURL(url)
}

test.describe("sign-in forms keep keyboard focus", () => {
  test("a failed sign-in returns focus to the password", async ({ page }) => {
    await useMockApi(page, { authenticated: false, language: "ru" })
    await page.goto("/login")
    await page.waitForFunction(() => window.__APP_HYDRATED === true)

    await page.locator("#email").fill("wrong@example.com")
    await page.locator("#password").fill("Lantern-Orbit-Maple-42")
    await page.locator("#password").press("Enter")

    await expect(
      page.getByRole("alert").filter({ hasText: "Неверный email или пароль" })
    ).toBeVisible()
    await expect(page.locator("#password")).toBeFocused()
  })

  test("a rejected registration moves focus to the field the server named", async ({ page }) => {
    await useMockApi(page, { authenticated: false, language: "ru" })
    await page.route("**/auth/register", (route) =>
      route.fulfill({
        status: 400,
        contentType: "application/problem+json",
        body: JSON.stringify({
          detail: "Password rejected",
          code: "password_rejected",
          reason: "password_breached",
        }),
      })
    )
    await page.goto("/register")
    await page.waitForFunction(() => window.__APP_HYDRATED === true)
    const candidate = ["Lantern", "Orbit", "Maple", "42"].join("-")

    await page.locator("#full_name").fill("Иван Петров")
    await page.locator("#email").fill("new@example.com")
    await page.locator("#password").fill(candidate)
    await page.locator("#confirmPassword").fill(candidate)
    await page.locator("#register-submit").click()

    await expect(page.locator("#register-password-error")).toHaveAttribute("role", "alert")
    await expect(page.locator("#password")).toBeFocused()
  })

  test("a sent reset link moves focus to the screen title", async ({ page }) => {
    await useMockApi(page, { authenticated: false, language: "ru" })
    await page.route("**/password/forgot", (route) =>
      route.fulfill({ status: 200, contentType: "application/json", body: '{"ok":true}' })
    )
    await page.goto("/forgot-password")
    await page.waitForFunction(() => window.__APP_HYDRATED === true)

    await page.locator("#forgot-email-input").fill("student@example.com")
    await page.locator("#forgot-email-input").press("Enter")

    await expect(page.locator('[data-auth-view="success"]')).toBeVisible()
    await expect(page.getByRole("heading", { level: 1 })).toBeFocused()
  })
})

test.describe("new-password forms", () => {
  const candidate = ["Lantern", "Orbit", "Maple", "42"].join("-")

  /** The scored meter's level text and bar colour. */
  const scoredMeter = async (page: Page) => {
    const meter = page.locator("[data-password-strength]")
    await expect(meter).toBeVisible()
    await expect(meter).not.toHaveAttribute("data-password-strength", "pending")
    return meter.evaluate(async (element) => {
      // The bar eases to its width and colour; read it once it has settled.
      await Promise.all(
        element.getAnimations({ subtree: true }).map((run) =>
          run.finished.catch((error: unknown) => {
            if (!(error instanceof DOMException && error.name === "AbortError")) throw error
          })
        )
      )
      const bar = element.querySelector('[role="progressbar"] > div')!
      return {
        text: element.textContent,
        bar: getComputedStyle(bar).backgroundColor,
        width: (bar as HTMLElement).style.width,
        height: Math.round(element.getBoundingClientRect().height),
      }
    })
  }

  test("registration fits a 1440x900 screen in its tallest state", async ({ page }) => {
    await useMockApi(page, { authenticated: false, language: "ru" })
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.goto("/register")
    await page.waitForFunction(() => window.__APP_HYDRATED === true)

    // An invite code, a scored password and its whole checklist are shown.
    await page.locator("#register-role-trigger").click()
    await page.getByRole("option", { name: "Преподаватель" }).click()
    await expect(page.locator("#invite_code")).toBeVisible()
    await page.locator("#password").fill(candidate)
    await scoredMeter(page)

    const card = await box(page.locator("section[data-auth-screen='register']"))
    expect(card.y).toBeGreaterThanOrEqual(0)
    expect(card.y + card.height).toBeLessThanOrEqual(900)
    // Comfortably, not to the pixel: room is left above and below the card.
    expect(card.height).toBeLessThanOrEqual(800)
    expect(
      await page.evaluate(() => document.documentElement.scrollHeight - window.innerHeight)
    ).toBeLessThanOrEqual(0)
    // The password column sits beside the profile column, not under it.
    const name = await box(page.locator("#full_name"))
    const password = await box(page.locator("#password"))
    expect(password.x).toBeGreaterThan(name.x + name.width)
    expect(Math.abs(password.y - name.y)).toBeLessThanOrEqual(1)
    await expect(page.locator("#register-password-hint")).toBeInViewport({ ratio: 1 })
    await expect(page.locator("#register-submit")).toBeInViewport({ ratio: 1 })
  })

  test("registration and password reset show one strength meter", async ({ page }) => {
    await useMockApi(page, { authenticated: false, language: "ru" })
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.goto("/register")
    await page.waitForFunction(() => window.__APP_HYDRATED === true)
    await page.locator("#password").fill(candidate)
    const registration = await scoredMeter(page)
    expect(registration.text).toMatch(/^Надёжность пароля\S/u)

    await page.goto("/reset-password#token=reset-token")
    await page.waitForFunction(() => window.__APP_HYDRATED === true)
    await page.locator("#reset-password-input").fill(candidate)

    expect(await scoredMeter(page)).toEqual(registration)
  })
})

test.describe("Settings layout", () => {
  test("lists sessions at once, in Russian, without widening a phone screen", async ({ page }) => {
    await page.addInitScript({ content: AXE_SOURCE })
    const mock = await useMockApi(page, { language: "ru" })
    mock.state.sessions = [
      {
        id: "session-current",
        user_id: "uuid-1",
        jti: "j-current",
        created_at: "2026-06-27T08:00:00Z",
        expires_at: "2026-06-28T08:00:00Z",
        revoked_at: null,
        ip_address: "198.51.100.20",
        user_agent: `Mozilla/5.0 Chrome/131.0.0.0 ${"UnbrokenUserAgentToken".repeat(6)}`,
        last_seen_at: "2026-06-27T09:30:00Z",
        is_current: true,
      },
      {
        id: "session-revoked",
        user_id: "uuid-1",
        jti: "j-revoked",
        created_at: "2026-06-26T08:00:00Z",
        expires_at: "2026-06-27T08:00:00Z",
        revoked_at: "2026-06-26T09:00:00Z",
        ip_address: "198.51.100.21",
        user_agent: "Firefox/128.0",
        last_seen_at: "2026-06-26T08:30:00Z",
        is_current: false,
      },
    ]
    await mock.login(page)
    await page.setViewportSize({ width: 390, height: 780 })
    await page.goto("/settings?tab=sessions")

    const revoked = page.getByTestId("session-status-session-revoked")
    await expect(page.getByRole("heading", { level: 2, name: "Устройства и сессии" })).toBeVisible()
    await expect(revoked).toBeVisible()
    await expect(page.getByText(/Последняя активность .*июн\./u).first()).toBeVisible()
    await expect(page.getByText(/\bJun\b/u)).toHaveCount(0)
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390)
    expect(await axeViolations(page, ["heading-order"])).toEqual([])
    expect(
      await axeViolations(
        page,
        ["color-contrast"],
        '[data-testid="session-status-session-revoked"]'
      )
    ).toEqual([])
  })

  test("keeps the password in the account card and every tab at one width", async ({ page }) => {
    await page.addInitScript({ content: AXE_SOURCE })
    const mock = await useMockApi(page, { language: "ru" })
    await mock.login(page)
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.goto("/settings?tab=security")

    const accountCard = page
      .getByRole("tabpanel")
      .locator("section")
      .filter({ has: page.getByRole("heading", { level: 2, name: "Безопасность аккаунта" }) })
    const password = accountCard.getByRole("button", { name: "Пароль", exact: true })
    await expect(password).toBeVisible()
    // The heading holds its disclosure button, so the title is a real heading.
    await expect(page.getByRole("heading", { level: 3, name: "Пароль" })).toBeVisible()
    expect(
      await axeViolations(page, ["heading-order", "nested-interactive", "aria-allowed-role"])
    ).toEqual([])
    const securityWidth = (await box(accountCard)).width

    await page.getByRole("tab", { name: "Общее" }).click()
    const appearanceCard = page
      .getByRole("tabpanel")
      .locator("section")
      .filter({ has: page.getByRole("heading", { level: 2, name: "Внешний вид" }) })
    await expect(appearanceCard).toBeVisible()
    expect(Math.abs((await box(appearanceCard)).width - securityWidth)).toBeLessThanOrEqual(1)
  })

  test("names each disclosure by its visible text and titles sessions with headings", async ({
    page,
  }) => {
    await page.addInitScript({ content: AXE_SOURCE })
    const mock = await useMockApi(page, { language: "ru" })
    await mock.login(page)
    await page.setViewportSize({ width: 1440, height: 900 })

    for (const [tab, title, disclosures] of [
      ["security", "Безопасность аккаунта", 4],
      ["notifications", "Уведомления", 1],
      ["sessions", "Устройства и сессии", 0],
    ] as const) {
      await page.goto(`/settings?tab=${tab}`)
      const panel = page.getByRole("tabpanel")
      await expect(panel.getByRole("heading", { level: 2, name: title })).toBeVisible()
      // Every disclosure is a heading's button named by exactly its title.
      await expect(panel.locator("h3 > button[aria-expanded]")).toHaveCount(disclosures)
      expect(
        await axeViolations(page, ["label-content-name-mismatch", "p-as-heading"]),
        tab
      ).toEqual([])
    }
    // Each session is titled by its device below the card's heading.
    await expect(page.getByRole("tabpanel").getByRole("heading", { level: 3 })).toHaveCount(
      mock.state.sessions.length
    )
    expect(await axeViolations(page, ["heading-order"])).toEqual([])
  })
})

test.describe("admin pages", () => {
  test("the users table names its controls and keeps headers on one line", async ({ page }) => {
    await page.addInitScript({ content: AXE_SOURCE })
    const mock = await useMockApi(page, { language: "ru" })
    mock.state.profile.role = "admin"
    await page.route(
      (url) => url.pathname === "/api/v1/users",
      (route) =>
        route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify(
            ["student", "student", "teacher"].map((role, index) => ({
              id: `00000000-0000-4000-8000-00000000000${index}`,
              email: `user${index}@example.com`,
              full_name: `Пользователь ${index}`,
              role,
              group_id: index === 0 ? "uuid-1" : null,
              avatar_url: null,
              is_active: true,
            }))
          ),
        })
    )
    await mock.login(page)
    await page.setViewportSize({ width: 1440, height: 900 })
    await openAdminPage(page, /^(Пользователи|Users)$/i, /\/admin\/users$/)

    await expect(
      page.getByRole("combobox", { name: "Группа пользователя Пользователь 0" })
    ).toBeVisible()
    expect(await axeViolations(page, ["select-name", "label"])).toEqual([])

    // The name filter matches the select filters beside it.
    const nameFilter = await box(page.locator("#full-name-filter"))
    const groupFilter = await box(page.locator("#group-filter"))
    expect(Math.abs(nameFilter.height - groupFilter.height)).toBeLessThanOrEqual(1)
    expect(Math.abs(nameFilter.y - groupFilter.y)).toBeLessThanOrEqual(1)

    // The sort icon sits beside its column title, not under it.
    const sortButton = page.getByRole("button", { name: /^ФИО,/ })
    const title = sortButton.getByText("ФИО", { exact: true })
    const icon = sortButton.locator("svg")
    expect(Math.abs((await centreY(icon)) - (await centreY(title)))).toBeLessThanOrEqual(2)
    expect((await box(icon)).x).toBeGreaterThan((await box(title)).x)

    // "Страница 1 из 1" stays on one line.
    const pageLabel = page.getByText("Страница 1 из 1")
    expect((await box(pageLabel)).height).toBeLessThan(30)
  })

  test("the stories page is as wide as the other admin pages", async ({ page }) => {
    const mock = await useMockApi(page, { language: "ru" })
    mock.state.profile.role = "admin"
    await mock.login(page)
    await page.setViewportSize({ width: 1440, height: 900 })

    // The width-capped column that holds a page's title and content.
    const pageColumn = async () => {
      const title = page.getByRole("heading", { level: 1 })
      await expect(title).toBeVisible()
      return title.evaluate((element) => {
        let column = element.parentElement
        while (column && getComputedStyle(column).maxWidth === "none") {
          column = column.parentElement
        }
        if (!column) throw new Error("the page has no width-capped column")
        const rect = column.getBoundingClientRect()
        return { x: rect.x, width: rect.width, maxWidth: getComputedStyle(column).maxWidth }
      })
    }

    await openAdminPage(page, /^(Пользователи|Users)$/i, /\/admin\/users$/)
    const users = await pageColumn()
    await openAdminPage(page, /^(Сторис|Stories)$/i, /\/admin\/stories$/)
    await expect(page.getByRole("heading", { level: 1, name: "Управление сторис" })).toBeVisible()
    const stories = await pageColumn()

    expect(stories.maxWidth).toBe(users.maxWidth)
    expect(Math.abs(stories.width - users.width)).toBeLessThanOrEqual(1)
    expect(Math.abs(stories.x - users.x)).toBeLessThanOrEqual(1)
  })

  test("the notifications page fits release fields to the phone column", async ({ page }) => {
    const mock = await useMockApi(page, { language: "ru" })
    mock.state.profile.role = "admin"
    await mock.login(page)
    await page.setViewportSize({ width: 390, height: 780 })
    await openAdminPage(page, /^(Уведомления|Notifications)$/i, /\/admin\/notifications$/)

    // On a phone the version field fills its column like the notes below it.
    const version = await box(page.getByRole("textbox", { name: "Версия" }))
    const notes = await box(page.getByRole("textbox", { name: /Заметки о релизе \(русский/u }))
    expect(Math.abs(version.width - notes.width)).toBeLessThanOrEqual(1)
  })
})
