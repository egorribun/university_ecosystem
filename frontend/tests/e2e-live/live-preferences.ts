import { expect, type Page } from "@playwright/test"

export type LiveLocale = "ru" | "en"
export type LiveColorScheme = "light" | "dark"
export type LiveReducedMotion = "reduce" | "no-preference"

/**
 * Pin the UI language and theme the way the desktop navbar spacing matrix does: the
 * `ue:language` and `ue-mode` cookies for the server-rendered shell, the same keys in
 * localStorage for the client, and the matching media emulation. Both preferences are
 * browser-local, so no account setting is written. Call it after login, while the page is
 * on the stand origin, then navigate to the route under test.
 */
export async function pinLivePreferences(
  page: Page,
  locale: LiveLocale,
  colorScheme: LiveColorScheme,
  reducedMotion: LiveReducedMotion = "no-preference"
): Promise<void> {
  const liveBaseUrl = process.env.LIVE_BASE_URL
  if (!liveBaseUrl) throw new Error("LIVE_BASE_URL must be set by the live acceptance runner")

  await page.context().addCookies([
    { name: "ue:language", value: locale, url: liveBaseUrl },
    { name: "ue-mode", value: colorScheme, url: liveBaseUrl },
  ])
  await page.emulateMedia({ colorScheme, reducedMotion })
  await page.evaluate(
    ({ selectedLocale, selectedColorScheme }) => {
      localStorage.setItem("ue:language", selectedLocale)
      localStorage.setItem("ue-mode", selectedColorScheme)
    },
    { selectedLocale: locale, selectedColorScheme: colorScheme }
  )
}

/** Wait until the navigated document is hydrated in the pinned language and theme. */
export async function expectLivePreferences(
  page: Page,
  locale: LiveLocale,
  colorScheme: LiveColorScheme
): Promise<void> {
  await page.waitForFunction(() => window.__APP_HYDRATED === true)
  await expect(page.locator("html"), locale + "/" + colorScheme + " locale").toHaveAttribute(
    "lang",
    locale
  )
  await expect(page.locator("html"), locale + "/" + colorScheme + " theme").toHaveAttribute(
    "data-color-scheme",
    colorScheme
  )
  await page.evaluate(() => document.fonts.ready)
}
