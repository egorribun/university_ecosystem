import { randomUUID } from "node:crypto"
import type { APIResponse, Page, Response } from "@playwright/test"
import ruAuth from "../../src/i18n/locales/ru/auth.json" with { type: "json" }
import { expect, freshPassword, submitLogin, test, waitForLiveRateLimitRetry } from "./fixtures"
import {
  classifyLoginBudgetStatus,
  expectedRemainingAfterWindow,
  liveLoginRateLimitRule,
  loginRateLimitMessage,
  maxAttemptsUntilRateLimited,
  rateLimitLimitHeaderMatchesRule,
  rateLimitRetryAfterWithinWindow,
  remainingHeaderValue,
  secondsUntilWindowDrained,
} from "./auth-login-rate-limit.decisions.mjs"

// The owned live overlay sets RATE_LIMIT_AUTH_LOGIN; every response header is checked
// against the same rule, so a stand with another budget fails instead of passing loosely.
const RATE_LIMIT_RULE = liveLoginRateLimitRule()
const LOGIN_PATH = "/api/v1/auth/login"
// Frontend auth:login.error (ru), the form's own copy for rejected credentials.
const REJECTED_CREDENTIALS_MESSAGE = "Неверный email или пароль"

function syntheticEmail(): string {
  return `live-auth-rate-limit-${randomUUID()}@university.dev`
}

function isLoginResponse(response: Response): boolean {
  return response.request().method() === "POST" && new URL(response.url()).pathname === LOGIN_PATH
}

async function submitObservedLogin(page: Page, email: string, password: string): Promise<Response> {
  const responsePromise = page.waitForResponse(isLoginResponse)
  await submitLogin(page, email, password)
  return responsePromise
}

test("the shared client login budget returns 429 with Retry-After and the login form shows the rate-limit message until the window expires", async ({
  page,
}) => {
  // The scenario fills the shared client-IP login bucket, so it also waits out one
  // sliding window before it ends. Later specs then start with the full budget again.
  test.setTimeout(180_000)
  const wrongPassword = freshPassword()
  const formAlert = page.locator("form").getByRole("alert").filter({ hasText: /\S/u })
  let lastAdmittedAtMs: number | null = null
  let windowDrained = false

  try {
    await page.goto("/login")
    const csrfResponse = await page.request.get("/api/v1/auth/csrf-cookie")
    expect(csrfResponse.ok(), "the anonymous browser receives CSRF proof").toBe(true)
    const csrfToken = await page.evaluate(() => {
      const cookie = document.cookie
        .split(";")
        .map((part) => part.trim())
        .find((part) => part.startsWith("csrf_token="))
      return cookie ? decodeURIComponent(cookie.slice("csrf_token=".length)) : ""
    })
    expect(csrfToken, "the anonymous browser exposes its CSRF token").not.toBe("")

    // Unknown synthetic identities keep account lockout out of the picture: only the
    // client-IP limiter can answer anything other than 401 here.
    let apiRateLimited: APIResponse | null = null
    let lastAdmittedRemaining: number | null = null
    for (let attempt = 1; attempt <= maxAttemptsUntilRateLimited(RATE_LIMIT_RULE); attempt += 1) {
      const response = await page.request.post(LOGIN_PATH, {
        form: { username: syntheticEmail(), password: wrongPassword },
        headers: { "X-CSRF-Token": csrfToken },
      })
      const headers = response.headers()
      const outcome = classifyLoginBudgetStatus(response.status())
      expect(outcome, `budget attempt ${attempt} is admitted or rate limited`).not.toBe(
        "unexpected"
      )
      expect(
        rateLimitLimitHeaderMatchesRule(headers["x-ratelimit-limit"], RATE_LIMIT_RULE),
        `budget attempt ${attempt} advertises the configured login limit`
      ).toBe(true)
      if (outcome === "admitted") {
        lastAdmittedAtMs = performance.now()
        lastAdmittedRemaining = remainingHeaderValue(headers["x-ratelimit-remaining"])
        expect(lastAdmittedRemaining, "admitted attempts report the remaining budget").not.toBe(
          null
        )
        continue
      }
      apiRateLimited = response
      break
    }
    if (!apiRateLimited) throw new Error("The configured login budget never returned HTTP 429")
    expect(lastAdmittedRemaining, "the last admitted attempt spent the final slot").toBe(0)

    const limitedHeaders = apiRateLimited.headers()
    expect(
      rateLimitRetryAfterWithinWindow(limitedHeaders["retry-after"], RATE_LIMIT_RULE),
      "HTTP 429 names a positive Retry-After within the configured window"
    ).toBe(true)
    expect(remainingHeaderValue(limitedHeaders["x-ratelimit-remaining"])).toBe(0)
    expect(limitedHeaders["content-type"] ?? "").toContain("application/problem+json")
    const problem = (await apiRateLimited.json()) as { status?: unknown; detail?: unknown }
    expect(problem.status).toBe(429)
    expect(typeof problem.detail).toBe("string")

    // The real form now hits the same exhausted bucket. An older entry may leave the
    // window between the two phases; such an attempt is admitted and shows 401 copy.
    let uiRateLimited: Response | null = null
    for (let attempt = 1; attempt <= maxAttemptsUntilRateLimited(RATE_LIMIT_RULE); attempt += 1) {
      const response = await submitObservedLogin(page, syntheticEmail(), wrongPassword)
      const outcome = classifyLoginBudgetStatus(response.status())
      expect(outcome, `form attempt ${attempt} is admitted or rate limited`).not.toBe("unexpected")
      if (outcome === "admitted") {
        lastAdmittedAtMs = performance.now()
        await expect(formAlert).toHaveText(REJECTED_CREDENTIALS_MESSAGE)
        continue
      }
      uiRateLimited = response
      break
    }
    if (!uiRateLimited) throw new Error("The login form never reached the rate-limited budget")

    const uiHeaders = await uiRateLimited.allHeaders()
    expect(
      rateLimitRetryAfterWithinWindow(uiHeaders["retry-after"], RATE_LIMIT_RULE),
      "the form's HTTP 429 names a positive Retry-After within the configured window"
    ).toBe(true)
    expect(rateLimitLimitHeaderMatchesRule(uiHeaders["x-ratelimit-limit"], RATE_LIMIT_RULE)).toBe(
      true
    )
    // The form words the limit in its own ru copy with this 429's Retry-After wait,
    // as the registration and password-reset forms do.
    await expect(formAlert).toHaveText(loginRateLimitMessage(uiHeaders["retry-after"], ruAuth))
    await expect(page).toHaveURL(/\/login$/u)

    // Every admitted entry leaves the sliding window one window after it was recorded.
    // The bucket cannot be observed draining without spending it, so wait out that
    // window and then prove the full budget is back with the next real form attempt.
    if (lastAdmittedAtMs === null) throw new Error("No login attempt was admitted")
    await waitForLiveRateLimitRetry(
      secondsUntilWindowDrained(lastAdmittedAtMs, performance.now(), RATE_LIMIT_RULE)
    )
    windowDrained = true

    const recovered = await submitObservedLogin(page, syntheticEmail(), wrongPassword)
    expect(recovered.status(), "the form is admitted again after the window").toBe(401)
    const recoveredHeaders = await recovered.allHeaders()
    expect(
      remainingHeaderValue(recoveredHeaders["x-ratelimit-remaining"]),
      "the expired window restores the whole configured budget"
    ).toBe(expectedRemainingAfterWindow(RATE_LIMIT_RULE))
    await expect(formAlert).toHaveText(REJECTED_CREDENTIALS_MESSAGE)
    await expect(page).toHaveURL(/\/login$/u)
  } finally {
    // A failed run must not leave later specs with an exhausted shared login bucket.
    if (!windowDrained && lastAdmittedAtMs !== null) {
      await waitForLiveRateLimitRetry(
        secondsUntilWindowDrained(lastAdmittedAtMs, performance.now(), RATE_LIMIT_RULE)
      )
    }
  }
})
