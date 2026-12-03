import type { Page } from "@playwright/test"
import { expect, loginAs, test } from "./fixtures"
import {
  conflictingTimesPatch,
  isLocalizedConflictProblem,
  selectConflictPair,
  type ConflictPair,
  type LiveLesson,
} from "./schedule-conflict.decisions.mjs"

type LiveGroup = { id: string; name: string }

async function groupLessons(page: Page, groupId: string): Promise<LiveLesson[]> {
  const response = await page.request.get(`/api/v1/schedule/${encodeURIComponent(groupId)}`)
  expect(response.status(), "the admin reads the live group schedule").toBe(200)
  const lessons = (await response.json()) as unknown
  if (!Array.isArray(lessons)) throw new Error("The live schedule returned no lesson list")
  return lessons as LiveLesson[]
}

async function findConflictPair(page: Page): Promise<ConflictPair> {
  const response = await page.request.get("/api/v1/groups")
  expect(response.status(), "the admin lists live groups").toBe(200)
  const groups = (await response.json()) as LiveGroup[]
  if (!Array.isArray(groups)) throw new Error("The live group list returned no groups")
  for (const group of groups) {
    if (typeof group?.id !== "string") continue
    const pair = selectConflictPair(await groupLessons(page, group.id))
    if (pair) return pair
  }
  throw new Error("The live seed has no lesson pair that can conflict")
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

test("a real backend 409 for an overlapping lesson edit is localized in RU and EN and leaves the lesson unchanged", async ({
  page,
}) => {
  await loginAs(page, "admin")
  const { lesson, conflict } = await findConflictPair(page)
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
