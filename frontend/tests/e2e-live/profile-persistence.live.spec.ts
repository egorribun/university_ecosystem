import { Page } from "@playwright/test"
import { isProfileMutationRequest } from "./profile-mutation-domain.mjs"
import { reportLiveProfileSaveFailure } from "./profile-save-diagnostic"
import {
  withLiveRegistrationAdmission,
  expect,
  freshPassword,
  loginAs,
  loginWith,
  stubBreachedPasswordLookup,
  test,
} from "./fixtures"

interface OwnerProfileResponse {
  id: string
  email: string
  pending_email?: string | null
  role: string
  full_name: string | null
  profile_detail: { about: string | null } | null
}

interface AdminUserRow {
  id: string
  email: string
  full_name: string | null
}

const waitForProfileUpdate = (page: Page) =>
  page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === "/api/v1/users/me" &&
      response.request().method() === "PUT"
  )

const readOwnerProfile = async (page: Page): Promise<OwnerProfileResponse> => {
  const response = await page.request.get("/api/v1/users/me")
  expect(response.status(), "the signed-in synthetic user can read its own profile").toBe(200)
  return (await response.json()) as OwnerProfileResponse
}

const ownerAbout = (profile: OwnerProfileResponse): string => profile.profile_detail?.about ?? ""

const deleteOnlyCreatedAccount = async (
  adminPage: Page,
  email: string,
  possibleNames: string[],
  createdUserId?: string
): Promise<void> => {
  let userId = createdUserId
  if (!userId) {
    const userPages = await Promise.all(
      possibleNames.map(async (fullName) => {
        const query = new URLSearchParams({ search: fullName, limit: "200" })
        const response = await adminPage.request.get(`/api/v1/users?${query.toString()}`)
        expect(response.status(), "admin can locate the test-owned synthetic account").toBe(200)
        return (await response.json()) as AdminUserRow[]
      })
    )
    const expectedNames = new Set(possibleNames)
    const matchesById = [
      ...new Map(
        userPages
          .flat()
          .filter(
            (entry) =>
              entry.email === email && entry.full_name && expectedNames.has(entry.full_name)
          )
          .map((entry) => [entry.id, entry] as const)
      ).values(),
    ]
    expect(
      matchesById.length,
      "the generated identity must resolve to at most one account"
    ).toBeLessThanOrEqual(1)

    userId = matchesById[0]?.id
  }
  if (!userId) return

  const deletion = await adminPage.evaluate(async (userId) => {
    const csrfCookie = document.cookie
      .split(";")
      .map((part) => part.trim())
      .find((part) => part.startsWith("csrf_token="))
    if (!csrfCookie) return { status: 0, deleted: false }

    const csrfToken = decodeURIComponent(csrfCookie.slice("csrf_token=".length))
    const response = await fetch(`/api/v1/users/${encodeURIComponent(userId)}`, {
      method: "DELETE",
      credentials: "same-origin",
      headers: { "X-CSRF-Token": csrfToken },
    })
    const body = (await response.json().catch(() => null)) as { deleted?: boolean } | null
    return { status: response.status, deleted: body?.deleted === true }
  }, userId)

  expect(deletion.status, "cleanup targets only the generated synthetic account").toBe(200)
  expect(deletion.deleted).toBe(true)
}

test("profile editor cancellation and rejected oversized save preserve values before success", async ({
  page,
  browser,
  pageErrors,
}, testInfo) => {
  const liveBaseUrl = process.env.LIVE_BASE_URL
  if (!liveBaseUrl) throw new Error("LIVE_BASE_URL must be set by the live acceptance runner")

  const identity = crypto.randomUUID()
  const initialName = `Live Profile ${testInfo.project.name} ${identity}`
  const cancelledName = `${initialName} Unsaved`
  const rejectedName = `${initialName} Rejected`
  const updatedName = `${initialName} Updated`
  const email = `live-profile-${testInfo.project.name}-${identity}@university.dev`
  const about = `Synthetic profile acceptance ${identity}`
  const oversizedAbout = "x".repeat(4097)
  const password = freshPassword()
  let registrationAttempted = false

  const adminContext = await browser.newContext({
    baseURL: liveBaseUrl,
    ignoreHTTPSErrors: true,
    locale: "ru-RU",
  })
  const adminPage = await adminContext.newPage()
  let profileUpdateRequests = 0
  const profileMutationPaths: string[] = []
  page.on("request", (request) => {
    if (request.method() === "PUT" && new URL(request.url()).pathname === "/api/v1/users/me") {
      profileUpdateRequests += 1
    }
  })

  try {
    await loginAs(adminPage, "admin")
    await stubBreachedPasswordLookup(page)

    await page.goto("/register")
    await page.getByLabel("Имя", { exact: true }).fill(initialName)
    await page.getByRole("textbox", { name: "Email" }).fill(email)
    await page.getByLabel("Пароль", { exact: true }).fill(password)
    await page.getByLabel("Повторите пароль", { exact: true }).fill(password)
    await withLiveRegistrationAdmission(page, 1, async () => {
      registrationAttempted = true
      const expectedOrigin = new URL(page.url()).origin
      // The form checks the password before it posts, so the click resolves
      // first. Wait for the POST so admission records the request it caused.
      const registrationResponse = page.waitForResponse((response) => {
        const responseUrl = new URL(response.url())
        return (
          response.request().method() === "POST" &&
          responseUrl.origin === expectedOrigin &&
          responseUrl.pathname === "/api/v1/auth/register" &&
          responseUrl.search === "" &&
          responseUrl.hash === ""
        )
      })
      await Promise.all([
        page.getByRole("button", { name: "Зарегистрироваться" }).click(),
        registrationResponse,
      ])
    })
    await expect(page).toHaveURL(/\/login/u)
    await loginWith(page, email, password)

    const createdProfile = await readOwnerProfile(page)
    expect(createdProfile.email).toBe(email)
    expect(createdProfile.role).toBe("student")
    expect(createdProfile.full_name).toBe(initialName)
    const initialAbout = ownerAbout(createdProfile)
    page.on("request", (request) => {
      const method = request.method()
      const path = new URL(request.url()).pathname
      if (isProfileMutationRequest(method, path)) {
        profileMutationPaths.push(method + " " + path)
      }
    })

    await page.goto("/settings?edit=1")
    const nameField = page.getByLabel("Имя", { exact: true })
    const aboutField = page.getByLabel("О себе", { exact: true })
    await expect(nameField).toHaveValue(initialName)
    await expect(aboutField).toHaveValue(initialAbout)

    const cancelledAbout = `Unsaved profile edit ${identity}`
    await nameField.fill(cancelledName)
    await aboutField.fill(cancelledAbout)
    await page.getByRole("button", { name: "Отмена", exact: true }).click()
    await expect(page).toHaveURL(/\/settings$/u)
    await expect(page.getByRole("heading", { level: 2, name: initialName })).toBeVisible()
    expect(profileUpdateRequests).toBe(0)

    const cancelledProfile = await readOwnerProfile(page)
    expect(cancelledProfile.full_name).toBe(initialName)
    expect(ownerAbout(cancelledProfile)).toBe(initialAbout)

    await page.reload()
    const cancelledProfileAfterReload = await readOwnerProfile(page)
    expect(cancelledProfileAfterReload.full_name).toBe(initialName)
    expect(ownerAbout(cancelledProfileAfterReload)).toBe(initialAbout)
    expect(profileUpdateRequests).toBe(0)

    await page.goto("/settings?edit=1")
    await expect(nameField).toHaveValue(initialName)
    await expect(aboutField).toHaveValue(initialAbout)

    await nameField.fill(rejectedName)
    // The editor caps this field at the stored size, so typing alone cannot exceed
    // it. Lift the cap in the page so the server's own limit still rejects the save.
    await expect(aboutField).toHaveAttribute("maxlength", "4096")
    await aboutField.evaluate((element) => element.removeAttribute("maxlength"))
    await aboutField.fill(oversizedAbout)
    const rejectedSaveResponsePromise = waitForProfileUpdate(page)
    await page.getByRole("button", { name: "Сохранить", exact: true }).click()
    const rejectedSaveResponse = await rejectedSaveResponsePromise
    expect(
      rejectedSaveResponse.status(),
      "the database-bound profile field rejects a value beyond its supported size"
    ).toBeGreaterThanOrEqual(400)
    const profileFeedback = page.getByTestId("profile-save-feedback")
    try {
      await expect(profileFeedback.getByRole("alert")).toBeVisible()
    } catch (assertionError) {
      const responseBody = await rejectedSaveResponse.json().catch(() => undefined)
      const alertCount = await profileFeedback
        .getByRole("alert")
        .count()
        .catch(() => undefined)
      const saveButton = page.getByRole("button", { name: "Сохранить", exact: true })
      const saveButtonCount = await saveButton.count().catch(() => 0)
      const saveDisabled =
        saveButtonCount === 1 ? await saveButton.isDisabled().catch(() => undefined) : undefined
      let pathname: string | undefined
      try {
        pathname = new URL(page.url()).pathname
      } catch {
        // An unavailable URL is reduced to the fixed "other" route family.
      }
      try {
        reportLiveProfileSaveFailure({
          project: testInfo.project.name,
          status: rejectedSaveResponse.status(),
          body: responseBody,
          alertCount,
          saveDisabled,
          pathname,
          pageErrors,
        })
      } catch {
        // Diagnostics must never replace the original alert assertion.
      }
      throw assertionError
    }
    await expect(nameField).toHaveValue(rejectedName)
    const retainedDraft = await aboutField.inputValue()
    expect(retainedDraft.length).toBe(oversizedAbout.length)
    expect(retainedDraft === oversizedAbout).toBe(true)
    await expect(page.getByRole("button", { name: "Сохранить", exact: true })).toBeVisible()
    const rejectedProfile = await readOwnerProfile(page)
    expect(rejectedProfile.full_name).toBe(initialName)
    expect(ownerAbout(rejectedProfile)).toBe(initialAbout)
    expect(profileUpdateRequests).toBe(1)

    await nameField.fill(updatedName)
    await aboutField.fill(about)
    const saveResponse = waitForProfileUpdate(page)
    await page.getByRole("button", { name: "Сохранить", exact: true }).click()
    const savedResponse = await saveResponse
    expect(savedResponse.status(), "profile edits persist through /users/me").toBe(200)
    expect(profileUpdateRequests).toBe(2)
    expect(profileMutationPaths).toEqual(["PUT /api/v1/users/me", "PUT /api/v1/users/me"])
    await expect(page).toHaveURL(/\/settings$/u)
    await expect(page.getByRole("heading", { level: 2, name: updatedName })).toBeVisible()

    const savedProfile = await readOwnerProfile(page)
    expect(savedProfile.full_name).toBe(updatedName)
    expect(savedProfile.profile_detail?.about).toBe(about)

    await page.reload()
    await expect(page.getByRole("heading", { level: 2, name: updatedName })).toBeVisible()
    const reloadedProfile = await readOwnerProfile(page)
    expect(reloadedProfile.full_name).toBe(updatedName)
    expect(reloadedProfile.profile_detail?.about).toBe(about)

    await page.goto("/settings?edit=1")
    await expect(page.getByLabel("Имя", { exact: true })).toHaveValue(updatedName)
    await expect(page.getByLabel("О себе", { exact: true })).toHaveValue(about)
    expect(reloadedProfile.id).toMatch(/^[0-9a-f-]{36}$/iu)
  } finally {
    try {
      if (registrationAttempted) {
        await deleteOnlyCreatedAccount(adminPage, email, [
          initialName,
          cancelledName,
          rejectedName,
          updatedName,
        ])
      }
    } finally {
      await adminContext.close()
    }
  }
})

test("profile API rejects email changes outside the verified change flow", async ({
  page,
  browser,
}, testInfo) => {
  const liveBaseUrl = process.env.LIVE_BASE_URL
  if (!liveBaseUrl) throw new Error("LIVE_BASE_URL must be set by the live acceptance runner")

  const identity = crypto.randomUUID()
  const fullName = `Live Profile Email Guard ${testInfo.project.name} ${identity}`
  const email = `live-profile-email-guard-${testInfo.project.name}-${identity}@university.dev`
  const attemptedEmail = `live-profile-email-target-${testInfo.project.name}-${identity}@university.dev`
  const password = freshPassword()
  let registrationAttempted = false
  let createdUserId: string | undefined

  const adminContext = await browser.newContext({
    baseURL: liveBaseUrl,
    ignoreHTTPSErrors: true,
    locale: "ru-RU",
  })
  const adminPage = await adminContext.newPage()

  try {
    await loginAs(adminPage, "admin")
    await stubBreachedPasswordLookup(page)

    await page.goto("/register")
    await page.getByLabel("Имя", { exact: true }).fill(fullName)
    await page.getByRole("textbox", { name: "Email" }).fill(email)
    await page.getByLabel("Пароль", { exact: true }).fill(password)
    await page.getByLabel("Повторите пароль", { exact: true }).fill(password)
    await withLiveRegistrationAdmission(page, 1, async () => {
      registrationAttempted = true
      const expectedOrigin = new URL(page.url()).origin
      // The form checks the password before it posts, so the click resolves
      // first. Wait for the POST so admission records the request it caused.
      const registrationResponse = page.waitForResponse((response) => {
        const responseUrl = new URL(response.url())
        return (
          response.request().method() === "POST" &&
          responseUrl.origin === expectedOrigin &&
          responseUrl.pathname === "/api/v1/auth/register" &&
          responseUrl.search === "" &&
          responseUrl.hash === ""
        )
      })
      await Promise.all([
        page.getByRole("button", { name: "Зарегистрироваться" }).click(),
        registrationResponse,
      ])
    })
    await expect(page).toHaveURL(/\/login$/u)
    await loginWith(page, email, password)

    const profileBeforeAttempt = await readOwnerProfile(page)
    expect(profileBeforeAttempt.email).toBe(email)
    expect(profileBeforeAttempt.pending_email).toBeNull()
    expect(profileBeforeAttempt.role).toBe("student")
    expect(profileBeforeAttempt.id).toMatch(/^[0-9a-f-]{36}$/iu)
    createdUserId = profileBeforeAttempt.id

    const attemptedStatus = await page.evaluate(async (candidateEmail) => {
      const csrfCookie = document.cookie
        .split(";")
        .map((part) => part.trim())
        .find((part) => part.startsWith("csrf_token="))
      if (!csrfCookie) return 0

      const csrfToken = decodeURIComponent(csrfCookie.slice("csrf_token=".length))
      const response = await fetch("/api/v1/users/me", {
        method: "PUT",
        credentials: "same-origin",
        headers: {
          "Content-Type": "application/json",
          "X-CSRF-Token": csrfToken,
        },
        body: JSON.stringify({ email: candidateEmail }),
      })
      return response.status
    }, attemptedEmail)

    expect(
      attemptedStatus,
      "a valid-CSRF profile request cannot bypass the dedicated email-confirmation endpoint"
    ).toBe(422)

    const profileAfterAttempt = await readOwnerProfile(page)
    expect(profileAfterAttempt.email).toBe(profileBeforeAttempt.email)
    expect(profileAfterAttempt.pending_email).toBe(profileBeforeAttempt.pending_email)
  } finally {
    try {
      if (registrationAttempted) {
        await deleteOnlyCreatedAccount(adminPage, email, [fullName], createdUserId)
      }
    } finally {
      await adminContext.close()
    }
  }
})

// («оптимизировать перерисовку… при обновлении данных»). The traceability gap asks
// to "confirm the absence of a full-page refetch in a live run" (1440, RU, light). The
// save must reuse the PUT response: no document request, no profile GET, and the same
// shell, page and tab panel nodes before and after it.
type ProfileRenderProbeWindow = Window & {
  __ueProfileRenderProbe?: Record<"navbar" | "main" | "settings" | "panel", Element | null>
}

test("profile save updates Settings in place without a page reload or profile refetch", async ({
  page,
  browser,
}, testInfo) => {
  const liveBaseUrl = process.env.LIVE_BASE_URL
  if (!liveBaseUrl) throw new Error("LIVE_BASE_URL must be set by the live acceptance runner")

  const identity = crypto.randomUUID()
  const initialName = `Live Profile Render ${testInfo.project.name} ${identity}`
  const updatedName = `${initialName} Updated`
  const email = `live-profile-render-${testInfo.project.name}-${identity}@university.dev`
  const password = freshPassword()
  let registrationAttempted = false
  let createdUserId: string | undefined

  const adminContext = await browser.newContext({
    baseURL: liveBaseUrl,
    ignoreHTTPSErrors: true,
    locale: "ru-RU",
  })
  const adminPage = await adminContext.newPage()

  try {
    await loginAs(adminPage, "admin")
    await stubBreachedPasswordLookup(page)
    await page.emulateMedia({ colorScheme: "light" })

    await page.goto("/register")
    await page.getByLabel("Имя", { exact: true }).fill(initialName)
    await page.getByRole("textbox", { name: "Email" }).fill(email)
    await page.getByLabel("Пароль", { exact: true }).fill(password)
    await page.getByLabel("Повторите пароль", { exact: true }).fill(password)
    await withLiveRegistrationAdmission(page, 1, async () => {
      registrationAttempted = true
      const expectedOrigin = new URL(page.url()).origin
      // The form checks the password before it posts, so the click resolves
      // first. Wait for the POST so admission records the request it caused.
      const registrationResponse = page.waitForResponse((response) => {
        const responseUrl = new URL(response.url())
        return (
          response.request().method() === "POST" &&
          responseUrl.origin === expectedOrigin &&
          responseUrl.pathname === "/api/v1/auth/register" &&
          responseUrl.search === "" &&
          responseUrl.hash === ""
        )
      })
      await Promise.all([
        page.getByRole("button", { name: "Зарегистрироваться" }).click(),
        registrationResponse,
      ])
    })
    await expect(page).toHaveURL(/\/login$/u)
    await loginWith(page, email, password)

    const createdProfile = await readOwnerProfile(page)
    expect(createdProfile.email).toBe(email)
    expect(createdProfile.role).toBe("student")
    expect(createdProfile.full_name).toBe(initialName)
    createdUserId = createdProfile.id

    await page.goto("/settings?edit=1")
    await page.waitForFunction(() => window.__APP_HYDRATED === true)
    await expect(page.locator("html")).toHaveAttribute("lang", "ru")
    await expect(page.locator("html")).toHaveAttribute("data-color-scheme", "light")
    const nameField = page.getByLabel("Имя", { exact: true })
    await expect(nameField).toHaveValue(initialName)

    // Element references survive only while this document and these nodes live; a reload
    // drops the probe and a remount replaces the nodes.
    const probeInstalled = await page.evaluate(() => {
      const probe = {
        navbar: document.querySelector("nav.vt-navbar"),
        main: document.querySelector("#main-content"),
        settings: document.querySelector('[data-testid="settings-root"]'),
        panel: document.querySelector('[role="tabpanel"]'),
      }
      ;(window as ProfileRenderProbeWindow).__ueProfileRenderProbe = probe
      return Object.values(probe).every((element) => element !== null)
    })
    expect(probeInstalled, "the Settings shell nodes exist before the save").toBe(true)

    const documentRequests: string[] = []
    const profileReads: string[] = []
    const profileMutations: string[] = []
    page.on("request", (request) => {
      const path = new URL(request.url()).pathname
      if (request.isNavigationRequest() && request.frame() === page.mainFrame()) {
        documentRequests.push(path)
      }
      if (request.method() === "GET" && path === "/api/v1/users/me") {
        profileReads.push(path)
      }
      if (isProfileMutationRequest(request.method(), path)) {
        profileMutations.push(request.method() + " " + path)
      }
    })

    await nameField.fill(updatedName)
    const saveResponse = waitForProfileUpdate(page)
    await page.getByRole("button", { name: "Сохранить", exact: true }).click()
    expect((await saveResponse).status(), "profile edits persist through /users/me").toBe(200)
    await expect(page).toHaveURL(/\/settings$/u)
    await expect(page.getByRole("heading", { level: 2, name: updatedName })).toBeVisible()
    await page.evaluate(
      () =>
        new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
        )
    )

    const retainedNodes = await page.evaluate(() => {
      const probe = (window as ProfileRenderProbeWindow).__ueProfileRenderProbe
      if (!probe) return null
      return {
        navbar: probe.navbar?.isConnected === true,
        main: probe.main?.isConnected === true,
        settings: probe.settings?.isConnected === true,
        panel: probe.panel?.isConnected === true,
      }
    })
    expect(retainedNodes, "the save keeps the same document").not.toBeNull()
    expect(retainedNodes, "the save keeps the shell, page and panel mounted").toEqual({
      navbar: true,
      main: true,
      settings: true,
      panel: true,
    })
    expect(documentRequests, "the save makes no document request").toEqual([])
    expect(profileReads, "the save reuses the PUT response instead of a profile GET").toEqual([])
    expect(profileMutations).toEqual(["PUT /api/v1/users/me"])

    const savedProfile = await readOwnerProfile(page)
    expect(savedProfile.full_name).toBe(updatedName)

    await test.step("Settings Account 720x450 reflow and 44x44 touch targets in RU and EN", () =>
      verifySettingsAccountReflowAt720x450(page, liveBaseUrl))
  } finally {
    try {
      if (registrationAttempted) {
        await deleteOnlyCreatedAccount(adminPage, email, [initialName, updatedName], createdUserId)
      }
    } finally {
      await adminContext.close()
    }
  }
})

// Keep helpers below the live declarations: their line numbers identify diagnostic evidence.
async function verifySettingsAccountReflowAt720x450(
  page: Page,
  liveBaseUrl: string
): Promise<void> {
  const previousViewport = page.viewportSize()
  try {
    await page.setViewportSize({ width: 720, height: 450 })
    for (const locale of ["ru", "en"] as const) {
      await page.context().addCookies([{ name: "ue:language", value: locale, url: liveBaseUrl }])
      await page.evaluate((lang) => {
        localStorage.setItem("ue:language", lang)
      }, locale)
      await page.goto("/settings?tab=account")
      await page.waitForFunction(() => window.__APP_HYDRATED === true)
      await expect(page.locator("html")).toHaveAttribute("lang", locale)
      const root = page.locator('[data-testid="settings-root"]')
      await expect(root).toBeVisible()

      const metrics = await page.evaluate(() => {
        const overflowPx = Math.max(
          0,
          Math.round(document.documentElement.scrollWidth - window.innerWidth)
        )
        const settingsRoot = document.querySelector('[data-testid="settings-root"]')
        const smallTargets: Array<{ tag: string; text: string; width: number; height: number }> = []
        if (settingsRoot) {
          const interactive = settingsRoot.querySelectorAll<HTMLElement>(
            'button, a[href], input:not([type="hidden"]), select, textarea, [role="tab"]'
          )
          for (const element of interactive) {
            const style = getComputedStyle(element)
            if (style.display === "none" || style.visibility === "hidden") continue
            const rect = element.getBoundingClientRect()
            if (rect.width === 0 || rect.height === 0) continue
            if (rect.width < 44 || rect.height < 44) {
              smallTargets.push({
                tag: element.tagName.toLowerCase(),
                text: (
                  element.getAttribute("aria-label") ||
                  element.textContent ||
                  element.id ||
                  ""
                )
                  .trim()
                  .slice(0, 40),
                width: Math.round(rect.width),
                height: Math.round(rect.height),
              })
            }
          }
        }
        return { overflowPx, smallTargets }
      })

      expect(
        metrics.overflowPx,
        `/settings?tab=account (${locale}) must not overflow horizontally at 720x450`
      ).toBeLessThanOrEqual(1)
      expect(
        metrics.smallTargets,
        `/settings?tab=account (${locale}) interactive targets must meet 44x44px at 720x450`
      ).toEqual([])
    }
  } finally {
    await page.context().addCookies([{ name: "ue:language", value: "ru", url: liveBaseUrl }])
    if (previousViewport) {
      await page.setViewportSize(previousViewport)
    }
  }
}
