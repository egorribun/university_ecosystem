import { expect, loginAs, test } from "./fixtures"

const STORY_LIST_PATH = "/api/v1/stories/all"
const STORY_WRITE_PREFIX = "/api/v1/stories"
const SEEDED_STORY_TITLE = "🎓 Сессия: советы по подготовке"

type StorySummary = { title: string }

test("admin can review seeded stories through the real admin list", async ({ page }) => {
  await loginAs(page, "admin")

  const storyWrites: string[] = []
  page.on("request", (request) => {
    const requestUrl = new URL(request.url())
    if (
      requestUrl.pathname.startsWith(STORY_WRITE_PREFIX) &&
      !["GET", "HEAD"].includes(request.method())
    ) {
      storyWrites.push(`${request.method()} ${requestUrl.pathname}`)
    }
  })

  // Login lands on the dashboard before navigating to the admin list.
  // Arm the admin list request wait before navigation so the response
  // carrying the no-cache/no-store header is captured deterministically.
  const [response] = await Promise.all([
    page.waitForResponse((response) => {
      const requestUrl = new URL(response.url())
      return (
        requestUrl.pathname === STORY_LIST_PATH &&
        requestUrl.origin === new URL(page.url()).origin &&
        response.request().method() === "GET" &&
        response.request().serviceWorker() === null &&
        !response.request().isNavigationRequest() &&
        response.request().frame() === page.mainFrame() &&
        response.request().headers()["cache-control"] === "no-cache, no-store"
      )
    }),
    page.goto("/admin/stories", { waitUntil: "commit" }),
  ])

  await expect(page).toHaveURL(/\/admin\/stories$/u)
  await expect(
    page.getByRole("heading", { level: 1, name: /Управление сторис|Stories management/u })
  ).toBeVisible()
  await expect(
    page.getByRole("heading", { level: 2, name: /Все сторис|All stories/u })
  ).toBeVisible()

  expect(response.status(), "the admin page loads the real admin story list endpoint").toBe(200)
  const stories = (await response.json()) as StorySummary[]
  expect(stories.some((story) => story.title === SEEDED_STORY_TITLE)).toBe(true)
  await expect(
    page.getByRole("heading", { level: 3, name: SEEDED_STORY_TITLE, exact: true })
  ).toBeVisible()
  expect(storyWrites, "opening the admin page must not mutate story records").toEqual([])
})
