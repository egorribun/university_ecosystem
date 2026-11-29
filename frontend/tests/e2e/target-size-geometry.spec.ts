import { expect, test } from "./test"

import { gotoWithTransientRetry } from "./utils/navigation"
import { MOCK_NEWS_ID, useMockApi } from "./utils/mockApi"
import { assertControlTarget } from "./utils/targetSize"

const ENABLED = process.env.TARGET_SIZE_E2E === "true"
const HOST = process.env.PLAYWRIGHT_HOST ?? "127.0.0.1"
const PORT = process.env.PLAYWRIGHT_PORT ?? "5173"
const BASE_URL = process.env.PLAYWRIGHT_BASE_URL ?? `http://${HOST}:${PORT}`
const VIEWPORTS = [
  { height: 800, width: 360 },
  { height: 844, width: 390 },
] as const

if (ENABLED) {
  test.describe("Target-size geometry", () => {
    test("foundation targets — navbar actions", async ({ browser }) => {
      for (const viewport of VIEWPORTS) {
        await test.step(`${viewport.width}x${viewport.height}`, async () => {
          const context = await browser.newContext({ baseURL: BASE_URL, viewport })
          const page = await context.newPage()
          try {
            const mock = await useMockApi(page)
            await mock.login(page)
            await expect(page.locator("#main-content")).toBeVisible()

            await assertControlTarget(
              page.locator("#global-messenger-btn"),
              `${viewport.width}px navbar messenger action`
            )
            await assertControlTarget(
              page.locator("#global-notifications-btn"),
              `${viewport.width}px navbar notifications action`
            )
            await assertControlTarget(
              page.locator('button[aria-controls="mobile-drawer"]'),
              `${viewport.width}px navbar mobile-menu action`
            )

            const nav = page.locator("nav.vt-navbar")
            const expandedHeight = (await nav.boundingBox())?.height
            await page.locator("#main-content").evaluate((main) => {
              main.style.minHeight = "2000px"
              window.scrollTo(0, 600)
            })
            await expect(nav).toHaveClass(/bg-transparent/)
            const compact = await nav.evaluate((element) => {
              const shell = element.getBoundingClientRect()
              const pill = element.firstElementChild!.getBoundingClientRect()
              return {
                shellHeight: shell.height,
                pillHeight: pill.height,
                left: pill.left,
                right: pill.right,
                viewportWidth: window.innerWidth,
              }
            })
            expect(compact.shellHeight).toBe(expandedHeight)
            expect(compact.pillHeight).toBeLessThan(compact.shellHeight)
            expect(compact.left).toBeGreaterThanOrEqual(8)
            expect(compact.right).toBeLessThanOrEqual(compact.viewportWidth - 8)
            await assertControlTarget(
              page.locator('button[aria-controls="mobile-drawer"]'),
              `${viewport.width}px compact navbar mobile-menu action`
            )
          } finally {
            await context.close()
          }
        })
      }
    })

    test("foundation targets — settings tabs", async ({ browser }) => {
      for (const viewport of VIEWPORTS) {
        await test.step(`${viewport.width}x${viewport.height}`, async () => {
          const context = await browser.newContext({ baseURL: BASE_URL, viewport })
          const page = await context.newPage()
          try {
            const mock = await useMockApi(page)
            await mock.login(page)
            await gotoWithTransientRetry(page, "/settings")
            const tabs = page.getByRole("tablist").getByRole("tab")
            await expect(tabs).toHaveCount(6)
            for (const [index, tab] of (await tabs.all()).entries()) {
              await assertControlTarget(tab, `${viewport.width}px settings tab ${index + 1}`)
            }
          } finally {
            await context.close()
          }
        })
      }
    })

    test("foundation targets — event image close", async ({ browser }) => {
      for (const viewport of VIEWPORTS) {
        await test.step(`${viewport.width}x${viewport.height}`, async () => {
          const context = await browser.newContext({ baseURL: BASE_URL, viewport })
          const page = await context.newPage()
          try {
            const mock = await useMockApi(page)
            await mock.login(page)
            await page.route("**/api/v1/events/uuid-10**", (route) =>
              route.fulfill({
                json: {
                  id: "uuid-10",
                  title: "Event with an image",
                  description: "An event with an image to enlarge",
                  location: "Main Hall",
                  event_type: "lecture",
                  starts_at: "2026-06-28T12:00:00Z",
                  ends_at: "2026-06-28T14:00:00Z",
                  created_at: "2026-06-27T10:00:00Z",
                  created_by: "uuid-1",
                  image_url: "/fallbacks/placeholder.png",
                  is_active: true,
                  participant_count: 0,
                  is_registered: false,
                  files: [],
                },
              })
            )
            await gotoWithTransientRetry(page, "/events/uuid-10")
            await page.getByRole("button", { name: /Увеличить изображение|Zoom image/i }).click()

            const dialog = page.getByRole("dialog", { name: /Увеличить изображение|Zoom image/i })
            const close = dialog.getByRole("button", { name: /^(Закрыть|Close)$/i })
            await assertControlTarget(close, `${viewport.width}px event image close`)
            await close.click()
            await expect(dialog).not.toBeVisible()
          } finally {
            await context.close()
          }
        })
      }
    })

    test("foundation targets — shared Select options", async ({ browser }) => {
      for (const viewport of VIEWPORTS) {
        await test.step(`${viewport.width}x${viewport.height}`, async () => {
          const context = await browser.newContext({ baseURL: BASE_URL, viewport })
          const page = await context.newPage()
          try {
            await useMockApi(page, { authenticated: false })
            await gotoWithTransientRetry(page, "/register")
            const trigger = page.locator("#register-role-trigger")
            await expect(trigger).toBeVisible()
            await trigger.click()

            const options = page.getByRole("option")
            await expect(options).toHaveCount(3)
            for (let index = 0; index < 3; index += 1) {
              await assertControlTarget(
                options.nth(index),
                `${viewport.width}px register role option ${index + 1}`
              )
            }
          } finally {
            await context.close()
          }
        })
      }
    })

    test("foundation targets — schedule week navigation", async ({ browser }) => {
      for (const viewport of VIEWPORTS) {
        await test.step(`${viewport.width}x${viewport.height}`, async () => {
          const context = await browser.newContext({ baseURL: BASE_URL, viewport })
          const page = await context.newPage()
          try {
            const mock = await useMockApi(page)
            await mock.login(page)
            await gotoWithTransientRetry(page, "/schedule")
            await page
              .locator("#main-content")
              .getByRole("button", { name: /^(Настройки|Settings)$/i })
              .click()

            const dialog = page.getByRole("dialog")
            const previous = dialog.getByRole("button", {
              name: /Предыдущая неделя|Previous week/i,
            })
            const next = dialog.getByRole("button", { name: /Следующая неделя|Next week/i })
            const reset = dialog.getByRole("button", {
              name: /Перейти к текущей неделе|Go to current week/i,
            })
            const week = dialog.getByRole("button", { name: /^(Неделя \+1|Week \+1)$/i })
            await next.click()
            await expect(week).toBeVisible()

            const bounds = await dialog.boundingBox()
            if (!bounds) throw new Error("Schedule settings dialog has no bounds")
            for (const [label, control] of [
              ["previous week", previous],
              ["next week", next],
              ["current week", reset],
              ["week label", week],
            ] as const) {
              await assertControlTarget(control, `${viewport.width}px schedule ${label}`)
              const box = await control.boundingBox()
              if (!box) throw new Error(`Schedule ${label} button has no bounds`)
              expect(box.x).toBeGreaterThanOrEqual(bounds.x)
              expect(box.x + box.width).toBeLessThanOrEqual(bounds.x + bounds.width)
            }
            await reset.click()
            await expect(
              dialog.getByRole("button", { name: /^(Эта неделя|This week)$/i })
            ).toBeVisible()
          } finally {
            await context.close()
          }
        })
      }
    })

    test("foundation targets — schedule export menu", async ({ browser }) => {
      for (const viewport of VIEWPORTS) {
        await test.step(`${viewport.width}x${viewport.height}`, async () => {
          const context = await browser.newContext({ baseURL: BASE_URL, viewport })
          const page = await context.newPage()
          try {
            const mock = await useMockApi(page)
            await mock.login(page)
            await gotoWithTransientRetry(page, "/schedule")
            await page
              .locator("#main-content")
              .getByRole("button", { name: /Настройки|Settings/i })
              .click()

            const dialog = page.getByRole("dialog")
            await expect(dialog).toBeVisible()
            const trigger = dialog.getByRole("button", { name: /Экспорт|Export/i })
            await assertControlTarget(trigger, `${viewport.width}px schedule export trigger`)
            await trigger.click()

            const items = dialog.getByRole("menuitem")
            await expect(items).toHaveCount(3)
            for (let index = 0; index < 3; index += 1) {
              await assertControlTarget(
                items.nth(index),
                `${viewport.width}px schedule export option ${index + 1}`
              )
            }
          } finally {
            await context.close()
          }
        })
      }
    })

    test("foundation targets — news admin actions", async ({ browser }) => {
      for (const viewport of VIEWPORTS) {
        await test.step(`${viewport.width}x${viewport.height}`, async () => {
          const context = await browser.newContext({ baseURL: BASE_URL, viewport })
          const page = await context.newPage()
          try {
            const mock = await useMockApi(page)
            mock.state.profile.role = "admin"
            await mock.login(page)
            await gotoWithTransientRetry(page, `/news/${MOCK_NEWS_ID}`)
            const header = page
              .locator("#main-content header")
              .filter({ has: page.getByRole("heading", { level: 1 }) })
            await assertControlTarget(
              header.getByRole("button", { name: /Редактировать новость|Edit news/i }),
              `${viewport.width}px edit news action`
            )
            await assertControlTarget(
              header.getByRole("button", { name: /Удалить новость|Delete news/i }),
              `${viewport.width}px delete news action`
            )
          } finally {
            await context.close()
          }
        })
      }
    })
  })
}
