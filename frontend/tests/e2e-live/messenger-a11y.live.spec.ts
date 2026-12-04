import { expect, loginAs, test } from "./fixtures"

test.use({ trace: "off", screenshot: "off" })

test("Messenger dialog supports keyboard access, restores scroll, and meets hit-target sizes", async ({
  page,
}, testInfo) => {
  const mobile = testInfo.project.name === "mobile"
  await page.setViewportSize(mobile ? { width: 360, height: 800 } : { width: 1440, height: 900 })
  await page.emulateMedia({ reducedMotion: "reduce" })
  await loginAs(page, "student")
  await page.goto("/messenger")

  const newChatTrigger = page.getByRole("button", { name: "Новый чат", exact: true })
  await expect(newChatTrigger).toBeVisible()
  const overflowBeforeDialog = await page
    .locator("body")
    .evaluate((body) => (body as HTMLElement).style.overflow)

  await newChatTrigger.click()
  const dialog = page.getByRole("dialog")
  const close = dialog.getByRole("button", { name: "Закрыть", exact: true })
  let search = dialog.getByRole("textbox", { name: "Поиск пользователей", exact: true })
  await expect(dialog).toBeVisible()
  await expect(dialog).toHaveAttribute("aria-modal", "true")
  await expect(search).toBeFocused()
  await expect
    .poll(() => page.locator("body").evaluate((body) => (body as HTMLElement).style.overflow))
    .toBe("hidden")

  await page.keyboard.press("Tab")
  await expect(close).toBeFocused()
  await page.keyboard.press("Shift+Tab")
  await expect(search).toBeFocused()
  await page.keyboard.press("Escape")
  await expect(dialog).toHaveCount(0)
  await expect(newChatTrigger).toBeFocused()
  await expect
    .poll(() => page.locator("body").evaluate((body) => (body as HTMLElement).style.overflow))
    .toBe(overflowBeforeDialog)

  await newChatTrigger.click()
  await expect(dialog).toBeVisible()
  search = dialog.getByRole("textbox", { name: "Поиск пользователей", exact: true })
  const userOptions = dialog
    .getByRole("listbox", { name: "Поиск пользователей" })
    .getByRole("option")
  await search.fill("Synthetic Demo")
  const firstOption = userOptions.first()
  await expect(firstOption).toBeVisible()
  await page.keyboard.press("ArrowDown")
  await expect(firstOption).toBeFocused()
  await expect(firstOption).toHaveAttribute("aria-selected", "false")
  await page.keyboard.press("ArrowUp")
  await expect(search).toBeFocused()
  await expect(page).toHaveURL(/\/messenger$/u)

  await page.keyboard.press("Escape")
  await expect(dialog).toHaveCount(0)
  await newChatTrigger.click()
  await expect(dialog).toBeVisible()

  const groupTab = dialog.getByRole("tab", { name: "Группа", exact: true })
  await groupTab.click()
  await expect(groupTab).toHaveAttribute("aria-selected", "true")
  await expect(dialog.getByRole("textbox", { name: "Название группы", exact: true })).toBeVisible()
  search = dialog.getByRole("textbox", { name: "Поиск пользователей", exact: true })
  await search.fill("Иван Соколов")
  const member = dialog.getByRole("option").filter({ hasText: "Иван Соколов" })
  await expect(member).toHaveCount(1)
  await member.click()
  await expect(
    dialog.getByRole("button", { name: "Удалить Иван Соколов", exact: true })
  ).toBeVisible()

  // Selecting a member only changes modal state. Keep the create action disabled
  // so this audit does not write a group or modify seeded data.
  const groupCreate = dialog.getByRole("button", { name: "Создать группу", exact: true })
  await expect(groupCreate).toBeDisabled()

  const targetSizes = await dialog
    .locator(
      'button, input, textarea, select, a[href], [role="button"], [role="link"], [role="tab"], [role="option"]'
    )
    .evaluateAll((elements) =>
      elements.flatMap((element) => {
        const style = window.getComputedStyle(element)
        if (
          style.display === "none" ||
          style.visibility === "hidden" ||
          element.getClientRects().length === 0
        ) {
          return []
        }

        const rect = element.getBoundingClientRect()
        return [
          {
            kind: element.matches('a[href], [role="link"]') ? "link" : "control",
            width: rect.width,
            height: rect.height,
          },
        ]
      })
    )

  expect(targetSizes.length).toBeGreaterThan(0)
  const undersizedTargets = targetSizes.filter(({ kind, width, height }) =>
    kind === "link" ? height < 24 : width < 44 || height < 44
  )
  expect(
    undersizedTargets,
    "visible controls must be at least 44x44px and text links at least 24px high"
  ).toEqual([])

  if (!mobile) {
    // A 720x450 CSS viewport is the desktop 200%-equivalent reflow case.
    // Keep this inside the existing desktop case so the live inventory is unchanged.
    await page.setViewportSize({ width: 720, height: 450 })
    const viewport = await page.evaluate(() => ({
      width: window.innerWidth,
      height: window.innerHeight,
      scrollWidth: Math.max(document.documentElement.scrollWidth, document.body.scrollWidth),
    }))
    expect(viewport.width).toBe(720)
    expect(viewport.height).toBe(450)
    expect(viewport.scrollWidth).toBeLessThanOrEqual(viewport.width + 1)
    const bounds = await dialog.boundingBox()
    expect(bounds).not.toBeNull()
    if (!bounds) throw new Error("Expected visible new-chat dialog bounds")
    expect(bounds.x).toBeGreaterThanOrEqual(0)
    expect(bounds.y).toBeGreaterThanOrEqual(0)
    expect(bounds.x + bounds.width).toBeLessThanOrEqual(720)
    expect(bounds.y + bounds.height).toBeLessThanOrEqual(450)

    const content = dialog
      .locator(".overflow-y-auto")
      .filter({ has: page.getByRole("button", { name: "Создать группу", exact: true }) })
    await expect(content).toHaveCount(1)
    const dimensions = await content.evaluate((element) => ({
      client: element.clientHeight,
      scroll: element.scrollHeight,
    }))
    expect(dimensions.scroll).toBeGreaterThan(dimensions.client)
    await groupCreate.scrollIntoViewIfNeeded()
    await expect(groupCreate).toBeInViewport({ ratio: 1 })
    await expect.poll(() => content.evaluate((element) => element.scrollTop)).toBeGreaterThan(0)
    await member.focus()
    await expect(member).toBeFocused()
    await expect(member).toBeInViewport({ ratio: 1 })
    await expect(close).toBeInViewport({ ratio: 1 })
  }

  await close.click()
  await expect(dialog).toBeHidden()
  await expect
    .poll(() => page.locator("body").evaluate((body) => (body as HTMLElement).style.overflow))
    .toBe(overflowBeforeDialog)
})

// R62 (§12 / §2 «200% zoom»). The traceability gap asks to "execute the current-source
// Messenger group-dialog check, add EN" at 720x450 in RU and EN, light: the
// 200%-equivalent CSS viewport of a 1440x900 desktop, run by both projects here.
const GROUP_DIALOG_REFLOW_LABELS = {
  ru: {
    newChat: "Новый чат",
    close: "Закрыть",
    search: "Поиск пользователей",
    groupTab: "Группа",
    groupName: "Название группы",
    removeMember: "Удалить Иван Соколов",
    createGroup: "Создать группу",
  },
  en: {
    newChat: "New chat",
    close: "Close",
    search: "Search users",
    groupTab: "Group",
    groupName: "Group name",
    removeMember: "Remove Иван Соколов",
    createGroup: "Create group",
  },
} as const

test("Messenger group dialog reflows at 720x450 in RU and EN", async ({ page }) => {
  await page.setViewportSize({ width: 720, height: 450 })
  await page.emulateMedia({ colorScheme: "light", reducedMotion: "reduce" })
  await loginAs(page, "student")
  const liveBaseUrl = process.env.LIVE_BASE_URL
  if (!liveBaseUrl) throw new Error("LIVE_BASE_URL must be set by the live acceptance runner")

  for (const language of ["ru", "en"] as const) {
    const labels = GROUP_DIALOG_REFLOW_LABELS[language]
    await page.context().addCookies([
      { name: "ue:language", value: language, url: liveBaseUrl },
      { name: "ue-mode", value: "light", url: liveBaseUrl },
    ])
    await page.evaluate((selectedLanguage) => {
      localStorage.setItem("ue:language", selectedLanguage)
      localStorage.setItem("ue-mode", "light")
    }, language)
    await page.goto("/messenger")
    await expect(page.locator("html")).toHaveAttribute("lang", language)
    await expect(page.locator("html")).toHaveAttribute("data-color-scheme", "light")

    const newChatTrigger = page.getByRole("button", { name: labels.newChat, exact: true })
    await expect(newChatTrigger).toBeVisible()
    await newChatTrigger.click()
    const dialog = page.getByRole("dialog")
    await expect(dialog).toBeVisible()
    const groupTab = dialog.getByRole("tab", { name: labels.groupTab, exact: true })
    await groupTab.click()
    await expect(groupTab).toHaveAttribute("aria-selected", "true")
    await expect(dialog.getByRole("textbox", { name: labels.groupName, exact: true })).toBeVisible()
    await dialog.getByRole("textbox", { name: labels.search, exact: true }).fill("Иван Соколов")
    const member = dialog.getByRole("option").filter({ hasText: "Иван Соколов" })
    await expect(member).toHaveCount(1)
    await member.click()
    await expect(
      dialog.getByRole("button", { name: labels.removeMember, exact: true })
    ).toBeVisible()
    // One selected member keeps the create action disabled, so no group is written.
    const groupCreate = dialog.getByRole("button", { name: labels.createGroup, exact: true })
    await expect(groupCreate).toBeDisabled()

    const viewport = await page.evaluate(() => ({
      width: window.innerWidth,
      height: window.innerHeight,
      scrollWidth: Math.max(document.documentElement.scrollWidth, document.body.scrollWidth),
    }))
    expect(viewport.width).toBe(720)
    expect(viewport.height).toBe(450)
    expect(viewport.scrollWidth, `${language} page overflow`).toBeLessThanOrEqual(
      viewport.width + 1
    )
    const bounds = await dialog.boundingBox()
    if (!bounds) throw new Error(`Expected visible ${language} group dialog bounds`)
    expect(bounds.x).toBeGreaterThanOrEqual(0)
    expect(bounds.y).toBeGreaterThanOrEqual(0)
    expect(bounds.x + bounds.width, `${language} dialog right edge`).toBeLessThanOrEqual(720)
    expect(bounds.y + bounds.height, `${language} dialog bottom edge`).toBeLessThanOrEqual(450)

    // A `has` locator is resolved inside each candidate, so it must not start from the
    // dialog again: `groupCreate` would look for a dialog inside the scroll body.
    const content = dialog.locator(".overflow-y-auto").filter({
      has: page.getByRole("button", { name: labels.createGroup, exact: true }),
    })
    await expect(content).toHaveCount(1)
    const dimensions = await content.evaluate((element) => ({
      client: element.clientHeight,
      scroll: element.scrollHeight,
    }))
    expect(dimensions.scroll, `${language} dialog body scrolls`).toBeGreaterThan(dimensions.client)
    await groupCreate.scrollIntoViewIfNeeded()
    await expect(groupCreate).toBeInViewport({ ratio: 1 })
    await member.focus()
    await expect(member).toBeFocused()
    await expect(member).toBeInViewport({ ratio: 1 })
    const close = dialog.getByRole("button", { name: labels.close, exact: true })
    await expect(close).toBeInViewport({ ratio: 1 })

    const undersizedTargets = await dialog
      .locator('button, input, [role="tab"], [role="option"]')
      .evaluateAll((elements) =>
        elements.flatMap((element) => {
          const style = window.getComputedStyle(element)
          if (style.display === "none" || style.visibility === "hidden") return []
          if (element.getClientRects().length === 0) return []
          const rect = element.getBoundingClientRect()
          return rect.width < 44 || rect.height < 44
            ? [{ width: rect.width, height: rect.height }]
            : []
        })
      )
    expect(undersizedTargets, `${language} dialog controls stay at least 44x44 px`).toEqual([])

    await close.click()
    await expect(dialog).toBeHidden()
  }
})
