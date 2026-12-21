import { expect, test, type Page } from "./test"
import { useMockApi } from "./utils/mockApi"
import { gotoWithTransientRetry } from "./utils/navigation"

/**
 * Profile avatar upload specs.
 *
 * The profile now lives in the Settings "Account" tab. Tests the avatar
 * image upload flow there:
 *   1. The "change photo" control opens a file chooser and the upload API is called.
 *   2. A local preview of the selected image is shown while it uploads.
 *   3. A completed upload shows success feedback.
 *
 * The file goes through Playwright's file chooser, so the guarded picker
 * flow runs exactly as for a user. The sample image is a 1×1 px valid PNG
 * created inline as a Buffer so no fixture asset is required.
 *
 * The upload endpoint is mocked like the backend route: it stores the new
 * avatar on the mocked profile and answers 200 with the caller's full
 * `UserOut`, keeping the test hermetic (no S3 / object storage dependency).
 */

// ── Minimal 1×1 transparent PNG as a Buffer ───────────────────────────────
// Generated from: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64')
const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=="

const AVATAR_FILE = (name: string) => ({
  name,
  mimeType: "image/png",
  buffer: Buffer.from(TINY_PNG_BASE64, "base64"),
})

type MockApi = Awaited<ReturnType<typeof useMockApi>>

// Local storage serves uploads under /static; the UI loads them through the
// /api/v1/img image proxy.
const UPLOADED_AVATAR_URL = "/static/avatars/user_uuid-1_avatar.webp"

/**
 * Registered after useMockApi so it takes precedence over the generic mock.
 *
 * `POST /users/me/avatar` returns `UserOut` (the caller's own profile), and
 * the stored avatar is what the follow-up `/users/me` refresh reads back.
 */
async function mockAvatarUpload(page: Page, mock: MockApi, delay?: Promise<void>) {
  await page.route(`**/api/v1/img${UPLOADED_AVATAR_URL}**`, async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "image/png",
      body: Buffer.from(TINY_PNG_BASE64, "base64"),
    })
  })
  await page.route("**/api/v1/users/me/avatar**", async (route) => {
    if (route.request().method() !== "POST") {
      await route.fallback()
      return
    }
    await delay
    mock.state.profile = {
      ...mock.state.profile,
      avatar_url: UPLOADED_AVATAR_URL,
      avatar_url_optimized: null,
    }
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(mock.state.profile),
    })
  })
}

/**
 * Firefox answers an intercepted file chooser by cancelling the native picker,
 * so the input also gets a `cancel` event, racing the `change` that `setFiles`
 * dispatches. The app binds a pick to the session that opened it and drops the
 * pick on `cancel`, which makes the upload depend on which event arrives first.
 * The file is chosen here, so that `cancel` is not part of the user's flow:
 * hold it back from the page. Cancelling is covered by the ProfileSection unit
 * test.
 */
async function ignoreInterceptedPickerCancel(page: Page) {
  await page.evaluate(() => {
    window.addEventListener(
      "cancel",
      (event) => {
        if (event.target instanceof HTMLInputElement && event.target.type === "file") {
          event.stopImmediatePropagation()
        }
      },
      { capture: true }
    )
  })
}

async function chooseAvatar(page: Page, browserName: string, name: string) {
  const change = page.getByRole("button", { name: /Сменить фото|Change photo/i })
  await expect(change).toBeEnabled()
  if (browserName === "firefox") await ignoreInterceptedPickerCancel(page)
  const fileChooser = page.waitForEvent("filechooser")
  await change.click()
  await (await fileChooser).setFiles(AVATAR_FILE(name))
}

test.describe("Profile avatar upload", () => {
  // ── 1. Upload image file ───────────────────────────────────────────────
  test("file input accepts an image and upload API is called", async ({ page, browserName }) => {
    const mock = await useMockApi(page)
    await mockAvatarUpload(page, mock)
    await mock.login(page)

    await gotoWithTransientRetry(page, "/settings", { waitUntil: "domcontentloaded" })
    await page.waitForURL(/\/settings$/)
    await page.waitForFunction(() => window.__APP_HYDRATED === true, null, { timeout: 15_000 })
    await expect(page.locator('input[type="file"][accept*="image"]')).toHaveCount(1)

    const uploadRequest = page.waitForRequest(
      (request) => request.url().includes("/users/me/avatar") && request.method() === "POST"
    )
    await chooseAvatar(page, browserName, "avatar.png")

    await expect(uploadRequest).resolves.toBeDefined()
  })

  // ── 2. Preview shown before saving ────────────────────────────────────
  test("preview image is rendered after file selection", async ({ page, browserName }) => {
    let releaseUpload = () => {}
    const uploadHeld = new Promise<void>((resolve) => {
      releaseUpload = resolve
    })
    const mock = await useMockApi(page)
    await mockAvatarUpload(page, mock, uploadHeld)
    await mock.login(page)

    await gotoWithTransientRetry(page, "/settings", { waitUntil: "domcontentloaded" })
    await page.waitForURL(/\/settings$/)
    await page.waitForFunction(() => window.__APP_HYDRATED === true, null, { timeout: 15_000 })

    try {
      await chooseAvatar(page, browserName, "preview-test.png")
      // While the upload is pending the avatar shows a local blob preview.
      await expect(page.getByRole("tabpanel").locator('img[src^="blob:"]')).toBeVisible()
    } finally {
      releaseUpload()
    }
  })

  // ── 3. Save succeeds ───────────────────────────────────────────────────
  test("saving avatar after upload shows success feedback", async ({ page, browserName }) => {
    const mock = await useMockApi(page)
    await mockAvatarUpload(page, mock)
    await mock.login(page)

    // The legacy edit deep link lands on the Account tab in edit mode.
    await gotoWithTransientRetry(page, "/profile?edit=1", { waitUntil: "domcontentloaded" })
    await page.waitForURL(/\/settings\?edit=1$/)
    await page.waitForFunction(() => window.__APP_HYDRATED === true, null, { timeout: 15_000 })
    await expect(page.getByRole("button", { name: /СОХРАНИТЬ|SAVE/i })).toBeVisible()

    await chooseAvatar(page, browserName, "save-test.png")

    await expect(
      page.getByRole("status").filter({ hasText: /Аватар обновлён|Avatar updated/i })
    ).toBeVisible()
  })
})
