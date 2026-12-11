import { Page, Request, Response } from "@playwright/test"
import {
  withLiveRegistrationAdmission,
  expect,
  freshPassword,
  loginAs,
  loginWith,
  stubBreachedPasswordLookup,
  test,
} from "./fixtures"
import {
  reportAuthHttpStatus,
  reportAuthRegistrationFailure,
  reportAuthUiFailure,
} from "./auth-notification-diagnostic"

interface OwnerProfileResponse {
  id: string
  email: string
  full_name: string | null
}

interface AdminUserRow {
  id: string
  email: string
  full_name: string | null
}

const diagnosticProject = (projectName: string): "desktop" | "mobile" =>
  projectName.toLowerCase().includes("mobile") ? "mobile" : "desktop"

async function readFailureDetail(response: { json(): Promise<unknown> }): Promise<unknown> {
  try {
    const body = await response.json()
    return body && typeof body === "object" && "detail" in body
      ? (body as { detail?: unknown }).detail
      : undefined
  } catch {
    return undefined
  }
}

async function inspectAlertState(page: Page) {
  const alerts = page.getByRole("alert")
  const rawCount = await alerts.count().catch(() => 0)
  let visible = false
  for (let index = 0; index < Math.min(rawCount, 8); index += 1) {
    if (
      await alerts
        .nth(index)
        .isVisible()
        .catch(() => false)
    )
      visible = true
  }
  return { count: Math.min(rawCount, 8), capped: rawCount > 8, visible }
}

const waitForPasswordChange = (page: Page) =>
  page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === "/api/v1/users/me/password" &&
      response.request().method() === "POST"
  )

const readOwnerProfile = async (page: Page): Promise<OwnerProfileResponse> => {
  const response = await page.request.get("/api/v1/users/me")
  expect(response.status(), "the signed-in synthetic user can read its own profile").toBe(200)
  return (await response.json()) as OwnerProfileResponse
}

const expectOwnedProfileIdentityReady = async (page: Page, fullName: string, isMobile: boolean) => {
  // Phone and desktop headers share one account menu trigger; its avatar names the owner.
  const profileAction = page.getByRole("button", { name: "Меню аккаунта", exact: true })
  await expect(profileAction).toHaveCount(1)
  await expect(profileAction).toBeVisible()
  await expect(profileAction).toBeEnabled()
  await expect(profileAction).toHaveAttribute("aria-haspopup", "menu")
  await expect(profileAction.locator("img")).toHaveAttribute(
    "alt",
    `Аватар пользователя ${fullName}`
  )
  if (isMobile) return

  // Desktop no longer repeats the name or a settings gear in the header row.
  await expect(page.locator("nav.vt-navbar .navbar-user-name")).toHaveCount(0)
  await expect(page.locator("nav.vt-navbar #navbar-settings-btn")).toHaveCount(0)
  await expect(profileAction).toHaveAttribute("id", "navbar-account-btn")
  await expect(profileAction).toHaveAttribute("aria-expanded", "false")
  await expect(page.locator("#navbar-account-menu")).toHaveCount(0)
  await expect(profileAction.locator("img")).toBeVisible()
}

const openPasswordSection = async (page: Page) => {
  const section = page.getByRole("button", { name: /Пароль/u })
  await expect(section).toBeVisible()
  if ((await section.getAttribute("aria-expanded")) !== "true") await section.click()
  await expect(section).toHaveAttribute("aria-expanded", "true")
  // The form lives in the region the disclosure button controls (aria-controls).
  return section.locator("xpath=id(@aria-controls)")
}

const deleteOnlyCreatedAccount = async (
  adminPage: Page,
  email: string,
  fullName: string
): Promise<void> => {
  const query = new URLSearchParams({ search: fullName, limit: "200" })
  const response = await adminPage.request.get(`/api/v1/users?${query.toString()}`)
  expect(response.status(), "admin can locate the test-owned synthetic account").toBe(200)

  const users = (await response.json()) as AdminUserRow[]
  const matches = users.filter((entry) => entry.email === email && entry.full_name === fullName)
  expect(
    matches.length,
    "the generated identity must resolve to at most one account"
  ).toBeLessThanOrEqual(1)

  const [match] = matches
  if (!match) return

  const deletion = await adminPage.evaluate(async (userId) => {
    const csrfCookie = document.cookie
      .split(";")
      .map((part) => part.trim())
      .find((part) => part.startsWith("csrf_token="))
    if (!csrfCookie) return { status: 0, deleted: false }

    const csrfToken = decodeURIComponent(csrfCookie.slice("csrf_token=".length))
    const result = await fetch(`/api/v1/users/${encodeURIComponent(userId)}`, {
      method: "DELETE",
      credentials: "same-origin",
      headers: { "X-CSRF-Token": csrfToken },
    })
    const body = (await result.json().catch(() => null)) as { deleted?: boolean } | null
    return { status: result.status, deleted: body?.deleted === true }
  }, match.id)
  expect(deletion.status, "cleanup uses the CSRF-protected admin endpoint").toBe(200)
  expect(deletion.deleted, "cleanup deletes only the exact generated account id").toBe(true)
}

test("password settings reject a wrong current password and persist a corrected change", async ({
  page,
  browser,
}, testInfo) => {
  const liveBaseUrl = process.env.LIVE_BASE_URL
  if (!liveBaseUrl) throw new Error("LIVE_BASE_URL must be set by the live acceptance runner")

  const identity = crypto.randomUUID()
  const email = `live-password-settings-${testInfo.project.name}-${identity}@university.dev`
  const fullName = `Live Password Settings ${testInfo.project.name} ${identity}`
  const currentPassword = freshPassword()
  const incorrectCurrentPassword = `${currentPassword}-incorrect`
  const updatedPassword = freshPassword()
  let registrationAttempted = false
  let registrationCompleted = false
  let registrationFormValid = false
  let registrationSubmitEnabled = false
  let registrationRequestObserved = false
  let registrationStatus: number | null = null
  let registrationPhase: "before-submit" | "response-wait" | "response-received" | "navigation" =
    "before-submit"
  const isRegistrationRequest = (request: Request) =>
    request.method() === "POST" && new URL(request.url()).pathname.endsWith("/auth/register")
  const observeRegistrationRequest = (request: Request) => {
    if (isRegistrationRequest(request)) registrationRequestObserved = true
  }
  const observeRegistrationResponse = (response: Response) => {
    if (!isRegistrationRequest(response.request())) return
    registrationRequestObserved = true
    registrationStatus = response.status()
    registrationPhase = "response-received"
  }

  const adminContext = await browser.newContext({
    baseURL: liveBaseUrl,
    ignoreHTTPSErrors: true,
    locale: "ru-RU",
  })
  const adminPage = await adminContext.newPage()
  let passwordChangeRequests = 0
  let pageErrorOccurred = false
  page.on("pageerror", () => {
    pageErrorOccurred = true
  })
  page.on("request", (request) => {
    if (
      request.method() === "POST" &&
      new URL(request.url()).pathname === "/api/v1/users/me/password"
    ) {
      passwordChangeRequests += 1
    }
  })

  try {
    page.on("request", observeRegistrationRequest)
    page.on("response", observeRegistrationResponse)
    await loginAs(adminPage, "admin")
    await stubBreachedPasswordLookup(page)

    await page.goto("/register")
    await page.getByLabel("Имя", { exact: true }).fill(fullName)
    await page.getByRole("textbox", { name: "Email" }).fill(email)
    await page.getByLabel("Пароль", { exact: true }).fill(currentPassword)
    await page.getByLabel("Повторите пароль", { exact: true }).fill(currentPassword)
    const registerButton = page.getByRole("button", { name: "Зарегистрироваться" })
    registrationFormValid = await page
      .locator("form")
      .first()
      .evaluate((form) => form.matches(":valid"))
    registrationSubmitEnabled = await registerButton.isEnabled()
    const registered = await withLiveRegistrationAdmission(page, 1, async () => {
      registrationAttempted = true
      registrationPhase = "response-wait"
      const registrationResponsePromise = page.waitForResponse(
        (response) =>
          response.request().method() === "POST" &&
          new URL(response.url()).pathname.endsWith("/auth/register")
      )
      const [registrationClick, registrationResponse] = await Promise.allSettled([
        registerButton.click(),
        registrationResponsePromise,
      ])
      if (registrationClick.status === "rejected") throw registrationClick.reason
      if (registrationResponse.status === "rejected") throw registrationResponse.reason
      return registrationResponse.value
    })
    registrationStatus = registered.status()
    registrationRequestObserved = true
    registrationPhase = "response-received"
    reportAuthHttpStatus(
      diagnosticProject(testInfo.project.name),
      "password_settings_register",
      registered.status()
    )
    expect(registered.ok()).toBe(true)
    registrationPhase = "navigation"
    await expect(page).toHaveURL(/\/login$/u)
    registrationCompleted = true
    await loginWith(page, email, currentPassword)

    const createdProfile = await readOwnerProfile(page)
    expect(createdProfile.email).toBe(email)
    expect(createdProfile.full_name).toBe(fullName)

    await page.goto("/settings?tab=2")
    await expectOwnedProfileIdentityReady(
      page,
      fullName,
      testInfo.project.name.toLowerCase().includes("mobile")
    )
    const passwordSection = await openPasswordSection(page)
    const currentPasswordField = passwordSection.getByLabel("Текущий пароль", { exact: true })
    const newPasswordField = passwordSection.getByLabel("Новый пароль", { exact: true })
    const confirmPasswordField = passwordSection.getByLabel("Повторите новый пароль", {
      exact: true,
    })
    const updatePasswordButton = page.getByRole("button", { name: "Обновить пароль", exact: true })

    await currentPasswordField.fill(incorrectCurrentPassword)
    await newPasswordField.fill(updatedPassword)
    await confirmPasswordField.fill(updatedPassword)
    await expect(updatePasswordButton).toBeVisible()
    await expect(updatePasswordButton).toBeEnabled()
    const failedResponseWait = waitForPasswordChange(page)
    await updatePasswordButton.click()
    const failedResponse = await failedResponseWait
    reportAuthHttpStatus(
      diagnosticProject(testInfo.project.name),
      "password_change_invalid",
      failedResponse.status()
    )
    expect(failedResponse.status(), "the server rejects an incorrect current password").toBe(400)
    try {
      await expect(currentPasswordField).toHaveAttribute("aria-invalid", "true")
      await expect
        .poll(
          () =>
            currentPasswordField.evaluate((input, expectedText) => {
              const describedIds = (input.getAttribute("aria-describedby") ?? "")
                .split(/\s+/u)
                .filter(Boolean)
              return describedIds.some((id) => {
                const helper = document.getElementById(id)
                if (!helper || helper.getAttribute("role") !== "alert") return false
                const bounds = helper.getBoundingClientRect()
                const visibility = window.getComputedStyle(helper).visibility
                return (
                  helper.textContent?.includes(expectedText) === true &&
                  bounds.width > 0 &&
                  bounds.height > 0 &&
                  visibility !== "hidden" &&
                  visibility !== "collapse"
                )
              })
            }, "Текущий пароль указан неверно"),
          { message: "the current-password field links to its invalid-password alert" }
        )
        .toBe(true)
    } catch (error) {
      try {
        const alertState = await inspectAlertState(page)
        const currentFieldInvalid =
          (await currentPasswordField.getAttribute("aria-invalid").catch(() => null)) === "true"
        reportAuthUiFailure({
          project: diagnosticProject(testInfo.project.name),
          scenario: "password_current_invalid",
          status: failedResponse.status(),
          detail: await readFailureDetail(failedResponse),
          alertCount: alertState.count,
          alertCountCapped: alertState.capped,
          alertVisible: alertState.visible,
          currentFieldInvalid,
          loginChallenge: null,
          pageError: pageErrorOccurred,
        })
      } catch {
        // Telemetry is best-effort; retain the original assertion failure.
      }
      throw error
    }
    expect(passwordChangeRequests).toBe(1)

    await page.reload()
    await expectOwnedProfileIdentityReady(
      page,
      fullName,
      testInfo.project.name.toLowerCase().includes("mobile")
    )
    const stillSignedInProfile = await readOwnerProfile(page)
    expect(stillSignedInProfile.email).toBe(email)
    await openPasswordSection(page)
    const reloadedPasswordInputValues = await Promise.all([
      currentPasswordField.inputValue(),
      newPasswordField.inputValue(),
      confirmPasswordField.inputValue(),
    ])
    const passwordInputsAreCleared = reloadedPasswordInputValues.every((value) => value === "")
    // The application keeps an empty global assertive live region mounted.
    // Only password-section alerts represent errors in this reset form.
    const passwordErrorIsCleared = (await passwordSection.getByRole("alert").count()) === 0
    const currentPasswordErrorIsCleared = await currentPasswordField.evaluate((input) => {
      const describedIds = (input.getAttribute("aria-describedby") ?? "")
        .split(/\s+/u)
        .filter(Boolean)
      return describedIds.every(
        (id) => document.getElementById(id)?.getAttribute("role") !== "alert"
      )
    })
    const passwordFormRestoredAfterReload =
      passwordInputsAreCleared &&
      passwordErrorIsCleared &&
      currentPasswordErrorIsCleared &&
      (await currentPasswordField.getAttribute("aria-invalid")) !== "true"
    expect(
      passwordFormRestoredAfterReload,
      "reload restores the original empty password form after server rejection without revealing field values"
    ).toBe(true)

    const verificationContext = await browser.newContext({
      baseURL: liveBaseUrl,
      ignoreHTTPSErrors: true,
      locale: "ru-RU",
    })
    try {
      const verificationPage = await verificationContext.newPage()
      await loginWith(verificationPage, email, currentPassword)
    } finally {
      await verificationContext.close()
    }

    await page.goto("/settings?tab=2")
    await expectOwnedProfileIdentityReady(
      page,
      fullName,
      testInfo.project.name.toLowerCase().includes("mobile")
    )
    // The email-change form also labels a field "Текущий пароль", so every
    // password field is resolved inside the password section only.
    const correctedPasswordSection = await openPasswordSection(page)
    await correctedPasswordSection
      .getByLabel("Текущий пароль", { exact: true })
      .fill(currentPassword)
    await correctedPasswordSection.getByLabel("Новый пароль", { exact: true }).fill(updatedPassword)
    await correctedPasswordSection
      .getByLabel("Повторите новый пароль", { exact: true })
      .fill(updatedPassword)
    await expect(updatePasswordButton).toBeVisible()
    await expect(updatePasswordButton).toBeEnabled()
    const savedResponseWait = waitForPasswordChange(page)
    await updatePasswordButton.click()
    const savedResponse = await savedResponseWait
    reportAuthHttpStatus(
      diagnosticProject(testInfo.project.name),
      "password_change_save",
      savedResponse.status()
    )
    expect(savedResponse.status(), "a corrected password change is saved by the real API").toBe(200)
    expect(passwordChangeRequests).toBe(2)

    await page.reload()
    const reloadedProfile = await readOwnerProfile(page)
    expect(reloadedProfile.email).toBe(email)

    const updatedContext = await browser.newContext({
      baseURL: liveBaseUrl,
      ignoreHTTPSErrors: true,
      locale: "ru-RU",
    })
    try {
      const updatedPage = await updatedContext.newPage()
      await loginWith(updatedPage, email, updatedPassword)
    } finally {
      await updatedContext.close()
    }

    expect(createdProfile.id).toMatch(/^[0-9a-f-]{36}$/iu)
  } catch (error) {
    if (registrationAttempted && !registrationCompleted) {
      reportAuthRegistrationFailure(diagnosticProject(testInfo.project.name), "password-settings", {
        phase: registrationPhase,
        formValid: registrationFormValid,
        submitEnabled: registrationSubmitEnabled,
        requestObserved: registrationRequestObserved,
        status: registrationStatus,
      })
    }
    throw error
  } finally {
    page.off("request", observeRegistrationRequest)
    page.off("response", observeRegistrationResponse)
    try {
      if (registrationAttempted) await deleteOnlyCreatedAccount(adminPage, email, fullName)
    } finally {
      await adminContext.close()
    }
  }
})
