import { randomUUID } from "node:crypto"
import type { BrowserContext, Locator, Page, Response } from "@playwright/test"
import { expect, loginAs, ownedSessionOrigin, test } from "./fixtures"
import {
  conflictingTimesPatch,
  isLocalizedConflictProblem,
  lessonRestorePatch,
  onlyScheduleUpdateFields,
  selectConflictPair,
  selectUiConflictPair,
  utcClockTime,
  type ConflictPair,
  type LiveLesson,
} from "./schedule-conflict.decisions.mjs"

type LiveGroup = { id: string; name: string }
type UiLanguage = "ru" | "en"

/** Visible copy from the shipped ru/en schedule and common locales. */
const UI_COPY = {
  ru: {
    schedule: "Расписание",
    group: "Группа",
    details: "Подробнее",
    edit: "Редактировать",
    editTitle: "Редактировать занятие",
    startTime: "Время начала",
    endTime: "Время окончания",
    room: "Аудитория",
    save: "Сохранить",
    conflict: "Конфликт расписания",
    genericError: "Не удалось сохранить изменения",
    saved: "Изменения сохранены",
  },
  en: {
    schedule: "Schedule",
    group: "Group",
    details: "View details",
    edit: "Edit",
    editTitle: "Edit lesson",
    startTime: "Start time",
    endTime: "End time",
    room: "Room",
    save: "Save",
    conflict: "Schedule conflict",
    genericError: "Couldn't save changes",
    saved: "Changes saved",
  },
} as const

/** Mobile day tab labels, keyed by the backend weekday. */
const WEEKDAY_TAB: Record<UiLanguage, Record<string, string>> = {
  ru: {
    monday: "Пн",
    tuesday: "Вт",
    wednesday: "Ср",
    thursday: "Чт",
    friday: "Пт",
    saturday: "Сб",
  },
  en: {
    monday: "Mon",
    tuesday: "Tue",
    wednesday: "Wed",
    thursday: "Thu",
    friday: "Fri",
    saturday: "Sat",
  },
}

async function groupLessons(page: Page, groupId: string): Promise<LiveLesson[]> {
  const response = await page.request.get(`/api/v1/schedule/${encodeURIComponent(groupId)}`)
  expect(response.status(), "the admin reads the live group schedule").toBe(200)
  const lessons = (await response.json()) as unknown
  if (!Array.isArray(lessons)) throw new Error("The live schedule returned no lesson list")
  return lessons as LiveLesson[]
}

async function findConflictPair(
  page: Page,
  select: (lessons: unknown) => ConflictPair | null
): Promise<{ group: LiveGroup; pair: ConflictPair }> {
  const response = await page.request.get("/api/v1/groups")
  expect(response.status(), "the admin lists live groups").toBe(200)
  const groups = (await response.json()) as LiveGroup[]
  if (!Array.isArray(groups)) throw new Error("The live group list returned no groups")
  for (const group of groups) {
    if (typeof group?.id !== "string" || typeof group.name !== "string") continue
    const pair = select(await groupLessons(page, group.id))
    if (pair) return { group, pair }
  }
  throw new Error("The live seed has no lesson pair that can conflict")
}

async function liveLesson(page: Page, groupId: string, lessonId: string) {
  return (await groupLessons(page, groupId)).find((item) => item.id === lessonId)
}

async function browserCsrfToken(page: Page): Promise<string> {
  return page.evaluate(() => {
    const cookie = document.cookie
      .split(";")
      .map((part) => part.trim())
      .find((part) => part.startsWith("csrf_token="))
    return cookie ? decodeURIComponent(cookie.slice("csrf_token=".length)) : ""
  })
}

/** Puts every field the edit dialog can change back to the seeded value, then proves it. */
async function restoreLesson(page: Page, groupId: string, original: LiveLesson): Promise<void> {
  const patch = lessonRestorePatch(original, await liveLesson(page, groupId, original.id))
  if (patch) {
    const response = await page.request.patch(
      `/api/v1/schedule/${encodeURIComponent(original.id)}`,
      { data: patch, headers: { "X-CSRF-Token": await browserCsrfToken(page) } }
    )
    expect(response.status(), "cleanup restores the seeded lesson's edited fields").toBe(200)
  }
  expect(
    lessonRestorePatch(original, await liveLesson(page, groupId, original.id)),
    "the seeded lesson is back to its original fields"
  ).toBeNull()
}

async function selectLanguage(
  page: Page,
  context: BrowserContext,
  language: UiLanguage
): Promise<void> {
  await context.addCookies([{ name: "ue:language", value: language, url: ownedSessionOrigin() }])
  await page.evaluate((selectedLanguage) => {
    window.localStorage.setItem("ue:language", selectedLanguage)
  }, language)
}

async function openGroupSchedule(page: Page, language: UiLanguage, group: LiveGroup) {
  const copy = UI_COPY[language]
  await page.goto("/schedule")
  await page.waitForFunction(() => window.__APP_HYDRATED === true)
  await expect(page.locator("html")).toHaveAttribute("lang", language)
  const groupSelect = page.getByRole("combobox", { name: copy.group, exact: true })
  await groupSelect.click()
  await page.getByRole("option", { name: group.name, exact: true }).click()
  await expect(groupSelect).toContainText(group.name)
}

/** Opens the lesson's details the way each layout offers it, then its edit dialog. */
async function openLessonEditor(
  page: Page,
  language: UiLanguage,
  lesson: LiveLesson
): Promise<Locator> {
  const copy = UI_COPY[language]
  const subject = lesson.subject ?? ""
  const grid = page.getByRole("grid", { name: copy.schedule, exact: true })
  const tablist = page.getByRole("tablist", { name: copy.schedule, exact: true })
  await expect(grid.or(tablist)).toBeVisible()

  if (await grid.isVisible()) {
    // Desktop: the focused group combobox keeps its keys, so the grid is entered at a cell.
    const card = page.locator(`[id="lesson-card-${lesson.id}"]`)
    const cell = grid.getByRole("gridcell").filter({ has: card })
    await expect(cell).toBeVisible()
    const position = (await cell.getAttribute("id"))?.match(/^sched-cell-(\d+)-(\d+)$/u)
    if (!position) throw new Error("The lesson card is not inside a schedule grid cell")
    await grid.locator(`[id="sched-cell-0-0"]`).press("ArrowLeft")
    for (let row = 0; row < Number(position[1]); row += 1) await page.keyboard.press("ArrowDown")
    for (let col = 0; col < Number(position[2]); col += 1) await page.keyboard.press("ArrowRight")
    await expect(cell).toBeFocused()
    await page.keyboard.press("Enter")
  } else {
    // Mobile: the weekday tab mounts the day, whose details button names the lesson. The
    // tab name is the short day label followed by the day's lesson count.
    const dayLabel = WEEKDAY_TAB[language][lesson.weekday]
    if (!dayLabel) throw new Error(`No day tab label for ${lesson.weekday}`)
    const dayTab = tablist.getByRole("tab", { name: dayLabel })
    await dayTab.click()
    await expect(dayTab).toHaveAttribute("aria-selected", "true")
    await page
      .getByRole("tabpanel")
      .getByRole("button", { name: `${copy.details}: ${subject}`, exact: true })
      .click()
  }

  const details = page.getByRole("dialog", { name: subject, exact: true })
  await expect(details).toBeVisible()
  await details.getByRole("button", { name: copy.edit, exact: true }).click()
  const editor = page.getByRole("dialog", { name: copy.editTitle, exact: true })
  await expect(editor).toBeVisible()
  return editor
}

async function saveLessonEdit(
  page: Page,
  editor: Locator,
  language: UiLanguage,
  lessonId: string
): Promise<Response> {
  const responsePromise = page.waitForResponse(
    (response) =>
      response.request().method() === "PATCH" &&
      new URL(response.url()).pathname === `/api/v1/schedule/${lessonId}`
  )
  await editor.getByRole("button", { name: UI_COPY[language].save, exact: true }).click()
  return responsePromise
}

test("a real backend 409 for an overlapping lesson edit is localized in RU and EN and leaves the lesson unchanged", async ({
  page,
}) => {
  await loginAs(page, "admin")
  const {
    pair: { lesson, conflict },
  } = await findConflictPair(page, selectConflictPair)
  if (!lesson.group_id) throw new Error("The selected live lesson has no group")
  const groupId = lesson.group_id
  const lessonRoute = `/api/v1/schedule/${encodeURIComponent(lesson.id)}`
  const csrfToken = await browserCsrfToken(page)
  expect(csrfToken, "the admin session exposes CSRF proof").not.toBe("")
  let lessonMoved = false

  try {
    for (const language of ["ru", "en"] as const) {
      // The partial update is schema-valid, so only the conflict check can refuse it.
      const response = await page.request.patch(lessonRoute, {
        data: conflictingTimesPatch(conflict),
        headers: { "Accept-Language": language, "X-CSRF-Token": csrfToken },
      })
      if (response.ok()) lessonMoved = true
      const body = (await response.json().catch(() => null)) as unknown
      expect(
        isLocalizedConflictProblem(
          response.status(),
          response.headers()["content-type"],
          body,
          language
        ),
        `the backend answers the ${language.toUpperCase()} overlap with a localized 409 problem`
      ).toBe(true)
    }

    const unchanged = (await groupLessons(page, groupId)).find((item) => item.id === lesson.id)
    expect(unchanged, "the refused edit leaves the lesson in place").toMatchObject({
      weekday: lesson.weekday,
      start_time: lesson.start_time,
      end_time: lesson.end_time,
    })
    const partner = (await groupLessons(page, groupId)).find((item) => item.id === conflict.id)
    expect(partner, "the conflicting lesson is untouched").toMatchObject({
      start_time: conflict.start_time,
      end_time: conflict.end_time,
    })
  } finally {
    // Only an unexpected success moved the shared seeded lesson; put it back exactly.
    if (lessonMoved) {
      const restore = await page.request.patch(lessonRoute, {
        data: { start_time: lesson.start_time, end_time: lesson.end_time },
        headers: { "X-CSRF-Token": csrfToken },
      })
      expect(restore.status(), "cleanup restores the seeded lesson's original span").toBe(200)
    }
  }
})

test("the lesson edit dialog shows the localized conflict for a real 409 in RU and EN and saves a non-conflicting edit that is then restored", async ({
  page,
  context,
}) => {
  test.setTimeout(150_000)
  await loginAs(page, "admin")
  const {
    group,
    pair: { lesson, conflict },
  } = await findConflictPair(page, selectUiConflictPair)
  const conflictStart = utcClockTime(conflict.start_time)
  const conflictEnd = utcClockTime(conflict.end_time)
  if (!conflictStart || !conflictEnd) throw new Error("The conflicting lesson has no clock times")
  let lessonMayHaveChanged = false
  let lessonRestored = false

  try {
    for (const language of ["ru", "en"] as const) {
      const copy = UI_COPY[language]
      await selectLanguage(page, context, language)
      await openGroupSchedule(page, language, group)
      const editor = await openLessonEditor(page, language, lesson)
      await editor.getByLabel(copy.startTime, { exact: true }).fill(conflictStart)
      await editor.getByLabel(copy.endTime, { exact: true }).fill(conflictEnd)
      lessonMayHaveChanged = true
      const response = await saveLessonEdit(page, editor, language, lesson.id)
      expect(
        onlyScheduleUpdateFields(response.request().postDataJSON()),
        "the dialog sends only fields the backend ScheduleUpdate schema accepts"
      ).toBe(true)
      expect(response.status(), `the real backend refuses the ${language} overlap`).toBe(409)
      await expect(page.getByRole("alert").filter({ hasText: copy.conflict })).toBeVisible()
      await expect(page.getByRole("alert").filter({ hasText: copy.genericError })).toHaveCount(0)
      expect(
        lessonRestorePatch(lesson, await liveLesson(page, group.id, lesson.id)),
        "the refused edit leaves the lesson unchanged"
      ).toBeNull()
    }

    // A fresh document resets the grid's active cell before the second edit.
    const editedRoom = `R78 ${randomUUID().slice(0, 8)}`
    await openGroupSchedule(page, "en", group)
    const editor = await openLessonEditor(page, "en", lesson)
    await editor.getByLabel(UI_COPY.en.room, { exact: true }).fill(editedRoom)
    const saved = await saveLessonEdit(page, editor, "en", lesson.id)
    expect(
      onlyScheduleUpdateFields(saved.request().postDataJSON()),
      "the dialog sends only fields the backend ScheduleUpdate schema accepts"
    ).toBe(true)
    expect(saved.status(), "the real backend accepts the non-conflicting edit").toBe(200)
    // A saved edit is a polite status toast; only errors are alerts.
    await expect(page.getByRole("status").filter({ hasText: UI_COPY.en.saved })).toBeVisible()
    const edited = await liveLesson(page, group.id, lesson.id)
    expect(edited?.room, "the saved edit reached the backend").toBe(editedRoom)
    expect(utcClockTime(edited?.start_time)).toBe(utcClockTime(lesson.start_time))
    expect(utcClockTime(edited?.end_time)).toBe(utcClockTime(lesson.end_time))

    await restoreLesson(page, group.id, lesson)
    lessonRestored = true
  } finally {
    // The shared seeded lesson must leave this test exactly as it entered it.
    if (lessonMayHaveChanged && !lessonRestored) await restoreLesson(page, group.id, lesson)
  }
})
