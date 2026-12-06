import { expect, type Locator, type Page } from "@playwright/test"
import { sampleEventsGeometry } from "./events-geometry"
import { expectCategorySwitchPreservesScroll } from "./category-scroll"
import { isStaggerRowSettled } from "../e2e/utils/eventsPosition"
import { liveDeadlineBoundedTimeoutMs, liveTestSlotDeadlineAtMs, loginAs, test } from "./fixtures"

const LANGUAGE_KEY = "ue:language"
const EVENT_LOCALES = [
  {
    code: "ru",
    languageOption: /Русский|Russian/u,
    listHeading: "Мероприятия",
    archiveTab: /Прошедшие|Past events/u,
    categoryOption: /^Лекция$/u,
    allCategories: /^Все$/u,
    eventTitle: /^Архив: Открытая лекция: «Будущее ИИ в образовании»$/u,
  },
  {
    code: "en",
    languageOption: /Английский|English/u,
    listHeading: "Events",
    archiveTab: /Прошедшие|Past events/u,
    categoryOption: /^Lecture$/u,
    allCategories: /^All$/u,
    eventTitle: /^Archive: Open lecture: The future of AI in education$/u,
  },
] as const

type EventLocale = (typeof EVENT_LOCALES)[number]

async function reportEventsGeometry(
  eventLink: Locator,
  language: EventLocale["code"],
  phase: "before" | "back" | "back-forward"
): Promise<void> {
  try {
    const info = test.info()
    const project = info.project.name
    const attempt = info.retry
    if ((project !== "desktop" && project !== "mobile") || (attempt !== 0 && attempt !== 1)) return
    const deadlineAtMs = liveTestSlotDeadlineAtMs(info)
    const budgetMs = deadlineAtMs === null ? null : liveDeadlineBoundedTimeoutMs(deadlineAtMs, 500)
    if (budgetMs === null) return
    const geometry = await sampleEventsGeometry(eventLink, budgetMs)
    if (!geometry) return
    const values = [
      geometry.viewportWidth,
      geometry.viewportHeight,
      geometry.documentHeight,
      geometry.scrollY,
      geometry.gridTop,
      geometry.linkTop,
      geometry.linkHeight,
      ...geometry.heights,
    ]
    if (
      values.some((value) => !Number.isSafeInteger(value) || Math.abs(value) > 999_999) ||
      geometry.viewportWidth <= 0 ||
      geometry.viewportHeight <= 0 ||
      geometry.documentHeight < 0 ||
      geometry.scrollY < 0 ||
      geometry.linkHeight < 0 ||
      geometry.heights.some((height) => height < 0)
    )
      return
    process.stdout.write(
      `UE_LIVE_EVENTS_GEOMETRY_V1 project=${project} language=${language} attempt=${attempt} ` +
        `phase=${phase} viewportWidth=${geometry.viewportWidth} viewportHeight=${geometry.viewportHeight} ` +
        `documentHeight=${geometry.documentHeight} scrollY=${geometry.scrollY} ` +
        `gridTop=${geometry.gridTop} linkTop=${geometry.linkTop} linkHeight=${geometry.linkHeight} ` +
        `selectedIndex=${geometry.selectedIndex} cardCount=${geometry.cardCount} ` +
        `heights=${geometry.heights.join(",")}\n`
    )
  } catch {
    // Diagnostics cannot replace or delay the acceptance assertions.
  }
}

async function openLanguageOptions(page: Page) {
  const accordion = page
    .locator("button:has(h3)")
    .filter({ hasText: /Язык интерфейса|Interface language/u })
    .first()
  await expect(accordion).toBeVisible()
  if ((await accordion.getAttribute("aria-expanded")) !== "true") {
    await accordion.click()
  }
  await expect(accordion).toHaveAttribute("aria-expanded", "true")
}

async function chooseLanguage(page: Page, languageOption: RegExp) {
  const option = page.getByRole("radio", { name: languageOption })
  await expect(option).toBeVisible()
  // The native radio is visually hidden; use the actual Settings label just
  // as a user would. Storage and cookie values below are observations only.
  await option.locator("xpath=ancestor::label").click()
  await expect(option).toBeChecked()
}

async function selectLanguageThroughSettings(page: Page, locale: EventLocale) {
  await page.goto("/settings?tab=general")
  await expect(page.getByRole("heading", { name: /Settings|Настройки/u })).toBeVisible()
  await openLanguageOptions(page)

  // Ensure both locale cases exercise a real preference change through the UI,
  // even when the fresh browser context starts in Russian.
  const otherLanguageOption = locale.code === "en" ? /Русский|Russian/u : /Английский|English/u
  await chooseLanguage(page, otherLanguageOption)
  await expect(page.locator("html")).toHaveAttribute("lang", locale.code === "en" ? "ru" : "en")
  await chooseLanguage(page, locale.languageOption)
  await expect(page.locator("html")).toHaveAttribute("lang", locale.code)
  await expect
    .poll(() => page.evaluate((key) => localStorage.getItem(key), LANGUAGE_KEY))
    .toBe(locale.code)
  await expect
    .poll(() => page.evaluate(() => document.cookie))
    .toContain(`ue:language=${locale.code}`)
}

async function verifyLanguagePersistsAfterReload(page: Page, locale: EventLocale) {
  await page.reload()
  await expect(page.locator("html")).toHaveAttribute("lang", locale.code)
  await expect(page.getByRole("heading", { name: /Settings|Настройки/u })).toBeVisible()
  await expect
    .poll(() => page.evaluate((key) => localStorage.getItem(key), LANGUAGE_KEY))
    .toBe(locale.code)
  await expect
    .poll(() => page.evaluate(() => document.cookie))
    .toContain(`ue:language=${locale.code}`)

  await openLanguageOptions(page)
  await expect(page.getByRole("radio", { name: locale.languageOption })).toBeChecked()
}

async function verifyEventsHistoryForLanguage(page: Page, locale: EventLocale) {
  // Confirm the selected Settings control and its persisted server-visible
  // cookie before navigating into the acceptance flow.
  await expect(page.getByRole("radio", { name: locale.languageOption })).toBeChecked()
  await expect
    .poll(() => page.evaluate((key) => localStorage.getItem(key), LANGUAGE_KEY))
    .toBe(locale.code)
  await expect
    .poll(() => page.evaluate(() => document.cookie))
    .toContain(`ue:language=${locale.code}`)

  await page.goto("/events")
  await expect.poll(() => new URL(page.url()).pathname).toBe("/events")
  await expect(page.locator("html")).toHaveAttribute("lang", locale.code)
  await expect(page.getByRole("heading", { name: locale.listHeading })).toBeVisible()

  const archiveTab = page.getByRole("tab", { name: locale.archiveTab })
  await expect(archiveTab).toBeVisible()
  await archiveTab.click()
  await expect(page).toHaveURL(/\/events\?tab=archive$/u)
  const archiveUrl = page.url()

  const categories = page.locator(".events-sticky-categories")
  const lecture = categories.getByRole("button", { name: locale.categoryOption })
  const allCategories = categories.getByRole("button", { name: locale.allCategories })
  await expectCategorySwitchPreservesScroll(page, {
    all: allCategories,
    category: lecture,
    categoryKey: "lecture",
    filteredItem: page.getByRole("link", { name: locale.eventTitle }),
    language: locale.code,
  })
  // Restore the archive for the original history scenario.
  await allCategories.click()
  await expect(page).toHaveURL(archiveUrl)
  await expect(allCategories).toHaveAttribute("aria-current", "page")

  // The archive grid is newest-first, so the oldest seeded row is the last card.
  // Its position below the 1440x900 fold makes the scroll restoration observable.
  // The test reads its details and history without changing or registering it.
  const selectedEvent = page.getByRole("link", { name: locale.eventTitle })
  await expect(selectedEvent).toBeVisible()
  await page.evaluate(() => document.fonts.ready.then(() => undefined))
  // The pointer still rests where the category pill was clicked; keep its hover
  // state out of the baseline exactly as it is kept out of the restored reading.
  await page.mouse.move(0, 0)
  await selectedEvent.scrollIntoViewIfNeeded()
  await expect.poll(() => selectedEvent.evaluate(isStaggerRowSettled)).toBe(true)
  const selectedHref = await selectedEvent.getAttribute("href")
  expect(selectedHref).toMatch(/^\/events\/[0-9a-f-]+$/u)
  const selectedUrl = new URL(selectedHref ?? "", page.url())
  const originalPosition = await selectedEvent.evaluate((link) => ({
    scrollY: Math.round(window.scrollY),
    top: Math.round(link.getBoundingClientRect().top),
  }))
  await reportEventsGeometry(selectedEvent, locale.code, "before")
  expect(
    originalPosition.scrollY,
    `${locale.code} seeded Events archive item must be below the initial viewport`
  ).toBeGreaterThan(0)

  await selectedEvent.click()
  await expect(page).toHaveURL(selectedUrl.href)
  const detailHeading = page.getByRole("heading", { name: locale.eventTitle, exact: true })
  await expect(detailHeading).toBeVisible()
  const originalDetailPosition = await detailHeading.evaluate((heading) => ({
    scrollY: Math.round(window.scrollY),
    top: Math.round(heading.getBoundingClientRect().top),
  }))

  // The pointer still sits where the card was clicked. Once Back restores the card
  // under it, the CSS hover lift (hover:-translate-y-0.5) shifts the link by 2px and
  // opens the hover preview, which is hover drift rather than scroll drift. Move the
  // pointer off the content so the restored position is measured without hover.
  await page.mouse.move(0, 0)
  await page.goBack()
  await expect(page).toHaveURL(archiveUrl)
  await expect(archiveTab).toHaveAttribute("aria-selected", "true")
  const restoredEvent = page.getByRole("link", { name: locale.eventTitle })
  await expect(restoredEvent).toHaveAttribute("href", selectedHref ?? "")
  try {
    await expect
      .poll(() => page.evaluate(() => Math.round(window.scrollY)), {
        message: `${locale.code} Back should restore the Events archive scroll position`,
      })
      .toBe(originalPosition.scrollY)
    await expect
      .poll(() => restoredEvent.evaluate((link) => Math.round(link.getBoundingClientRect().top)))
      .toBe(originalPosition.top)
  } finally {
    await reportEventsGeometry(restoredEvent, locale.code, "back")
  }

  await page.goForward()
  await expect(page).toHaveURL(selectedUrl.href)
  const restoredDetailHeading = page.getByRole("heading", {
    name: locale.eventTitle,
    exact: true,
  })
  await expect(restoredDetailHeading).toBeVisible()
  await expect
    .poll(() => restoredDetailHeading.evaluate(() => Math.round(window.scrollY)), {
      message: `${locale.code} Forward should restore the event detail scroll position`,
    })
    .toBe(originalDetailPosition.scrollY)
  await expect
    .poll(() =>
      restoredDetailHeading.evaluate((heading) => Math.round(heading.getBoundingClientRect().top))
    )
    .toBe(originalDetailPosition.top)

  await page.goBack()
  await expect(page).toHaveURL(archiveUrl)
  await expect(archiveTab).toHaveAttribute("aria-selected", "true")
  const restoredEventAfterForward = page.getByRole("link", { name: locale.eventTitle })
  try {
    await expect
      .poll(() => page.evaluate(() => Math.round(window.scrollY)), {
        message: `${locale.code} Back after Forward should restore the Events archive position`,
      })
      .toBe(originalPosition.scrollY)
    await expect(restoredEventAfterForward).toBeVisible()
    await expect(restoredEventAfterForward).toHaveAttribute("href", selectedHref ?? "")
    await expect
      .poll(() =>
        restoredEventAfterForward.evaluate((link) => Math.round(link.getBoundingClientRect().top))
      )
      .toBe(originalPosition.top)
  } finally {
    await reportEventsGeometry(restoredEventAfterForward, locale.code, "back-forward")
  }
  await expect(page).toHaveURL(archiveUrl)
}

for (const locale of EVENT_LOCALES) {
  test(`browser history restores the Events archive position in ${locale.code}`, async ({
    page,
  }) => {
    await page.emulateMedia({ colorScheme: "light", reducedMotion: "reduce" })
    await loginAs(page, "student")

    await selectLanguageThroughSettings(page, locale)
    await verifyLanguagePersistsAfterReload(page, locale)
    await verifyEventsHistoryForLanguage(page, locale)
  })
}
