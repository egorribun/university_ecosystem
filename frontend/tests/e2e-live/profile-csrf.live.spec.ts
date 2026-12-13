import { Page, type Response } from "@playwright/test"
import { clickWithExpiredCsrf } from "./profile-csrf-click-expiry"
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
  full_name: string | null
}
interface AdminUserRow {
  id: string
  email: string
  full_name: string | null
}

const waitForProfileUpdate = (page: Page, signal: AbortSignal) =>
  page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === "/api/v1/users/me" &&
      response.request().method() === "PUT",
    { signal }
  )
const waitForCsrfCookieBootstrap = (page: Page, signal: AbortSignal) =>
  page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === "/api/v1/auth/csrf-cookie" &&
      response.request().method() === "GET",
    { signal }
  )

const readOwnerProfile = async (page: Page): Promise<OwnerProfileResponse> => {
  const response = await page.request.get("/api/v1/users/me")
  expect(response.status(), "the signed-in synthetic user can read its own profile").toBe(200)
  return (await response.json()) as OwnerProfileResponse
}

const deleteOnlyCreatedAccount = async (
  adminPage: Page,
  email: string,
  possibleNames: string[]
): Promise<void> => {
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
          (entry) => entry.email === email && entry.full_name && expectedNames.has(entry.full_name)
        )
        .map((entry) => [entry.id, entry] as const)
    ).values(),
  ]
  expect(
    matchesById.length,
    "the generated identity resolves to at most one account"
  ).toBeLessThanOrEqual(1)

  const [match] = matchesById
  if (!match) return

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
  }, match.id)

  expect(deletion.status, "cleanup deletes only the exact generated user id").toBe(200)
  expect(deletion.deleted).toBe(true)
}

test.use({ trace: "off", screenshot: "off" })
test("authenticated profile update rejects missing and invalid CSRF proof", async ({
  page,
  browser,
}, testInfo) => {
  const liveBaseUrl = process.env.LIVE_BASE_URL
  if (!liveBaseUrl) throw new Error("LIVE_BASE_URL must be set by the live acceptance runner")

  const identity = crypto.randomUUID()
  const initialName = `Live CSRF Profile ${testInfo.project.name} ${identity}`
  const missingHeaderName = `${initialName} Missing Header`
  const invalidProofName = `${initialName} Invalid Proof`
  const acceptedName = `${initialName} Accepted`
  const email = `live-profile-csrf-${testInfo.project.name}-${identity}@university.dev`
  const password = freshPassword()
  let registrationAttempted = false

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

    const ownerProfile = await readOwnerProfile(page)
    expect(ownerProfile.email).toBe(email)
    expect(ownerProfile.full_name).toBe(initialName)

    const cookieNames = (await page.context().cookies()).map((cookie) => cookie.name)
    expect(cookieNames).toContain("access_token_v2")
    expect(cookieNames).toContain("csrf_token")

    const missingCsrfStatus = await page.evaluate(async (candidateName) => {
      const response = await fetch("/api/v1/users/me", {
        method: "PUT",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ full_name: candidateName }),
      })
      return response.status
    }, missingHeaderName)
    expect(missingCsrfStatus, "missing CSRF header is rejected").toBe(403)
    expect((await readOwnerProfile(page)).full_name).toBe(initialName)

    // The app shell's background GETs carry the forged cookie and are answered with a
    // freshly signed replacement. Run the attempt on a same-origin document with no app,
    // so only the rejected request can touch the cookie.
    await page.goto("/api/v1/auth/csrf-cookie")
    const invalidCsrfAttempt = await page.evaluate(async (candidateName) => {
      const csrfCookie = document.cookie
        .split(";")
        .map((part) => part.trim())
        .find((part) => part.startsWith("csrf_token="))
      if (!csrfCookie) {
        return { status: 0, cookiePresent: false, proofMatchesCookie: false }
      }

      const csrfToken = decodeURIComponent(csrfCookie.slice("csrf_token=".length))
      const forgedToken = `${csrfToken}.invalid`
      const secureAttribute = location.protocol === "https:" ? "; Secure" : ""
      document.cookie = `csrf_token=${encodeURIComponent(forgedToken)}; Path=/; SameSite=Lax${secureAttribute}`
      const installedCookie = document.cookie
        .split(";")
        .map((part) => part.trim())
        .find((part) => part.startsWith("csrf_token="))
      const installedToken = installedCookie
        ? decodeURIComponent(installedCookie.slice("csrf_token=".length))
        : null
      const response = await fetch("/api/v1/users/me", {
        method: "PUT",
        credentials: "same-origin",
        headers: {
          "Content-Type": "application/json",
          "X-CSRF-Token": forgedToken,
        },
        body: JSON.stringify({ full_name: candidateName }),
      })
      // Capture the first 403's cookie before cleanup so a response replacement is observable.
      const cookieAfterInvalidProofResponse = document.cookie
        .split(";")
        .map((part) => part.trim())
        .find((part) => part.startsWith("csrf_token="))
      document.cookie = `csrf_token=; Max-Age=0; Path=/; SameSite=Lax${secureAttribute}`
      const cookieAfterDeletion = document.cookie
        .split(";")
        .map((part) => part.trim())
        .find((part) => part.startsWith("csrf_token="))
      const missingCookieAbsent = cookieAfterDeletion === undefined
      const missingCookieResponse = await fetch("/api/v1/users/me", {
        method: "PUT",
        credentials: "same-origin",
        headers: {
          "Content-Type": "application/json",
          "X-CSRF-Token": csrfToken,
        },
        body: JSON.stringify({ full_name: candidateName }),
      })
      const cookieAfterRejectedRequest = document.cookie
        .split(";")
        .map((part) => part.trim())
        .find((part) => part.startsWith("csrf_token="))
      document.cookie = `csrf_token=; Max-Age=0; Path=/; SameSite=Lax${secureAttribute}`
      return {
        status: response.status,
        cookiePresent: installedToken !== null,
        proofMatchesCookie: installedToken === forgedToken,
        invalidProofCookiePresentAfterRejectedRequest:
          cookieAfterInvalidProofResponse !== undefined,
        invalidProofCookieMatchesSubmittedProof:
          cookieAfterInvalidProofResponse !== undefined &&
          decodeURIComponent(cookieAfterInvalidProofResponse.slice("csrf_token=".length)) ===
            forgedToken,
        missingCookieStatus: missingCookieResponse.status,
        missingCookieAbsent,
        cookieClearedAfterRejectedRequest: cookieAfterRejectedRequest === undefined,
      }
    }, invalidProofName)
    expect(invalidCsrfAttempt.cookiePresent, "forged proof is installed as a real cookie").toBe(
      true
    )
    expect(
      invalidCsrfAttempt.proofMatchesCookie,
      "forged cookie and header match so the server must validate the signature"
    ).toBe(true)
    expect(invalidCsrfAttempt.status, "invalid signed CSRF proof is rejected").toBe(403)
    expect(
      invalidCsrfAttempt.invalidProofCookieMatchesSubmittedProof,
      "the invalid-proof response does not replace the submitted CSRF cookie before cleanup"
    ).toBe(true)
    expect(
      invalidCsrfAttempt.missingCookieAbsent,
      "the second same-origin mutation is sent after removing the CSRF cookie"
    ).toBe(true)
    expect(
      invalidCsrfAttempt.missingCookieStatus,
      "a valid header without its CSRF cookie is rejected"
    ).toBe(403)
    expect(
      invalidCsrfAttempt.cookieClearedAfterRejectedRequest,
      "the rejection response does not leave a generated CSRF cookie for later UI recovery"
    ).toBe(true)
    expect((await readOwnerProfile(page)).full_name).toBe(initialName)

    // Ordering contract: (1) the signed-in profile refresh settles and seeds the editor,
    // (2) the draft is typed, (3) the CSRF cookie is removed, (4) the CSRF bootstrap is
    // registered and observed before the save, (5) the PUT carries the proof and the
    // edited name. A safe background response can restore the cookie after the first
    // removal, so expire it again in the capture phase of the actual save click.
    const profileSettled = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === "/api/v1/users/me" &&
        response.request().method() === "GET" &&
        response.status() === 200
    )
    await page.goto("/settings?edit=1")
    await profileSettled
    const nameInput = page.getByLabel("Имя", { exact: true })
    await expect(nameInput).toHaveValue(initialName)

    const requestOrder: string[] = []
    const recordOrder = (response: Response) => {
      const pathname = new URL(response.url()).pathname
      if (pathname === "/api/v1/auth/csrf-cookie") requestOrder.push("csrf-cookie")
      if (pathname === "/api/v1/users/me" && response.request().method() === "PUT") {
        requestOrder.push("save")
      }
    }
    page.on("response", recordOrder)
    try {
      await nameInput.fill(acceptedName)
      await page.context().clearCookies({ name: "csrf_token" })
      const cookiesAfterExpiry = (await page.context().cookies()).map((cookie) => cookie.name)
      expect(
        cookiesAfterExpiry,
        "only the CSRF cookie is removed before UI recovery"
      ).not.toContain("csrf_token")
      expect(cookiesAfterExpiry, "the authenticated session remains available").toContain(
        "access_token_v2"
      )
      const waitAbort = new AbortController()
      const [csrfBootstrapResponse, saveResponse] = await Promise.all([
        waitForCsrfCookieBootstrap(page, waitAbort.signal),
        waitForProfileUpdate(page, waitAbort.signal),
        clickWithExpiredCsrf(page, () =>
          page.getByRole("button", { name: "Сохранить", exact: true }).click()
        ),
      ]).finally(() => waitAbort.abort())
      expect(
        csrfBootstrapResponse.status(),
        "the UI reacquires the CSRF cookie before saving"
      ).toBe(200)
      expect(requestOrder, "the CSRF bootstrap completes before the profile save").toEqual([
        "csrf-cookie",
        "save",
      ])
      const saveRequest = saveResponse.request()
      expect(saveRequest.postDataJSON(), "the save submits the edited name").toMatchObject({
        full_name: acceptedName,
      })
      expect(
        saveRequest.headers()["x-csrf-token"],
        "the save carries the CSRF proof for the reacquired cookie"
      ).toBeTruthy()
      expect(saveResponse.status(), "the normal same-origin UI mutation succeeds").toBe(200)
    } finally {
      page.off("response", recordOrder)
    }
    expect((await page.context().cookies()).map((cookie) => cookie.name)).toContain("csrf_token")
    await expect(page).toHaveURL(/\/settings$/u)
    await expect(page.getByRole("heading", { level: 2, name: acceptedName })).toBeVisible()

    expect((await readOwnerProfile(page)).full_name).toBe(acceptedName)
    await page.reload()
    await expect(page.getByRole("heading", { level: 2, name: acceptedName })).toBeVisible()
    expect((await readOwnerProfile(page)).full_name).toBe(acceptedName)
  } finally {
    try {
      if (registrationAttempted) {
        await deleteOnlyCreatedAccount(adminPage, email, [
          initialName,
          missingHeaderName,
          invalidProofName,
          acceptedName,
        ])
      }
    } finally {
      await adminContext.close()
    }
  }
})
