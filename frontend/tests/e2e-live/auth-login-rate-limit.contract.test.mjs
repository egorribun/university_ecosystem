import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { readFile } from "node:fs/promises"
import process from "node:process"
import { fileURLToPath, URL } from "node:url"
import test from "node:test"
import {
  LIVE_AUTH_LOGIN_RATE_LIMIT,
  classifyLoginBudgetStatus,
  expectedRemainingAfterWindow,
  liveLoginRateLimitRule,
  maxAttemptsUntilRateLimited,
  parseRateLimit,
  rateLimitLimitHeaderMatchesRule,
  rateLimitRetryAfterWithinWindow,
  remainingHeaderValue,
  secondsUntilWindowDrained,
} from "./auth-login-rate-limit.decisions.mjs"

const SPEC_FILE = "auth-login-rate-limit.live.spec.ts"
const specUrl = new URL(`./${SPEC_FILE}`, import.meta.url)
const liveComposeUrl = new URL("../../../docker-compose.live.yml", import.meta.url)
const middlewareUrl = new URL("../../../app/core/ratelimit/middleware.py", import.meta.url)
const setupUrl = new URL("../../../app/core/middleware/setup.py", import.meta.url)
const dictionaryUrl = new URL("../../../app/core/localization/dictionary.py", import.meta.url)
const authLocaleUrl = new URL("../../src/i18n/locales/ru/auth.json", import.meta.url)
const loginFlowUrl = new URL("../../src/hooks/auth/useLoginFlow.ts", import.meta.url)

// R07: the live login limiter is checked with the same decision functions the spec
// applies to real responses, and the rule is pinned to the owned live overlay.

test("the decision rule is the owned live overlay's login budget", async () => {
  const compose = await readFile(liveComposeUrl, "utf8")
  const configured = compose.match(/^\s+RATE_LIMIT_AUTH_LOGIN:\s*"([^"]+)"\s*$/mu)?.[1]
  assert.equal(configured, LIVE_AUTH_LOGIN_RATE_LIMIT)
  assert.deepEqual(liveLoginRateLimitRule(), { limit: 60, windowSeconds: 60 })

  const setup = await readFile(setupUrl, "utf8")
  assert.match(setup, /"\/api\/v1\/auth\/login": settings\.rate_limit_auth_login/u)
})

test("rate limit settings parse into a positive budget and a known window", () => {
  assert.deepEqual(parseRateLimit("60/minute"), { limit: 60, windowSeconds: 60 })
  assert.deepEqual(parseRateLimit("5/minutes"), { limit: 5, windowSeconds: 60 })
  assert.deepEqual(parseRateLimit(" 10/second "), { limit: 10, windowSeconds: 1 })
  assert.deepEqual(parseRateLimit("100/hour"), { limit: 100, windowSeconds: 3600 })
  for (const value of ["", "60", "0/minute", "-1/minute", "1.5/minute", "60/day", "x/minute"]) {
    assert.throws(() => parseRateLimit(value), TypeError, `accepted ${JSON.stringify(value)}`)
  }
  assert.throws(() => parseRateLimit(undefined), TypeError)
})

test("the budget loop admits at most one window of attempts before HTTP 429", () => {
  const rule = liveLoginRateLimitRule()
  assert.equal(maxAttemptsUntilRateLimited(rule), 61)
  assert.equal(expectedRemainingAfterWindow(rule), 59)
  assert.equal(classifyLoginBudgetStatus(401), "admitted")
  assert.equal(classifyLoginBudgetStatus(429), "rate-limited")
  for (const status of [200, 202, 403, 423, 500, 503]) {
    assert.equal(classifyLoginBudgetStatus(status), "unexpected", `status ${status}`)
  }
})

test("limit, remaining and Retry-After headers must be plain integers within the rule", () => {
  const rule = liveLoginRateLimitRule()
  assert.equal(rateLimitLimitHeaderMatchesRule("60", rule), true)
  for (const header of [undefined, "", "59", "61", "060", "60.0", " 60", "-60"]) {
    assert.equal(rateLimitLimitHeaderMatchesRule(header, rule), false, `accepted ${header}`)
  }
  assert.equal(remainingHeaderValue("0"), 0)
  assert.equal(remainingHeaderValue("59"), 59)
  for (const header of [undefined, "", "-1", "1.5", "01", "abc"]) {
    assert.equal(remainingHeaderValue(header), null, `accepted ${header}`)
  }
  for (const header of ["1", "30", "60"]) {
    assert.equal(rateLimitRetryAfterWithinWindow(header, rule), true, `rejected ${header}`)
  }
  for (const header of [undefined, "", "0", "61", "-1", "1.5", "abc", " 5", "3600"]) {
    assert.equal(rateLimitRetryAfterWithinWindow(header, rule), false, `accepted ${header}`)
  }
})

test("the window drain covers the whole window behind the last admitted attempt", () => {
  const rule = liveLoginRateLimitRule()
  assert.equal(secondsUntilWindowDrained(1_000, 1_000, rule), 60)
  assert.equal(secondsUntilWindowDrained(1_000, 1_001, rule), 60)
  assert.equal(secondsUntilWindowDrained(1_000, 31_000, rule), 30)
  assert.equal(secondsUntilWindowDrained(1_000, 61_000, rule), 0)
  assert.equal(secondsUntilWindowDrained(1_000, 90_000, rule), 0)
  assert.throws(() => secondsUntilWindowDrained(Number.NaN, 1_000, rule), RangeError)
  assert.throws(() => secondsUntilWindowDrained(1_000, Number.POSITIVE_INFINITY, rule), RangeError)
})

test("the limiter and the login form emit the copy and headers the spec asserts", async () => {
  const [spec, middleware, dictionary, authLocale, loginFlow] = await Promise.all([
    readFile(specUrl, "utf8"),
    readFile(middlewareUrl, "utf8"),
    readFile(dictionaryUrl, "utf8"),
    readFile(authLocaleUrl, "utf8"),
    readFile(loginFlowUrl, "utf8"),
  ])
  const rateLimitMessage = spec.match(/const RATE_LIMIT_MESSAGE = "([^"]+)"/u)?.[1]
  const credentialsMessage = spec.match(/const REJECTED_CREDENTIALS_MESSAGE = "([^"]+)"/u)?.[1]
  assert.ok(rateLimitMessage)
  assert.ok(credentialsMessage)
  assert.match(
    dictionary,
    new RegExp(`"errors\\.rate_limit\\.generic": \\{\\s*"ru": "${rateLimitMessage}"`, "u")
  )
  assert.equal(JSON.parse(authLocale).login.error, credentialsMessage)
  assert.match(middleware, /headers = \{"Retry-After": str\(retry_after_seconds\)\}/u)
  assert.match(middleware, /headers\["X-RateLimit-Remaining"\] = "0"/u)
  assert.match(middleware, /detail_key="errors\.rate_limit\.generic"/u)
  // A 429 keeps the API detail; only 401 swaps in the form's own credential copy.
  assert.match(loginFlow, /error\.response\?\.status === 401\s*\?\s*t\("auth:login\.error"\)/u)
})

test("the live acceptance keeps a real, self-draining limiter scenario", async () => {
  const spec = await readFile(specUrl, "utf8")
  assert.match(spec, /await submitLogin\(page, email, password\)/u)
  assert.match(spec, /page\.request\.post\(LOGIN_PATH,/u)
  assert.match(spec, /"X-CSRF-Token": csrfToken/u)
  assert.match(spec, /await waitForLiveRateLimitRetry\(/u)
  assert.match(spec, /windowDrained = true/u)
  assert.match(spec, /\} finally \{\s*\/\/ A failed run must not leave later specs/u)
  // Real auth only: no mocked responses, registrations, fixed sleeps or seeded accounts.
  assert.doesNotMatch(spec, /page\.route\(|route\.fulfill\(|routeWebSocket/u)
  assert.doesNotMatch(spec, /\/auth\/register|loginAs\(|loginWith\(/u)
  assert.doesNotMatch(spec, /waitForTimeout|(?<!test\.)setTimeout\(/u)
})

test("the live acceptance is collected and marked runnable in both Playwright projects", () => {
  const cwd = fileURLToPath(new URL("../../", import.meta.url))
  const cli = fileURLToPath(new URL("../../node_modules/@playwright/test/cli.js", import.meta.url))
  // Listing loads the real fixtures and config without connecting to a live stand.
  const result = spawnSync(
    process.execPath,
    [
      cli,
      "test",
      "--config=playwright.live.config.ts",
      `tests/e2e-live/${SPEC_FILE}`,
      "--list",
      "--forbid-only",
      "--reporter=json",
    ],
    {
      cwd,
      env: {
        ...process.env,
        TEST_PASSWORD: "p".repeat(24),
        LIVE_MAILPIT_URL: "http://127.0.0.1:25000",
      },
      encoding: "utf8",
      timeout: 30_000,
    }
  )
  assert.equal(result.error, undefined)
  assert.equal(result.status, 0, result.stderr)
  const report = JSON.parse(result.stdout)
  const tests = []
  const walk = (suite) => {
    for (const spec of suite.specs ?? []) {
      if (spec.file === SPEC_FILE) tests.push(...spec.tests)
    }
    for (const child of suite.suites ?? []) walk(child)
  }
  for (const suite of report.suites) walk(suite)
  assert.deepEqual(tests.map((entry) => entry.projectName).sort(), ["desktop", "mobile"])
  for (const entry of tests) {
    assert.equal(entry.expectedStatus, "passed")
    assert.deepEqual(entry.annotations, [])
  }
})
