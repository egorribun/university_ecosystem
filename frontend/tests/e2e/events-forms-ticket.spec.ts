import type { Locator } from "@playwright/test"

import { expect, test, type Page, type Route } from "./test"
import { useMockApi } from "./utils/mockApi"

/**
 * Events page UX contracts.
 *
 *   1. The header count is the server's total for the active filters; while
 *      the feed has loaded fewer cards it reads "N of M".
 *   2. The create and edit dialogs share one layout: the same sections, field
 *      order, required marks, legend and footer.
 *   3. A registered attendee opens a ticket with a QR code and a short code
 *      for manual entry.
 *   4. A drag inside a text field selects text; a drag on the page itself opens
 *      the neighbouring event.
 */

const daysFromNow = (days: number, hours = 0) =>
  new Date(Date.now() + days * 86_400_000 + hours * 3_600_000).toISOString()

function makeEvent(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    title: `Лекция ${id}`,
    title_en: `Lecture ${id}`,
    description: "Короткое описание",
    description_en: "Short description",
    location: "ГУК, 101",
    location_en: "Main building, 101",
    event_type: "lecture",
    event_type_en: "lecture",
    starts_at: daysFromNow(3),
    ends_at: daysFromNow(3, 2),
    created_at: daysFromNow(-10),
    created_by: "uuid-1",
    is_active: true,
    about: null,
    about_en: null,
    files: [],
    participant_count: 12,
    is_registered: false,
    my_qr_token: null,
    ...overrides,
  }
}

const SERVER_TOTAL = 37
const EDITED = makeEvent("evt-1")
const FIRST_PAGE = [
  EDITED,
  ...Array.from({ length: 11 }, (_, index) => makeEvent(`evt-${index + 2}`)),
]
const REGISTERED = makeEvent("evt-ticket", { title: "Лекция с билетом", is_registered: true })
const TICKET = {
  event_id: REGISTERED.id,
  qr_token: "e2e-ticket-window",
  short_code: "7K3QP-M9XW2",
  refresh_at: daysFromNow(0, 1),
}

type TicketRequests = { headers: Record<string, string>[] }

/** The feed announces more pages than it serves; detail and ticket by id. */
async function routeEvents(page: Page): Promise<TicketRequests> {
  const ticketRequests: TicketRequests = { headers: [] }
  await page.route("**/api/v1/events**", async (route: Route) => {
    const path = new URL(route.request().url()).pathname
    if (/\/events\/?$/.test(path)) {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          items: FIRST_PAGE,
          total: SERVER_TOTAL,
          limit: 12,
          cursor: null,
          next_cursor: "page-2",
          has_more: true,
        }),
      })
      return
    }
    if (path.endsWith(`/events/${REGISTERED.id}/ticket`)) {
      ticketRequests.headers.push(route.request().headers())
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        headers: { "Cache-Control": "private, no-store" },
        body: JSON.stringify(TICKET),
      })
      return
    }
    const detail = [REGISTERED, ...FIRST_PAGE].find((event) => path.endsWith(`/events/${event.id}`))
    if (detail) {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(detail),
      })
      return
    }
    await route.fallback()
  })
  return ticketRequests
}

type FormOutline = { section: string; fields: { label: string; required: boolean }[] }[]

/** Section legends and field labels in document order. */
async function formOutline(dialog: Locator): Promise<FormOutline> {
  return dialog.evaluate((root: Element) =>
    Array.from(root.querySelectorAll<HTMLFieldSetElement>("fieldset"), (fieldset) => ({
      section: fieldset.querySelector("legend")?.textContent?.trim() ?? "",
      fields: Array.from(fieldset.querySelectorAll<HTMLLabelElement>("label"), (label) => {
        const control = label.htmlFor ? root.querySelector(`[id="${label.htmlFor}"]`) : null
        return {
          label: label.textContent?.trim() ?? "",
          required: control?.getAttribute("aria-required") === "true",
        }
      }),
    }))
  )
}

const EXPECTED_OUTLINE = [
  {
    section: "Основное",
    fields: [
      { label: "Название", required: true },
      { label: "Тип", required: false },
      { label: "Описание", required: false },
    ],
  },
  {
    section: "Время и место",
    fields: [
      { label: "Начало", required: true },
      { label: "Окончание", required: true },
      { label: "Место", required: true },
    ],
  },
  {
    section: "Дополнительно",
    fields: [{ label: "Спикер", required: false }],
  },
]

const FOOTER_BUTTONS = /^(Отмена|Создать|Сохранить)$/

test("the header count shows the loaded cards out of the server total", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 })
  await useMockApi(page)
  await routeEvents(page)
  await page.goto("/events")

  await expect(page.getByTestId("event-card")).toHaveCount(FIRST_PAGE.length)
  const loaded = FIRST_PAGE.length
  await expect(
    page.getByRole("status", {
      name: `Мероприятия: ${loaded} из ${SERVER_TOTAL}`,
    })
  ).toHaveText(`${loaded} из ${SERVER_TOTAL}`)
})

test("create and edit dialogs share one layout with marked required fields", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 })
  const api = await useMockApi(page)
  api.state.profile.role = "admin"
  await routeEvents(page)
  await page.goto("/events")

  await page.getByRole("button", { name: "Добавить мероприятие" }).first().click()
  const create = page.getByRole("dialog", { name: "Создать мероприятие" })
  await expect(create).toBeVisible()
  await expect(create.getByText("* — обязательные поля")).toBeVisible()
  expect(await formOutline(create)).toEqual(EXPECTED_OUTLINE)
  // Same footer in both dialogs: Cancel first, then the primary action.
  await expect(create.getByRole("button", { name: FOOTER_BUTTONS })).toHaveText([
    "Отмена",
    "Создать",
  ])
  await expect(create.getByRole("button", { name: "Создать" })).toBeDisabled()

  // A required error waits for the field to be left, then names the field.
  const title = create.getByLabel("Название", { exact: true })
  await expect(title).toHaveAttribute("required", "")
  await title.focus()
  await expect(create.getByText("Укажите название")).toHaveCount(0)
  await title.blur()
  await expect(create.getByText("Укажите название")).toBeVisible()
  await expect(title).toHaveAttribute("aria-invalid", "true")

  await create.getByRole("button", { name: "Отмена" }).click()
  await expect(create).toBeHidden()

  await page.goto(`/events/${EDITED.id}`)
  await page.getByRole("button", { name: "Редактировать", exact: true }).click()
  const edit = page.getByRole("dialog", { name: "Редактировать мероприятие" })
  await expect(edit).toBeVisible()
  await expect(edit.getByText("* — обязательные поля")).toBeVisible()
  expect(await formOutline(edit)).toEqual(EXPECTED_OUTLINE)
  await expect(edit.getByLabel("Название", { exact: true })).toHaveValue(EDITED.title)
  await expect(edit.getByRole("button", { name: "Сохранить" })).toBeEnabled()

  await expect(edit.getByRole("button", { name: FOOTER_BUTTONS })).toHaveText([
    "Отмена",
    "Сохранить",
  ])

  // Date errors show at once, under the field they belong to.
  const end = edit.getByLabel("Окончание", { exact: true })
  await end.fill("2020-01-01T10:00")
  await expect(edit.getByText("Время окончания должно быть позже начала")).toBeVisible()
  await expect(end).toHaveAttribute("aria-invalid", "true")
  await expect(edit.getByRole("button", { name: "Сохранить" })).toBeDisabled()
})

test("selecting text in the description editor keeps the draft on screen", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 })
  const api = await useMockApi(page)
  api.state.profile.role = "admin"
  await routeEvents(page)
  // The neighbours of an event come from the loaded list.
  await page.goto("/events")
  await page.getByRole("heading", { name: FIRST_PAGE[1]!.title }).click()
  await expect(page).toHaveURL(/\/events\/evt-2$/)

  const dragAcross = async (target: Locator, from: number, to: number) => {
    await target.scrollIntoViewIfNeeded()
    const box = (await target.boundingBox())!
    await page.mouse.move(box.x + from, box.y + 12)
    await page.mouse.down()
    await page.mouse.move(box.x + to, box.y + 12, { steps: 4 })
    await page.mouse.up()
  }

  await page.getByRole("button", { name: "Редактировать описание" }).click()
  const field = page.getByRole("textbox", { name: "Описание мероприятия" })
  const draft = "Черновик описания, который ещё не сохранён"
  await field.fill(draft)
  await dragAcross(field, 20, 220)
  await field.click({ position: { x: 240, y: 40 } })
  await dragAcross(field, 220, 20)

  await expect(page).toHaveURL(/\/events\/evt-2$/)
  await expect(field).toHaveValue(draft)
  // Dragging across selectable heading text keeps the current event open.
  await dragAcross(page.getByRole("heading", { level: 1 }), 220, 20)
  expect(await page.evaluate(() => window.getSelection()?.toString() ?? "")).not.toBe("")
  await expect(page).toHaveURL(/\/events\/evt-2$/)

  // Swiping across empty surface outside the article moves to the next event.
  await page.evaluate(() => window.getSelection()?.removeAllRanges())
  const surface = page.locator(".events-theme")
  const box = (await surface.boundingBox())!
  const y = Math.max(box.y, 0) + 120
  await page.mouse.move(box.x + box.width - 40, y)
  await page.mouse.down()
  await page.mouse.move(box.x + box.width - 240, y, { steps: 4 })
  await page.mouse.up()
  expect(await page.evaluate(() => window.getSelection()?.toString() ?? "")).toBe("")
  await expect(page).toHaveURL(/\/events\/evt-3$/)
})

test("a registered attendee opens a ticket with a QR code and a manual code", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await useMockApi(page)
  const ticketRequests = await routeEvents(page)
  await page.goto(`/events/${REGISTERED.id}`)

  await expect(page.getByRole("heading", { level: 1, name: REGISTERED.title })).toBeVisible()
  expect(ticketRequests.headers).toHaveLength(0)

  await page.getByRole("button", { name: "Мой билет" }).click()
  const dialog = page.getByRole("dialog", { name: "Билет на мероприятие" })
  await expect(dialog).toBeVisible()
  const qr = dialog.getByRole("img", { name: "QR-код билета" })
  await expect(qr.locator("svg")).toBeVisible()
  await expect(dialog.getByText("Код для ручного ввода", { exact: true })).toBeVisible()
  await expect(dialog.getByText(TICKET.short_code, { exact: true })).toBeVisible()

  expect(ticketRequests.headers.length).toBeGreaterThan(0)
  expect(ticketRequests.headers.at(0)?.["cache-control"]).toBe("no-store")

  // The QR sits on a light field inside the phone viewport.
  const box = await qr.boundingBox()
  expect(box!.x).toBeGreaterThanOrEqual(0)
  expect(box!.x + box!.width).toBeLessThanOrEqual(390)
  expect(await qr.evaluate((element) => getComputedStyle(element).backgroundColor)).toBe(
    "rgb(255, 255, 255)"
  )

  await dialog.getByRole("button", { name: "Готово" }).click()
  await expect(dialog).toBeHidden()
})
