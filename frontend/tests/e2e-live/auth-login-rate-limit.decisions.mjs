// Decisions the live login rate-limit acceptance applies to real responses. The spec and its
// behaviour-level contract import the same functions, so neither can drift apart.

/** The owned live overlay's `RATE_LIMIT_AUTH_LOGIN` (docker-compose.live.yml). */
export const LIVE_AUTH_LOGIN_RATE_LIMIT = "60/minute"

const WINDOW_UNIT_SECONDS = { second: 1, minute: 60, hour: 3600 }

/**
 * Parses `<count>/<second|minute|hour>` with an optional plural unit. The count must be a
 * positive integer without sign or fraction, so a malformed setting cannot pass silently.
 */
export function parseRateLimit(value) {
  if (typeof value !== "string") throw new TypeError("rate limit must be a string")
  const match = /^([1-9][0-9]*)\/(second|minute|hour)s?$/u.exec(value.trim())
  if (!match) throw new TypeError(`malformed rate limit: ${value}`)
  return { limit: Number(match[1]), windowSeconds: WINDOW_UNIT_SECONDS[match[2]] }
}

/** The login rule the live stand applies to the shared client-IP bucket. */
export function liveLoginRateLimitRule(value = LIVE_AUTH_LOGIN_RATE_LIMIT) {
  return parseRateLimit(value)
}

/**
 * At most `limit` attempts can be admitted inside one sliding window, so the next attempt
 * after the bucket fills is the latest one that may still be admitted before HTTP 429.
 */
export function maxAttemptsUntilRateLimited(rule) {
  return rule.limit + 1
}

/** A wrong-credential attempt is either admitted (401) or rejected by the limiter (429). */
export function classifyLoginBudgetStatus(status) {
  if (status === 401) return "admitted"
  if (status === 429) return "rate-limited"
  return "unexpected"
}

function plainNonNegativeInteger(headerValue) {
  if (typeof headerValue !== "string" || !/^(?:0|[1-9][0-9]*)$/u.test(headerValue)) return null
  const value = Number(headerValue)
  return Number.isSafeInteger(value) ? value : null
}

/** Every limiter response must advertise exactly the configured request budget. */
export function rateLimitLimitHeaderMatchesRule(headerValue, rule) {
  return plainNonNegativeInteger(headerValue) === rule.limit
}

/** The remaining-budget header as a plain non-negative integer, or null when malformed. */
export function remainingHeaderValue(headerValue) {
  return plainNonNegativeInteger(headerValue)
}

/**
 * A limiter Retry-After must be a plain positive integer no longer than the window.
 * Missing headers, zero, fractions, signs and non-numeric text are rejected.
 */
export function rateLimitRetryAfterWithinWindow(headerValue, rule) {
  const seconds = plainNonNegativeInteger(headerValue)
  return seconds !== null && seconds > 0 && seconds <= rule.windowSeconds
}

/**
 * Whole seconds until every entry admitted at or before `lastAdmittedAtMs` has left the
 * sliding window. Both instants come from the same monotonic clock.
 */
export function secondsUntilWindowDrained(lastAdmittedAtMs, nowMs, rule) {
  if (!Number.isFinite(lastAdmittedAtMs) || !Number.isFinite(nowMs)) {
    throw new RangeError("window drain needs finite instants")
  }
  const remainingMs = lastAdmittedAtMs + rule.windowSeconds * 1000 - nowMs
  return remainingMs > 0 ? Math.ceil(remainingMs / 1000) : 0
}

/** The first attempt into an empty window leaves all but one request of the budget. */
export function expectedRemainingAfterWindow(rule) {
  return rule.limit - 1
}

const RETRY_WAIT_UNITS = [
  { unit: "seconds", below: 60, seconds: 1 },
  { unit: "minutes", below: 3600, seconds: 60 },
  { unit: "hours", below: Number.POSITIVE_INFINITY, seconds: 3600 },
]

/**
 * The text the login form shows for a 429: `auth:messages.rateLimitedRetry` with the
 * response's Retry-After wait in the locale's plural form, worded as the form words it
 * (whole seconds below a minute, then whole minutes, then whole hours, rounded up).
 * The header must be a plain positive integer; anything else is a broken limiter.
 */
export function loginRateLimitMessage(retryAfterHeader, auth, language = "ru") {
  const seconds = plainNonNegativeInteger(retryAfterHeader)
  if (seconds === null || seconds === 0) {
    throw new TypeError(`Retry-After is not a positive integer: ${retryAfterHeader}`)
  }
  const { unit, seconds: unitSeconds } = RETRY_WAIT_UNITS.find(({ below }) => seconds < below)
  const count = Math.ceil(seconds / unitSeconds)
  const form = new Intl.PluralRules(language).select(count)
  const wording = auth.login.duration[`${unit}_${form}`]
  if (typeof wording !== "string") throw new TypeError(`no ${unit}_${form} wording`)
  return auth.messages.rateLimitedRetry.replace(
    "{{duration}}",
    wording.replace("{{count}}", String(count))
  )
}
