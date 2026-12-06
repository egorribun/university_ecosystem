import { expect, loginAs, test } from "./fixtures"

// The app never writes this key: only the browser's handling of the logout
// response's Clear-Site-Data removes it.
const STORAGE_PROBE_KEY = "live-logout-storage-probe"

// The confirmed logout response carries Clear-Site-Data, which removes the
// browser-session marker in every tab of the origin while the request is
// still settling. The account must still leave this tab and its siblings.
test("account-menu sign-out lands on the login page and clears sibling tabs", async ({ page }) => {
  await loginAs(page, "student")
  const origin = new URL(page.url()).origin
  const identity = await page.request.get("/api/v1/users/me")
  expect(identity.status(), "student /api/v1/users/me status").toBe(200)
  const profile = (await identity.json()) as { full_name?: unknown }
  if (typeof profile.full_name !== "string" || profile.full_name.length === 0) {
    throw new Error("the signed-in student profile has no display name")
  }
  const fullName = profile.full_name

  const sibling = await page.context().newPage()
  try {
    await sibling.goto("/settings")
    await sibling.waitForFunction(() => window.__APP_HYDRATED === true)
    const siblingName = sibling.getByRole("heading", { level: 2, name: fullName, exact: true })
    await expect(siblingName).toBeVisible()

    await page.goto("/settings")
    await page.waitForFunction(() => window.__APP_HYDRATED === true)
    const name = page.getByRole("heading", { level: 2, name: fullName, exact: true })
    await expect(name).toBeVisible()
    await page.evaluate((key) => window.localStorage.setItem(key, "signed-in"), STORAGE_PROBE_KEY)

    // Phone and desktop headers share one account menu trigger.
    const account = page.getByRole("button", { name: "Меню аккаунта", exact: true })
    await expect(account).toHaveCount(1)
    await account.click()
    const signOut = page.getByRole("menuitem", { name: "Выйти", exact: true })
    await expect(signOut).toBeVisible()
    const logoutResponse = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname === "/api/v1/auth/logout"
    )
    await signOut.click()
    const logout = await logoutResponse
    expect(logout.status(), "POST /api/v1/auth/logout status").toBe(200)
    // The page's own request reached the server: no service worker answered it.
    expect(logout.fromServiceWorker(), "logout answered by the service worker").toBe(false)
    // Chromium acts on Clear-Site-Data in its network stack and leaves it out of
    // the headers it gives the page, and Playwright's headers() reports those;
    // the raw network headers keep it.
    expect(await logout.headerValue("clear-site-data"), "raw Clear-Site-Data").toContain(
      '"storage"'
    )
    await expect
      .poll(() => page.evaluate((key) => window.localStorage.getItem(key), STORAGE_PROBE_KEY), {
        message: "the browser cleared the origin's storage",
      })
      .toBeNull()

    // A sign-out chosen here starts the next sign-in afresh, without a return page.
    await expect(page).toHaveURL(new URL("/login", origin).href)
    await expect(page.getByRole("textbox", { name: "Email", exact: true })).toBeVisible()
    await expect(name).toHaveCount(0)
    await expect(account).toHaveCount(0)
    const afterLogout = await page.request.get("/api/v1/users/me")
    expect(afterLogout.status(), "signed-out /api/v1/users/me status").toBe(401)

    // The sibling tab leaves its protected page through the shared sign-out,
    // which was chosen, so it too starts the next sign-in without a return page.
    await expect(sibling).toHaveURL(new URL("/login", origin).href)
    await expect(sibling.getByRole("textbox", { name: "Email", exact: true })).toBeVisible()
    await expect(siblingName).toHaveCount(0)
  } finally {
    await sibling.close()
  }
})
