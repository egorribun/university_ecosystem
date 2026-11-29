import { randomUUID } from "node:crypto"
import process from "node:process"
import { expect, test } from "@playwright/test"
import { readPlaywrightTestSlotDeadlineAtMs } from "../../scripts/live-registration-admission.mjs"

// A push provider can report a just-created endpoint as gone (HTTP 410)
// within seconds, while the browser still holds it, and a gone answer deletes
// the server binding. Each new test-owned subscription therefore first ages for
// a fixed settle window, then is probed before a scenario depends on it, with a
// resubscribe on a provider rejection at most twice (owner decisions, 2026-11-25). Scenario assertions stay strict: they never absorb a 410.
// Each rejection is reported through the existing recipient observation
// protocol. Never return an endpoint, key, request or error text to the runner.
const PROJECTS = new Set(["desktop", "mobile"])
const SCENARIOS = { topics: "setup", chat: "chat", reply: "reply" }
const PROBE_TAG_PREFIX = "live-push-provider-probe-"
// FCM can take longer than 30 s to deliver an accepted push (owner decision, 2026-11-26).
const NOTIFICATION_WAIT_MS = 60_000
// If the first probe is not shown by then, one more probe with the same tag is sent;
// both share the single NOTIFICATION_WAIT_MS window (owner decision, 2026-11-29).
const PROBE_RESEND_AFTER_MS = 25_000
const MAX_RATE_LIMIT_WAIT_MS = 65_000
// One probe plus up to two resubscribes, each followed by a fresh probe.
const MAX_ATTEMPTS = 3
const PROVIDER_SETTLE_MS = 15_000
const REQUEST_OUTCOMES = new Set([
  "started",
  "sent",
  "gone",
  "failed",
  "unavailable",
  "rate-limited",
  "error",
  "zero-results",
  "unexpected-total",
  "invalid-accounting",
])
const POLL_OUTCOMES = new Set([
  "started",
  "shown",
  "error",
  "ended-empty",
  "ended-pending",
  "ended-unknown",
])
const HTTP_CLASSES = new Set([
  "none",
  "csrf-missing",
  "200",
  "401",
  "403",
  "429",
  "other",
  "invalid",
])

function reportProbe(emit, { project, retry, probeCase, attempt, step, outcome, http }) {
  try {
    if (
      !PROJECTS.has(project) ||
      (retry !== 0 && retry !== 1) ||
      typeof probeCase !== "string" ||
      !Object.hasOwn(SCENARIOS, probeCase) ||
      !Number.isInteger(attempt) ||
      attempt < 1 ||
      attempt > MAX_ATTEMPTS ||
      !HTTP_CLASSES.has(http) ||
      !(step === "poll"
        ? POLL_OUTCOMES.has(outcome) && http === "none"
        : (step === "request1" || step === "request2" || step === "resend") &&
          REQUEST_OUTCOMES.has(outcome))
    )
      return
    emit(
      `UE_LIVE_PUSH_PROBE_V1 project=${project} retry=${retry} case=${probeCase} attempt=${attempt} step=${step} outcome=${outcome} http=${http}\n`
    )
  } catch {
    // Diagnostic formatting and sink failures must not affect the probe.
  }
}

// Timing is diagnostic only: it never changes the poll or infers its termination cause.
const TIMING_CLASSES = {
  elapsed: new Set(["lt55s", "55to60s", "ge60s", "unknown"]),
  slot: new Set(["lt55s", "55to65s", "ge65s", "unknown"]),
}

function reportProbeTiming(emit, { project, retry, probeCase, attempt, measurement, value }) {
  try {
    if (
      !PROJECTS.has(project) ||
      (retry !== 0 && retry !== 1) ||
      typeof probeCase !== "string" ||
      !Object.hasOwn(SCENARIOS, probeCase) ||
      !Number.isInteger(attempt) ||
      attempt < 1 ||
      attempt > MAX_ATTEMPTS ||
      typeof measurement !== "string" ||
      !Object.hasOwn(TIMING_CLASSES, measurement) ||
      !TIMING_CLASSES[measurement].has(value)
    )
      return
    emit(
      `UE_LIVE_PUSH_PROBE_TIMING_V1 project=${project} retry=${retry} case=${probeCase} attempt=${attempt} measurement=${measurement} value=${value}\n`
    )
  } catch {
    // Diagnostic formatting and sink failures must not affect the probe.
  }
}

function readProbePollTiming() {
  let deadlineAtMs = null
  let sampleStartedAtMs = null
  let startedAtMs = null
  try {
    const before = globalThis.performance.now()
    if (Number.isFinite(before) && before >= 0) sampleStartedAtMs = before
    deadlineAtMs = readPlaywrightTestSlotDeadlineAtMs(test.info())
  } catch {
    // The test slot is diagnostic only and may be unavailable.
  }
  try {
    const now = globalThis.performance.now()
    if (Number.isFinite(now) && now >= 0) startedAtMs = now
  } catch {
    // Monotonic timing is diagnostic only and may be unavailable.
  }
  let slot = "unknown"
  if (
    Number.isFinite(deadlineAtMs) &&
    sampleStartedAtMs !== null &&
    startedAtMs !== null &&
    startedAtMs >= sampleStartedAtMs &&
    startedAtMs - sampleStartedAtMs <= 1_000
  ) {
    // Playwright reserves 250 ms from the test slot for its matcher deadline.
    const remainingMs = deadlineAtMs - startedAtMs - 250
    if (remainingMs >= 0) {
      slot = remainingMs < 55_000 ? "lt55s" : remainingMs < 65_000 ? "55to65s" : "ge65s"
    }
  }
  return { startedAtMs, slot }
}

function probePollElapsed(startedAtMs) {
  try {
    if (startedAtMs === null) return "unknown"
    const elapsed = globalThis.performance.now() - startedAtMs
    if (!Number.isFinite(elapsed) || elapsed < 0) return "unknown"
    return elapsed < 55_000 ? "lt55s" : elapsed < 60_000 ? "55to60s" : "ge60s"
  } catch {
    return "unknown"
  }
}

function classifyProbeHttp(response) {
  const status = response?.status
  if (status === 0 && response?.csrfMissing === true) return "csrf-missing"
  if (status === 200 || status === 401 || status === 403 || status === 429) return String(status)
  return Number.isInteger(status) && status >= 100 && status <= 599 ? "other" : "invalid"
}

function classifyProbeEvidence(body, result, http) {
  if (http !== "200") return result
  try {
    const { total, sent, removed, failed } = body
    const counts = [total, sent, removed, failed]
    if (!counts.every(Number.isSafeInteger) || counts.some((count) => count < 0)) {
      return "invalid-accounting"
    }
    if (sent + removed + failed !== total) return "invalid-accounting"
    if (total === 0) return "zero-results"
    if (total !== 1) return "unexpected-total"
    return result
  } catch {
    return "invalid-accounting"
  }
}

/** Map a `/api/v1/push/test` response for one subscription to a closed class. */
export function classifyProbeResponse(status, body) {
  if (status === 429) return "rate-limited"
  if (status !== 200 || body === null || typeof body !== "object") return "unavailable"
  const { total, sent, removed, failed } = body
  if (![total, sent, removed, failed].every(Number.isInteger) || total !== 1) {
    return "unavailable"
  }
  if (sent === 1) return "sent"
  if (removed === 1) return "gone"
  return "failed"
}

/** Bound the server's Retry-After hint; a missing hint waits the full window. */
export function rateLimitWaitMs(body) {
  const hint =
    body !== null && typeof body === "object"
      ? (body.retry_after ?? body.detail?.retry_after)
      : undefined
  if (!Number.isInteger(hint) || hint <= 0) return MAX_RATE_LIMIT_WAIT_MS
  return Math.min(MAX_RATE_LIMIT_WAIT_MS, hint * 1_000 + 1_000)
}

/** Record a provider rejection that forced a resubscribe, as a closed class. */
export function formatResubscribeLine({ project, retry, probeCase }) {
  const scenario = Object.hasOwn(SCENARIOS, probeCase) ? SCENARIOS[probeCase] : null
  if (!PROJECTS.has(project) || (retry !== 0 && retry !== 1) || scenario === null) return null
  return `UE_LIVE_PUSH_RECIPIENT_V1 project=${project} retry=${retry} scenario=${scenario} check=provider-gone subscription=changed\n`
}

const sendProbe = (adminPage, recipientId, tag) =>
  adminPage.evaluate(
    async ({ userId, probeTag }) => {
      const csrfCookie = globalThis.document.cookie
        .split(";")
        .map((part) => part.trim())
        .find((part) => part.startsWith("csrf_token="))
      if (!csrfCookie) return { status: 0, body: null, csrfMissing: true }
      const response = await globalThis.fetch("/api/v1/push/test", {
        method: "POST",
        credentials: "same-origin",
        headers: {
          "Content-Type": "application/json",
          "X-CSRF-Token": decodeURIComponent(csrfCookie.slice("csrf_token=".length)),
        },
        body: JSON.stringify({
          user_id: userId,
          topic: "system",
          title: "Live push provider probe",
          body: "Provider readiness probe",
          tag: probeTag,
          ttl: 60,
        }),
      })
      return { status: response.status, body: await response.json().catch(() => null) }
    },
    { userId: recipientId, probeTag: tag }
  )

const closeProbeNotification = async (recipientPage, tag, report, reportTiming, resend) => {
  let lastRead = "none"
  const expectShown = (timeout) =>
    expect
      .poll(
        async () => {
          lastRead = "pending"
          try {
            const count = await recipientPage.evaluate(async (probeTag) => {
              const registration = await globalThis.navigator.serviceWorker.ready
              const shown = await registration.getNotifications({ tag: probeTag })
              for (const notification of shown) notification.close()
              return shown.length
            }, tag)
            lastRead =
              count === 0 ? "empty" : typeof count === "number" && count > 0 ? "shown" : "unknown"
            return count
          } catch (error) {
            lastRead = "error"
            throw error
          }
        },
        {
          timeout,
          message: "the provider probe reaches the recipient service worker",
        }
      )
      .toBeGreaterThan(0)
  report("poll", "started", "none")
  const timing = readProbePollTiming()
  try {
    try {
      await expectShown(PROBE_RESEND_AFTER_MS)
    } catch (error) {
      if (lastRead === "error") throw error
      await resend()
      await expectShown(NOTIFICATION_WAIT_MS - PROBE_RESEND_AFTER_MS)
    }
    report("poll", "shown", "none")
  } catch (error) {
    const outcome =
      lastRead === "error"
        ? "error"
        : lastRead === "empty"
          ? "ended-empty"
          : lastRead === "pending"
            ? "ended-pending"
            : "ended-unknown"
    reportTiming("elapsed", probePollElapsed(timing.startedAtMs))
    reportTiming("slot", timing.slot)
    report("poll", outcome, "none")
    throw error
  }
}

/**
 * Require the push provider to accept the recipient's only subscription.
 * Returns the endpoint to use from now on: the original one, or the one the
 * last resubscribe created after the provider reported earlier ones as gone.
 */
export async function requireProviderAcceptedSubscription({
  adminPage,
  recipientPage,
  recipientId,
  endpoint,
  project,
  retry,
  probeCase,
  resubscribe,
  emit = (line) => process.stdout.write(line),
}) {
  const reportResubscribe = () => {
    const line = formatResubscribeLine({ project, retry, probeCase })
    if (line === null) return
    try {
      emit(line)
    } catch {
      // A diagnostic sink failure cannot change the acceptance result.
    }
  }
  let currentEndpoint = endpoint
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    // The subscription (or its replacement) was created just before this point.
    await adminPage.waitForTimeout(PROVIDER_SETTLE_MS)
    const tag = `${PROBE_TAG_PREFIX}${randomUUID()}`
    const report = (step, outcome, http) =>
      reportProbe(emit, { project, retry, probeCase, attempt, step, outcome, http })
    const reportTiming = (measurement, value) =>
      reportProbeTiming(emit, { project, retry, probeCase, attempt, measurement, value })
    const sendObserved = async (step) => {
      report(step, "started", "none")
      let http = "none"
      try {
        const response = await sendProbe(adminPage, recipientId, tag)
        http = classifyProbeHttp(response)
        const result = classifyProbeResponse(response.status, response.body)
        report(step, classifyProbeEvidence(response.body, result, http), http)
        return { response, result }
      } catch (error) {
        report(step, "error", http)
        throw error
      }
    }
    // Same tag, same poll window: the outcome is still decided by the notification poll alone.
    const resend = async () => {
      try {
        await sendObserved("resend")
      } catch {
        // sendObserved already reported the error; polling continues regardless.
      }
    }
    const initial = await sendObserved("request1")
    let result = initial.result
    if (result === "rate-limited") {
      await adminPage.waitForTimeout(rateLimitWaitMs(initial.response.body))
      const second = await sendObserved("request2")
      result = second.result
    }
    if (result === "sent") {
      await closeProbeNotification(recipientPage, tag, report, reportTiming, resend)
      return { endpoint: currentEndpoint, resubscribed: attempt > 1 }
    }
    if (result !== "gone" || attempt === MAX_ATTEMPTS) {
      throw new Error(`the push provider did not accept the test-owned subscription: ${result}`)
    }
    reportResubscribe()
    currentEndpoint = await resubscribe()
  }
  throw new Error("the push provider probe ended without a result")
}

/** Turn native push off and on again in Settings and return the new endpoint. */
export async function resubscribeThroughPushSwitch(page, openPushSettings, timeoutMs) {
  await openPushSettings(page)
  const pushSwitch = page.getByRole("switch", { name: "Включить уведомления", exact: true })
  await expect(pushSwitch).toBeChecked()
  const isPushRequest = (pathname) => (response) =>
    response.request().method() === "POST" &&
    new globalThis.URL(response.url()).pathname === pathname
  const unsubscribed = page.waitForResponse(isPushRequest("/api/v1/push/unsubscribe"), {
    timeout: timeoutMs,
  })
  await pushSwitch.click()
  expect((await unsubscribed).status(), "turning push off releases the rejected binding").toBe(200)
  await expect(pushSwitch).not.toBeChecked()

  const subscribed = page.waitForResponse(isPushRequest("/api/v1/push/subscribe"), {
    timeout: timeoutMs,
  })
  await pushSwitch.click()
  const response = await subscribed
  expect(response.status(), "turning push on again stores a new browser endpoint").toBe(200)
  const receipt = await response.json()
  if (typeof receipt?.endpoint !== "string") {
    throw new Error("the server push binding did not include its endpoint")
  }
  const browserEndpoint = await page.evaluate(async () => {
    const registration = await globalThis.navigator.serviceWorker.ready
    const subscription = await registration.pushManager.getSubscription()
    if (!subscription) return null
    const url = new globalThis.URL(subscription.endpoint)
    return url.protocol === "https:" && url.hostname !== globalThis.location.hostname
      ? subscription.endpoint
      : null
  })
  expect(
    browserEndpoint === receipt.endpoint,
    "the new server binding belongs to the new provider-issued browser endpoint"
  ).toBe(true)
  await expect(pushSwitch).toBeChecked()
  return receipt.endpoint
}
