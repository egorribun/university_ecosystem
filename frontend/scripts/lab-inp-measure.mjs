import path from "node:path"
import process from "node:process"
import { fileURLToPath } from "node:url"
import { chromium } from "playwright"
import {
  LAB_TIMEOUTS,
  openLabPage,
  readLabCredentials,
  signInLabUser,
  signOutQuietly,
} from "./lab-browser.mjs"
import {
  CDP_SLOW_4G_CPU_4X,
  aggregateInpEntries,
  applySlow4gCpu4xThrottling,
  assertNoRecordYet,
  buildLabMetricsRecord,
  clearLabThrottling,
  validateLabBaseUrl,
  writeLabMetricsRecord,
} from "./lab-metrics-record.mjs"

const DEFAULT_OUT_PATH = "artifacts/performance/browser-lab/inp.json"
const MOBILE_VIEWPORT = { width: 412, height: 823 }
const MOBILE_DEVICE_SCALE_FACTOR = 1.75

const SYNTHETIC_PROBE_EMAIL = "probe@example.com"
const SYNTHETIC_PROBE_INPUT = "SyntheticProbe123!"

// A signed-in user is redirected away from /login, and everybody else from the
// other routes, so the two plans share no page.
// Every step names what its click or typing must change. A control that is
// already in that state would answer with nothing, so the selectors pick one
// that is not, whatever the weekday or the date.
const EXPANDED = Object.freeze({ attribute: "aria-expanded", value: "true" })
const SELECTED_TAB = Object.freeze({
  selector: 'main [role="tab"][aria-selected="false"]',
  effect: Object.freeze({ attribute: "aria-selected", value: "true" }),
})

const SIGNED_OUT_PLAN = Object.freeze([
  {
    id: "login-email-input",
    route: "/login",
    selector: 'input[type="email"], input[name="email"]',
    text: SYNTHETIC_PROBE_EMAIL,
  },
  {
    id: "login-password-input",
    route: "/login",
    selector: 'input[type="password"], input[name="password"]',
    text: SYNTHETIC_PROBE_INPUT,
  },
])

const SIGNED_IN_PLAN = Object.freeze([
  {
    id: "news-category-click",
    route: "/news",
    selector: "main .news-category-bar button:not([aria-current])",
    effect: Object.freeze({ attribute: "aria-current", value: "page" }),
  },
  {
    id: "navbar-account-menu",
    route: "/dashboard",
    selector: "#navbar-account-btn",
    effect: EXPANDED,
  },
  {
    id: "mobile-drawer-toggle",
    route: "/dashboard",
    selector: 'button[aria-controls="mobile-drawer"]',
    effect: EXPANDED,
  },
  { id: "events-filter-click", route: "/events", ...SELECTED_TAB },
  { id: "schedule-view-click", route: "/schedule", ...SELECTED_TAB },
])

export function parseCliArgs(argv = process.argv.slice(2)) {
  let rawBaseUrl
  let rawOutPath

  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index]
    if (flag === "--base-url") {
      const value = argv[index + 1]
      if (value === undefined || value.startsWith("--")) {
        throw new Error("--base-url requires a URL value")
      }
      rawBaseUrl = value
      index += 1
    } else if (flag === "--out") {
      const value = argv[index + 1]
      if (value === undefined || value.startsWith("--")) {
        throw new Error("--out requires a file path value")
      }
      rawOutPath = value
      index += 1
    } else {
      throw new Error(`unknown flag: ${flag}`)
    }
  }

  if (rawBaseUrl === undefined) {
    throw new Error("--base-url is required")
  }

  const baseUrl = validateLabBaseUrl(rawBaseUrl)
  const outPath = path.resolve(process.cwd(), rawOutPath ?? DEFAULT_OUT_PATH)
  return { baseUrl, outPath }
}

export function buildInpInteractionPlan(authenticated) {
  return authenticated ? SIGNED_IN_PLAN : SIGNED_OUT_PLAN
}

export function summarizeInpMeasurements(interactionResults) {
  const items = Array.isArray(interactionResults) ? interactionResults : []
  const byInteraction = []
  const allEntries = []
  let sumReported = 0

  for (const item of items) {
    const entries = Array.isArray(item?.entries) ? item.entries : []
    const summary = aggregateInpEntries(entries, {
      totalInteractionCount: item?.totalInteractionCount,
    })
    byInteraction.push({
      id: item.id,
      route: item.route,
      inpMs: summary.inpMs,
      worstMs: summary.worstMs,
      medianMs: summary.medianMs,
      interactionCount: summary.interactionCount,
      interactions: summary.interactions,
    })
    allEntries.push(...entries)
    sumReported +=
      Number.isInteger(item?.totalInteractionCount) && item.totalInteractionCount > 0
        ? item.totalInteractionCount
        : summary.interactionCount
  }

  const overall = aggregateInpEntries(allEntries, { totalInteractionCount: sumReported })
  return { overall, byInteraction }
}

/** A step counts only when a working observer saw its interaction. */
export function assessInpStep(drained) {
  if (drained?.supported !== true) {
    return { ok: false, reason: "the Event Timing observer is missing or unsupported" }
  }
  const seen = drained.entries.some(
    (entry) => entry.interactionId > 0 && Number.isFinite(entry.duration)
  )
  return seen ? { ok: true, reason: null } : { ok: false, reason: "no interaction was observed" }
}

export function validateInpRecord(record, { requiresAuth = false } = {}) {
  const inpMs = record?.summary?.overall?.inpMs
  if (typeof inpMs !== "number" || !Number.isFinite(inpMs) || inpMs < 0) {
    return { ok: false, reason: "overall INP measurement is missing" }
  }
  const count = record?.summary?.overall?.interactionCount
  if (!Number.isInteger(count) || count <= 0) {
    return { ok: false, reason: "no interactions were recorded" }
  }
  if (requiresAuth && record?.environment?.authenticated !== true) {
    return { ok: false, reason: "authenticated run was not verified" }
  }
  return { ok: true, reason: null }
}

export function installInpObserverInPage() {
  const state = { supported: false, entries: [], baseCount: 0, observers: [] }
  globalThis.__labInp = state
  const Observer = globalThis.PerformanceObserver
  const types = Observer?.supportedEntryTypes ?? []
  if (!types.includes("event") || !types.includes("first-input")) return

  const capture = (list) => {
    for (const entry of list) {
      state.entries.push({
        name: entry.name,
        entryType: entry.entryType,
        interactionId: entry.interactionId,
        startTime: entry.startTime,
        duration: entry.duration,
        processingStart: entry.processingStart,
        processingEnd: entry.processingEnd,
      })
    }
  }
  for (const options of [
    { type: "event", durationThreshold: 16, buffered: true },
    { type: "first-input", buffered: true },
  ]) {
    const observer = new Observer((list) => capture(list.getEntries()))
    observer.observe(options)
    state.observers.push({ observer, capture })
  }
  state.supported = true
}

/** Forget what the page load produced, so a step measures only its own interaction. */
export function resetInpInPage() {
  const state = globalThis.__labInp
  if (!state) return
  for (const { observer } of state.observers) observer.takeRecords()
  state.entries.length = 0
  state.baseCount = globalThis.performance?.interactionCount ?? 0
}

export function drainInpInPage() {
  const state = globalThis.__labInp
  if (!state?.supported) return { supported: false, entries: [], totalInteractionCount: 0 }
  for (const { observer, capture } of state.observers) capture(observer.takeRecords())
  const count = (globalThis.performance?.interactionCount ?? 0) - state.baseCount
  return {
    supported: true,
    entries: state.entries.slice(),
    totalInteractionCount: Math.max(0, count),
  }
}

export function waitTwoFramesInPage() {
  return new Promise((resolve) => {
    globalThis.requestAnimationFrame(() => {
      globalThis.requestAnimationFrame(() => resolve())
    })
  })
}

async function showsEffect(element, step) {
  if (step.text) return (await element.inputValue()) === step.text
  return (await element.getAttribute(step.effect.attribute)) === step.effect.value
}

async function performStep(page, step, timeouts) {
  const match = page.locator(step.selector).first()
  let element
  try {
    await match.waitFor({ state: "visible", timeout: timeouts.actionMs })
    // Hold on to this element: after the click the selector means another one.
    element = await match.elementHandle()
    if (await showsEffect(element, step)) {
      throw new Error("the control is already in the target state")
    }
    await page.evaluate(waitTwoFramesInPage)
    await page.evaluate(resetInpInPage)
    await element.click({ timeout: timeouts.actionMs })
    if (step.text) await element.type(step.text, { timeout: timeouts.actionMs })
  } catch (error) {
    throw new Error(`step ${step.id} could not be performed: ${error.message.split("\n")[0]}`, {
      cause: error,
    })
  }
  // A click that the app ignored says nothing about how fast the app answers.
  const deadline = Date.now() + timeouts.actionMs
  do {
    await page.evaluate(waitTwoFramesInPage)
    if (await showsEffect(element, step)) return
  } while (Date.now() < deadline)
  throw new Error(`step ${step.id} had no visible effect`)
}

export async function runLabInpMeasurement({
  baseUrl,
  outPath,
  credentials,
  launchBrowser = () => chromium.launch({ headless: true }),
  timeouts = LAB_TIMEOUTS,
}) {
  const origin = validateLabBaseUrl(baseUrl)
  const authenticated = Boolean(credentials)
  assertNoRecordYet(outPath)
  let browser = null
  let cdp = null
  let signOut = null

  try {
    browser = await launchBrowser()
    const context = await browser.newContext({
      viewport: MOBILE_VIEWPORT,
      deviceScaleFactor: MOBILE_DEVICE_SCALE_FACTOR,
      hasTouch: true,
      serviceWorkers: "block",
    })
    if (authenticated) {
      signOut = await signInLabUser({ context, origin, credentials })
    }
    const page = await context.newPage()
    await page.addInitScript(installInpObserverInPage)
    cdp = await context.newCDPSession(page)
    await applySlow4gCpu4xThrottling(cdp)

    const results = []
    for (const step of buildInpInteractionPlan(authenticated)) {
      await openLabPage(page, { origin, route: step.route, signedIn: authenticated, timeouts })
      await performStep(page, step, timeouts)
      const drained = await page.evaluate(drainInpInPage)
      const observed = assessInpStep(drained)
      if (!observed.ok) {
        throw new Error(`step ${step.id} is not measured: ${observed.reason}`)
      }
      results.push({
        id: step.id,
        route: step.route,
        entries: drained.entries,
        totalInteractionCount: drained.totalInteractionCount,
      })
    }

    const record = buildLabMetricsRecord({
      kind: "inp",
      environment: {
        baseUrl: origin,
        browser: browser.version(),
        throttling: CDP_SLOW_4G_CPU_4X,
        authenticated,
        viewport: { ...MOBILE_VIEWPORT, deviceScaleFactor: MOBILE_DEVICE_SCALE_FACTOR },
      },
      summary: summarizeInpMeasurements(results),
      measurements: { interactions: results },
    })

    const validation = validateInpRecord(record, { requiresAuth: authenticated })
    if (!validation.ok) {
      throw new Error(`invalid INP record: ${validation.reason}`)
    }
    await writeLabMetricsRecord(outPath, record)
    return record
  } finally {
    if (cdp) {
      await clearLabThrottling(cdp).catch(() => {})
      await cdp.detach().catch(() => {})
    }
    await signOutQuietly(signOut)
    if (browser) {
      await browser.close().catch(() => {})
    }
  }
}

async function main() {
  const { baseUrl, outPath } = parseCliArgs(process.argv.slice(2))
  const record = await runLabInpMeasurement({
    baseUrl,
    outPath,
    credentials: readLabCredentials(process.env),
  })
  process.stdout.write(`${outPath} (${record.notice})\n`)
}

const __filename = fileURLToPath(import.meta.url)
const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : ""
if (
  invokedPath &&
  (process.platform === "win32"
    ? invokedPath.toLowerCase() === __filename.toLowerCase()
    : invokedPath === __filename)
) {
  main()
    .then(() => {
      process.exit(0)
    })
    .catch((error) => {
      const detail = error instanceof Error ? error.message : String(error)
      process.stderr.write(`[lab-inp-measure] fatal: ${detail}\n`)
      process.exit(1)
    })
}
