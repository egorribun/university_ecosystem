import { expect, test } from "./test"
import { useMockApi } from "./utils/mockApi"

const COPY = {
  en: {
    schedule: "Schedule",
    monday: /^Mon/u,
    tuesday: /^Tue/u,
    details: "View details: Математика",
    edit: "Edit",
    editTitle: "Edit lesson",
    subject: "Subject",
    save: "Save",
    conflict: "Schedule conflict",
    genericError: "Couldn't save changes",
    problemTitle: "Resource Conflict",
    problemDetail: "Schedule entry conflicts with an existing lesson",
    discardTitle: "Discard your changes?",
    discardChanges: "Discard changes",
  },
  ru: {
    schedule: "Расписание",
    monday: /^Пн/u,
    tuesday: /^Вт/u,
    details: "Подробнее: Математика",
    edit: "Редактировать",
    editTitle: "Редактировать занятие",
    subject: "Предмет",
    save: "Сохранить",
    conflict: "Конфликт расписания",
    genericError: "Не удалось сохранить изменения",
    problemTitle: "Конфликт ресурсов",
    problemDetail: "Запись расписания конфликтует с существующим занятием",
    discardTitle: "Отменить изменения?",
    discardChanges: "Отменить изменения",
  },
} as const

const VIEWPORTS = [
  { width: 1440, height: 900, id: "uuid-101-1" },
  { width: 390, height: 844, id: "uuid-101-2" },
] as const

// The browser route returns a synthetic conflict; it is not live backend evidence.
for (const language of ["ru", "en"] as const) {
  for (const viewport of VIEWPORTS) {
    test(`schedule edit conflict rolls back at ${viewport.width}px ${language.toUpperCase()}`, async ({
      page,
    }) => {
      const copy = COPY[language]
      await page.setViewportSize({ width: viewport.width, height: viewport.height })
      await page.emulateMedia({ colorScheme: "light", reducedMotion: "reduce" })
      await page.addInitScript(() => window.localStorage.setItem("ue-mode", "light"))
      const mock = await useMockApi(page, { authenticated: true, language })
      mock.state.profile.role = "teacher"
      const origin = new URL(test.info().project.use.baseURL ?? "http://127.0.0.1:5173").origin

      let releaseConflict!: () => void
      const pendingConflict = new Promise<void>((resolve) => {
        releaseConflict = resolve
      })
      let patchCount = 0
      await page.route("**/*", async (route) => {
        const url = new URL(route.request().url())
        if (url.origin !== origin) {
          await route.abort("blockedbyclient")
          return
        }
        if (
          route.request().method() !== "PATCH" ||
          ![`/schedule/${viewport.id}`, `/api/v1/schedule/${viewport.id}`].includes(url.pathname)
        ) {
          await route.fallback()
          return
        }
        patchCount += 1
        await pendingConflict
        await route.fulfill({
          status: 409,
          contentType: "application/problem+json",
          body: JSON.stringify({
            type: "about:blank",
            title: copy.problemTitle,
            status: 409,
            detail: copy.problemDetail,
            instance: `/api/v1/schedule/${viewport.id}`,
            trace_id: null,
          }),
        })
      })

      try {
        await page.goto("/schedule", { waitUntil: "domcontentloaded" })
        await page.waitForFunction(() => window.__APP_HYDRATED === true)
        await expect(page).toHaveURL(/\/schedule$/u)
        await expect(page.locator("html")).toHaveAttribute("lang", language)
        await expect(page.locator("html")).toHaveAttribute("data-color-scheme", "light")

        const card = page.locator(`[id="lesson-card-${viewport.id}"]`)
        const detailsOpener =
          viewport.width === 1440
            ? page.locator("#sched-cell-0-0")
            : page.getByRole("button", { name: copy.details, exact: true })
        if (viewport.width === 1440) {
          const grid = page.getByRole("grid", { name: copy.schedule, exact: true })
          await expect(grid).toBeVisible()
          await expect(card).toBeVisible()
          await page.keyboard.press("ArrowLeft")
          await expect(detailsOpener).toBeFocused()
          await page.keyboard.press("Enter")
        } else {
          const tabs = page.getByRole("tablist", { name: copy.schedule, exact: true })
          const monday = tabs.getByRole("tab", { name: copy.monday })
          await monday.focus()
          await page.keyboard.press("ArrowRight")
          await expect(tabs.getByRole("tab", { name: copy.tuesday })).toBeFocused()
          await expect(tabs.getByRole("tab", { name: copy.tuesday })).toHaveAttribute(
            "aria-selected",
            "true"
          )
          await expect(page.getByRole("grid", { name: copy.schedule, exact: true })).toHaveCount(0)
          await expect(card).toBeVisible()
          const details = detailsOpener
          const bounds = await details.boundingBox()
          expect(bounds).not.toBeNull()
          expect(bounds!.width).toBeGreaterThanOrEqual(44)
          expect(bounds!.height).toBeGreaterThanOrEqual(44)
          for (
            let step = 0;
            step < 8 && !(await details.evaluate((el) => el === document.activeElement));
            step += 1
          ) {
            await page.keyboard.press("Tab")
          }
          await expect(details).toBeFocused()
          await page.keyboard.press("Enter")
        }

        const lessonDetails = page.getByRole("dialog", { name: "Математика", exact: true })
        await expect(lessonDetails).toBeVisible()
        await expect
          .poll(() => lessonDetails.evaluate((dialog) => dialog.contains(document.activeElement)))
          .toBe(true)
        await page.keyboard.press("Escape")
        await expect(lessonDetails).toBeHidden()
        await expect(detailsOpener).toBeFocused()
        await page.keyboard.press("Enter")
        await expect(lessonDetails).toBeVisible()
        await lessonDetails.getByRole("button", { name: copy.edit, exact: true }).click()
        const editDialog = page.getByRole("dialog", { name: copy.editTitle, exact: true })
        await expect(editDialog).toBeVisible()
        await editDialog.getByLabel(copy.subject, { exact: true }).fill("Updated subject")

        const requestPromise = page.waitForRequest(
          (request) =>
            request.method() === "PATCH" &&
            new URL(request.url()).pathname.endsWith(`/schedule/${viewport.id}`)
        )
        await editDialog.getByRole("button", { name: copy.save, exact: true }).click()
        const request = await requestPromise
        expect(request.postDataJSON()).toMatchObject({ subject: "Updated subject" })
        await expect(card.getByRole("heading", { name: "Updated subject" })).toBeVisible()
        expect(patchCount).toBe(1)
        // (1ae7e15c7): the editor stays open until the PATCH settles and,
        // when it is refused, keeps the draft with the error shown inline.
        await expect(editDialog).toBeVisible()

        releaseConflict()
        const conflictAlert = page.getByRole("alert").filter({ hasText: copy.conflict })
        await expect(conflictAlert).toBeVisible()
        await expect(conflictAlert).toBeInViewport({ ratio: 1 })
        // The open editor's backdrop covers the page toast, so the error the user
        // sees is the inline one, and nothing may be drawn over it.
        const inlineConflict = editDialog.getByText(copy.conflict, { exact: true })
        await expect(inlineConflict).toBeVisible()
        await expect(inlineConflict).toBeInViewport({ ratio: 1 })
        await expect
          .poll(() =>
            inlineConflict.evaluate((element) => {
              const bounds = element.getBoundingClientRect()
              return element.contains(
                document.elementFromPoint(
                  bounds.left + bounds.width / 2,
                  bounds.top + bounds.height / 2
                )
              )
            })
          )
          .toBe(true)
        if (viewport.width === 390) {
          const bottomNav = page.locator("nav[data-virtual-keyboard='closed']")
          await expect(bottomNav).toBeVisible()
          const alertBounds = await conflictAlert.boundingBox()
          const navBounds = await bottomNav.boundingBox()
          expect(alertBounds).not.toBeNull()
          expect(navBounds).not.toBeNull()
          expect(alertBounds!.y + alertBounds!.height).toBeLessThanOrEqual(navBounds!.y)
        }
        await expect(page.getByRole("alert").filter({ hasText: copy.genericError })).toHaveCount(0)
        await expect(card.getByRole("heading", { name: "Математика" })).toBeVisible()
        await expect(editDialog.getByLabel(copy.subject, { exact: true })).toHaveValue(
          "Updated subject"
        )
        await page.keyboard.press("Escape")
        const discardDialog = page.getByRole("alertdialog", {
          name: copy.discardTitle,
          exact: true,
        })
        await expect(discardDialog).toBeVisible()
        await discardDialog.getByRole("button", { name: copy.discardChanges, exact: true }).click()
        await expect(page.getByRole("dialog", { name: copy.editTitle, exact: true })).toHaveCount(0)
        await expect(card.getByRole("heading", { name: "Математика" })).toBeVisible()
      } finally {
        releaseConflict()
      }
    })
  }
}
