import { expect, loginAs, test } from "./fixtures"
import {
  expectEmptySearchResults,
  expectHighlightedSearchResults,
  expectRelevantSearchResults,
  installSearchReadinessProbe,
} from "../e2e/utils/searchFullText"

test("SearchDialog traps Tab and restores the original focus", async ({ page }) => {
  await page.addInitScript(() => {
    const state = window as Window & { __ueDeferredOverlaysReady?: boolean }
    state.__ueDeferredOverlaysReady = false
    window.addEventListener(
      "ue:deferred-global-overlays-ready",
      () => {
        state.__ueDeferredOverlaysReady = true
      },
      { once: true }
    )
  })
  await loginAs(page, "student")
  await page.goto("/dashboard")
  await page.evaluate(() => {
    for (const key of Object.keys(localStorage)) {
      if (key === "ue:recent-searches" || key.startsWith("ue:recent-searches:")) {
        localStorage.removeItem(key)
      }
    }
  })

  const originalFocus = page.locator("#navbar-logo-link")
  await expect(originalFocus).toBeVisible()
  await originalFocus.focus()
  await expect(originalFocus).toBeFocused()
  await page.waitForFunction(() => {
    const state = window as Window & { __ueDeferredOverlaysReady?: boolean }
    return state.__ueDeferredOverlaysReady === true
  })

  await page.keyboard.press("Control+k")
  const dialog = page.getByRole("dialog")
  const input = dialog.getByRole("textbox", { name: /Поиск по приложению|Search the application/u })
  await expect(dialog).toBeVisible()
  await expect(input).toBeFocused()
  await expect(dialog.getByRole("button")).toHaveCount(0)

  // One character reveals the clear button without enabling a search request.
  await page.keyboard.type("x")
  const clear = dialog.getByRole("button", { name: /Очистить поиск|Clear search/u })
  await expect(input).toBeFocused()
  await expect(clear).toBeVisible()
  await expect(dialog.getByRole("button")).toHaveCount(1)

  await page.keyboard.press("Tab")
  await expect(clear).toBeFocused()
  await page.keyboard.press("Tab")
  await expect(input).toBeFocused()
  await page.keyboard.press("Shift+Tab")
  await expect(clear).toBeFocused()
  await page.keyboard.press("Shift+Tab")
  await expect(input).toBeFocused()

  await page.keyboard.press("Escape")
  await expect(dialog).toHaveCount(0)
  await expect(originalFocus).toBeFocused()
})

test("compact navbar preserves native account menu keyboard access", async ({ page }) => {
  // Expanded NavbarPill is full-width, not capped by the compact pill max-width.
  // The account menu replaced the header name, the avatar link and the settings gear.
  await page.setViewportSize({ width: 1920, height: 900 })
  await loginAs(page, "student")
  // Match SSR and client preferences only in this test's fresh browser context.
  // Russian labels exercise the localized account menu below.
  await page
    .context()
    .addCookies([{ name: "ue:language", value: "ru", url: new URL(page.url()).origin }])
  await page.addInitScript(() => window.localStorage.setItem("ue:language", "ru"))
  await page.goto("/news")
  await page.waitForFunction(() => window.__APP_HYDRATED === true)
  await expect(page.locator("html")).toHaveAttribute("lang", "ru")
  await expect(page.getByRole("main")).toBeVisible()
  await page.evaluate(() => document.fonts.ready)

  const navbar = page.locator("nav.vt-navbar")
  const notifications = navbar.locator("#global-notifications-btn")
  const account = navbar.locator("#navbar-account-btn")
  const menu = page.locator("#navbar-account-menu")
  const accountItem = menu.getByRole("menuitem", { name: "Аккаунт", exact: true })
  const settingsItem = menu.getByRole("menuitem", { name: "Настройки", exact: true })
  const logoutItem = menu.getByRole("menuitem", { name: "Выйти", exact: true })
  const readLocation = () => page.url().slice(new URL(page.url()).origin.length)
  const readKeyboardState = () =>
    navbar.evaluate((element) => {
      const trigger = element.querySelector<HTMLButtonElement>("#navbar-account-btn")
      const active = document.activeElement

      return {
        scrollY: window.scrollY,
        disabled: trigger?.disabled === true,
        expanded: trigger?.getAttribute("aria-expanded") === "true",
        focus:
          active === trigger
            ? "account"
            : active?.getAttribute("role") === "menuitem"
              ? "menuitem"
              : active === document.body
                ? "body"
                : "other",
      }
    })
  await expect(navbar).toBeVisible()
  await expect(account).toHaveCount(1)
  await expect(notifications).toHaveCount(1)
  // The header carries no name button, profile link or settings gear any more.
  await expect(navbar.locator(".navbar-user-name")).toHaveCount(0)
  await expect(navbar.locator("#navbar-settings-btn")).toHaveCount(0)
  await expect(account).toHaveAccessibleName("Меню аккаунта")
  await expect(account).toHaveAttribute("aria-haspopup", "menu")
  await expect(account).toHaveAttribute("aria-expanded", "false")
  const scrollRange = await page.evaluate(
    () => document.documentElement.scrollHeight - window.innerHeight
  )
  expect(scrollRange).toBeGreaterThan(180)

  // Expanded navbar: Tab reaches the trigger, Enter opens, the arrows move inside.
  await page.evaluate(() => window.scrollTo(0, 0))
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(0)
  await notifications.focus()
  await page.keyboard.press("Tab")
  await expect(account).toBeFocused()
  await page.keyboard.press("Enter")
  await expect(menu).toBeVisible()
  await expect(account).toHaveAttribute("aria-expanded", "true")
  await expect(menu).toHaveAccessibleDescription(/Тест Студентов/u)
  await expect(menu.getByRole("menuitem")).toHaveCount(3)
  await page.keyboard.press("ArrowDown")
  await expect(accountItem).toBeFocused()
  await page.keyboard.press("End")
  await expect(logoutItem).toBeFocused()
  await page.keyboard.press("Home")
  await expect(accountItem).toBeFocused()
  await page.keyboard.press("ArrowUp")
  await expect(logoutItem).toBeFocused()
  await page.keyboard.press("Escape")
  await expect(menu).toHaveCount(0)
  await expect(account).toBeFocused()

  // Compact navbar: the trigger stays enabled and keyboard-operable after scroll.
  await page.evaluate(() => window.scrollTo(0, 180))
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(180)
  await expect(account).toBeEnabled()
  await expect(account).toHaveAttribute("aria-expanded", "false")

  await account.focus()
  const afterScroll = await readKeyboardState()
  expect.soft(afterScroll.scrollY).toBeGreaterThan(24)
  expect.soft(afterScroll.disabled).toBe(false)
  expect.soft(afterScroll.expanded).toBe(false)
  expect.soft(afterScroll.focus).toBe("account")

  await page.keyboard.press("ArrowUp")
  await expect(menu).toBeVisible()
  await expect(logoutItem).toBeFocused()
  // Native focus navigation may scroll the sticky navbar back into expanded mode.
  // Re-establish compact mode without changing the focused menu item.
  await page.evaluate(() => window.scrollTo(0, 180))
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(180)
  await expect(logoutItem).toBeFocused()
  await page.keyboard.press("ArrowUp")
  await expect(settingsItem).toBeFocused()
  const insideMenu = await readKeyboardState()
  expect.soft(insideMenu.expanded).toBe(true)
  expect.soft(insideMenu.focus).toBe("menuitem")

  await page.keyboard.press("Enter")
  await expect.poll(readLocation).toBe("/settings?tab=general")
  await page.waitForFunction(() => window.__APP_HYDRATED === true)
  await expect(page.locator("html")).toHaveAttribute("lang", "ru")
  await expect(page.getByRole("main")).toBeVisible()

  // Narrower desktop: same 44px trigger; Account opens Settings on its default tab.
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto("/news")
  await page.waitForFunction(() => window.__APP_HYDRATED === true)
  await expect(page.locator("html")).toHaveAttribute("lang", "ru")
  await expect(page.getByRole("main")).toBeVisible()
  await page.evaluate(() => document.fonts.ready)
  await page.evaluate(() => window.scrollTo(0, 0))
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(0)
  const target = await account.boundingBox()
  expect(target?.width ?? 0).toBeGreaterThanOrEqual(44)
  expect(target?.height ?? 0).toBeGreaterThanOrEqual(44)
  await expect(account).toBeVisible()
  await expect(account).toBeEnabled()
  await expect(account).toHaveAccessibleName("Меню аккаунта")
  await expect(navbar.locator(".navbar-user-name")).toHaveCount(0)
  await account.focus()
  await page.keyboard.press("ArrowDown")
  await expect(menu).toBeVisible()
  await expect(menu).toHaveAccessibleDescription(/Тест Студентов/u)
  await expect(accountItem).toBeFocused()
  await page.keyboard.press("ArrowDown")
  await expect(settingsItem).toBeFocused()
  await page.keyboard.press("ArrowUp")
  await expect(accountItem).toBeFocused()
  await page.keyboard.press("Enter")
  await expect(menu).toHaveCount(0)
  await expect.poll(readLocation).toBe("/settings")
  await page.waitForFunction(() => window.__APP_HYDRATED === true)
  await expect(page.locator("html")).toHaveAttribute("lang", "ru")
  await expect(page.getByRole("main")).toBeVisible()
})

test.describe("controlled full-text search", () => {
  test.use({ serviceWorkers: "block" })

  test("full-text search requires the controlled relevant results", async ({ page }) => {
    await installSearchReadinessProbe(page)
    await loginAs(page, "student")
    await page.goto("/dashboard")
    await expectRelevantSearchResults(page)
  })

  test("full-text search requires visible matched-term highlights", async ({ page }) => {
    await installSearchReadinessProbe(page)
    await loginAs(page, "student")
    await page.goto("/dashboard")
    await expectHighlightedSearchResults(page)
  })

  test("full-text search requires the controlled empty state", async ({ page }) => {
    await installSearchReadinessProbe(page)
    await loginAs(page, "student")
    await page.goto("/dashboard")
    await expectEmptySearchResults(page)
  })
})
