import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"

import {
  assessInpStep,
  buildInpInteractionPlan,
  drainInpInPage,
  installInpObserverInPage,
  parseCliArgs,
  runLabInpMeasurement,
  resetInpInPage,
  summarizeInpMeasurements,
  validateInpRecord,
} from "./lab-inp-measure.mjs"
import {
  CDP_SLOW_4G_CPU_4X,
  LAB_METRICS_FORMAT,
  LAB_METRICS_SCHEMA_VERSION,
  LAB_RECORD_NOTICE,
  aggregateInpEntries,
  applySlow4gCpu4xThrottling,
  assessPageNavigation,
  buildLabMetricsRecord,
  clearLabThrottling,
  isLoopbackHostname,
  validateLabBaseUrl,
  writeLabMetricsRecord,
} from "./lab-metrics-record.mjs"
import {
  LAB_TIMEOUTS,
  SIGNED_IN_SELECTOR,
  isAppHydratedInPage,
  readLabCredentials,
  signOutQuietly,
} from "./lab-browser.mjs"
import {
  FAKE_CREDENTIALS,
  FAKE_ORIGIN,
  FAKE_TIMEOUTS,
  createFakeLab,
  withFakeTimeline,
} from "./lab-fake-browser.mjs"

test("aggregateInpEntries handles single interaction and deduplicates by max duration", () => {
  const single = aggregateInpEntries([
    {
      interactionId: 7,
      name: "click",
      duration: 120,
      startTime: 100,
      processingStart: 120,
      processingEnd: 170,
    },
  ])
  assert.equal(single.inpMs, 120)
  assert.equal(single.worstMs, 120)
  assert.equal(single.medianMs, 120)
  assert.equal(single.interactionCount, 1)
  assert.deepEqual(single.interactions, [
    {
      interactionId: 7,
      name: "click",
      durationMs: 120,
      inputDelayMs: 20,
      processingDurationMs: 50,
      presentationDelayMs: 50,
    },
  ])

  const grouped = aggregateInpEntries([
    { interactionId: 10, name: "pointerdown", duration: 40 },
    {
      interactionId: 10,
      name: "click",
      duration: 180,
      startTime: 1000,
      processingStart: 1015,
      processingEnd: 1095,
    },
    { interactionId: 10, name: "pointerup", duration: 60 },
    { interactionId: 11, name: "keydown", duration: 80 },
  ])
  assert.equal(grouped.interactionCount, 2)
  assert.equal(grouped.worstMs, 180)
  assert.equal(grouped.inpMs, 180)
  assert.equal(grouped.medianMs, 130)
  assert.deepEqual(grouped.interactions, [
    {
      interactionId: 10,
      name: "click",
      durationMs: 180,
      inputDelayMs: 15,
      processingDurationMs: 80,
      presentationDelayMs: 85,
    },
    {
      interactionId: 11,
      name: "keydown",
      durationMs: 80,
    },
  ])
})

test("aggregateInpEntries selects p98 (2nd longest) for 55 distinct interactions", () => {
  const entries = Array.from({ length: 55 }, (_, index) => ({
    interactionId: index + 1,
    name: "click",
    duration: (index + 1) * 10,
  }))
  const result = aggregateInpEntries(entries)
  assert.equal(result.interactionCount, 55)
  assert.equal(result.worstMs, 550)
  assert.equal(result.inpMs, 540)
  assert.equal(result.medianMs, 280)
  assert.equal(result.interactions.length, 55)
})

test("aggregateInpEntries handles empty/invalid entries and totalInteractionCount", () => {
  for (const input of [
    [],
    null,
    [
      { interactionId: 0, duration: 100 },
      { interactionId: -1, duration: 50 },
      { interactionId: 1.5, duration: 50 },
      { interactionId: 2, duration: -5 },
      { interactionId: 3, duration: Number.NaN },
      null,
    ],
  ]) {
    assert.deepEqual(aggregateInpEntries(input), {
      inpMs: null,
      worstMs: null,
      medianMs: null,
      interactionCount: 0,
      interactions: [],
    })
  }

  const zeroWithReported = aggregateInpEntries([], { totalInteractionCount: 120 })
  assert.equal(zeroWithReported.inpMs, null)
  assert.equal(zeroWithReported.interactionCount, 120)
  assert.deepEqual(zeroWithReported.interactions, [])

  const raisedCount = aggregateInpEntries(
    [
      { interactionId: 1, duration: 500 },
      { interactionId: 2, duration: 400 },
      { interactionId: 3, duration: 300 },
    ],
    { totalInteractionCount: 100 }
  )
  assert.equal(raisedCount.interactionCount, 100)
  assert.equal(raisedCount.worstMs, 500)
  assert.equal(raisedCount.inpMs, 300)
})

test("aggregateInpEntries records huge INP values without throwing or clamping", () => {
  const result = aggregateInpEntries([{ interactionId: 42, name: "click", duration: 1500 }])
  assert.equal(result.inpMs, 1500)
  assert.equal(result.worstMs, 1500)
  assert.equal(result.medianMs, 1500)
  assert.equal(result.interactionCount, 1)
})

test("CDP throttling helpers apply exact Slow 4G + 4x CPU settings and clear cleanly", async () => {
  const calls = []
  const fakeCdp = {
    async send(method, params) {
      calls.push(params === undefined ? [method] : [method, params])
    },
  }

  await applySlow4gCpu4xThrottling(fakeCdp)
  assert.deepEqual(calls, [
    ["Network.enable"],
    [
      "Network.emulateNetworkConditions",
      {
        offline: false,
        latency: 562.5,
        downloadThroughput: 188743,
        uploadThroughput: 86400,
        connectionType: "cellular4g",
      },
    ],
    ["Emulation.setCPUThrottlingRate", { rate: 4 }],
  ])
  assert.equal(CDP_SLOW_4G_CPU_4X.preset, "mobile-slow-4g-cpu-4x")
  assert.equal(CDP_SLOW_4G_CPU_4X.cpuSlowdownMultiplier, 4)

  calls.length = 0
  await clearLabThrottling(fakeCdp)
  assert.deepEqual(calls, [
    ["Emulation.setCPUThrottlingRate", { rate: 1 }],
    [
      "Network.emulateNetworkConditions",
      {
        offline: false,
        latency: 0,
        downloadThroughput: -1,
        uploadThroughput: -1,
        connectionType: "none",
      },
    ],
  ])
})

test("buildLabMetricsRecord and writeLabMetricsRecord round-trip atomically", async () => {
  const tempDir = await mkdtemp(path.join(tmpdir(), "lab-inp-record-"))
  try {
    const outPath = path.join(tempDir, "nested", "inp.json")
    const record = buildLabMetricsRecord({
      kind: "inp",
      environment: { baseUrl: "http://127.0.0.1:8080" },
      summary: { inpMs: 120 },
      measurements: { runs: [] },
      recordedAt: "2026-12-22T00:00:00.000Z",
    })
    await writeLabMetricsRecord(outPath, record)
    const parsed = JSON.parse(await readFile(outPath, "utf8"))
    assert.equal(parsed.format, LAB_METRICS_FORMAT)
    assert.equal(parsed.format, "browser-lab-metrics")
    assert.equal(parsed.schema_version, LAB_METRICS_SCHEMA_VERSION)
    assert.equal(parsed.schema_version, 1)
    assert.equal(parsed.notice, LAB_RECORD_NOTICE)
    assert.equal(parsed.notice, "record only, not a gate")
    assert.deepEqual(parsed, record)
  } finally {
    await rm(tempDir, { recursive: true, force: true })
  }
})

test("isLoopbackHostname accepts only loopback hosts", () => {
  for (const host of [
    "127.0.0.1",
    "127.0.0.2",
    "127.255.255.254",
    "localhost",
    "LOCALHOST",
    "::1",
    "[::1]",
  ]) {
    assert.equal(isLoopbackHostname(host), true, `expected ${host} to be loopback`)
  }

  for (const host of [
    "",
    "example.test",
    "10.0.0.1",
    "192.168.1.5",
    "0.0.0.0",
    "localhost.evil.test",
    "127.0.0.256",
    "128.0.0.1",
    "not-a-host",
  ]) {
    assert.equal(isLoopbackHostname(host), false, `expected ${host} not to be loopback`)
  }
})

test("validateLabBaseUrl accepts loopback origins and rejects bad or remote URLs", () => {
  assert.equal(validateLabBaseUrl("http://127.0.0.1:8080/foo"), "http://127.0.0.1:8080")
  assert.equal(validateLabBaseUrl("http://localhost:4173"), "http://localhost:4173")
  assert.equal(validateLabBaseUrl("http://[::1]:4173"), "http://[::1]:4173")
  assert.equal(validateLabBaseUrl("https://127.0.0.2:8443/bar"), "https://127.0.0.2:8443")

  const withUserAndPass = new URL("http://127.0.0.1:8080")
  withUserAndPass.username = "u"
  withUserAndPass.password = "p"
  const withUserOnly = new URL("https://127.0.0.1:8443")
  withUserOnly.username = "u"

  for (const invalid of [
    "",
    "not-a-url",
    "file:///etc/passwd",
    "ftp://127.0.0.1",
    "javascript:alert(1)",
    "https://example.test:8443/bar",
    "http://10.0.0.1:8080",
    "http://192.168.1.5:8080",
    "http://0.0.0.0:8080",
    "http://localhost.evil.test:8080",
    withUserAndPass.href,
    withUserOnly.href,
  ]) {
    assert.throws(() => validateLabBaseUrl(invalid))
  }
})

test("runLabInpMeasurement rejects non-loopback URL before launching browser", async () => {
  const tempDir = await mkdtemp(path.join(tmpdir(), "lab-inp-loopback-"))
  try {
    const outPath = path.join(tempDir, "inp.json")
    await assert.rejects(
      () =>
        runLabInpMeasurement({
          baseUrl: "http://192.168.1.5:8080",
          outPath,
          launchBrowser: async () => {
            throw new Error("browser must not launch")
          },
        }),
      /loopback/iu
    )
    assert.equal(existsSync(outPath), false)
  } finally {
    await rm(tempDir, { recursive: true, force: true })
  }
})

test("assessPageNavigation detects error statuses, redirects and a left origin", () => {
  const base = {
    expectedOrigin: FAKE_ORIGIN,
    expectedPathname: "/news",
    httpStatus: 200,
    actualUrl: `${FAKE_ORIGIN}/news/`,
  }
  assert.equal(assessPageNavigation(base).ok, true)
  for (const [override, reason] of [
    [{ httpStatus: null }, /no HTTP status/u],
    [{ httpStatus: 503 }, /503/u],
    [{ actualUrl: `${FAKE_ORIGIN}/login` }, /login/u],
    [{ actualUrl: `${FAKE_ORIGIN}/events` }, /unexpected pathname/u],
    [{ actualUrl: "https://example.org/news" }, /left/u],
    [{ actualUrl: "not a url" }, /no readable URL/u],
  ]) {
    const outcome = assessPageNavigation({ ...base, ...override })
    assert.equal(outcome.ok, false)
    assert.match(outcome.reason, reason)
  }
})

test("assessInpStep refuses a missing observer and a step nobody observed", () => {
  const entry = { interactionId: 3, duration: 24 }
  assert.equal(assessInpStep({ supported: true, entries: [entry] }).ok, true)
  assert.equal(assessInpStep({ supported: false, entries: [entry] }).ok, false)
  assert.equal(assessInpStep(undefined).ok, false)
  assert.equal(assessInpStep({ supported: true, entries: [] }).ok, false)
  assert.equal(
    assessInpStep({ supported: true, entries: [{ interactionId: 0, duration: 8 }] }).ok,
    false
  )
})

const eventEntry = (interactionId, duration, entryType = "event") => ({
  name: entryType === "event" ? "click" : "pointerdown",
  entryType,
  interactionId,
  startTime: 100 + interactionId,
  duration,
  processingStart: 101 + interactionId,
  processingEnd: 102 + interactionId,
})

test("the INP observers capture both entry types, from before and after their start", () => {
  withFakeTimeline(["event", "first-input"], (timeline) => {
    const early = [eventEntry(1, 24), eventEntry(2, 8, "first-input")]
    for (const entry of early) timeline.emit(entry)
    installInpObserverInPage()
    const late = eventEntry(3, 16)
    timeline.emit(late)
    timeline.emit(eventEntry(4, 8))
    const seen = drainInpInPage().entries.sort((a, b) => a.interactionId - b.interactionId)
    assert.deepEqual(seen, [...early, late])
  })
})

test("the INP observer drops what came before the reset and reports missing support", () => {
  withFakeTimeline(["event", "first-input"], (timeline) => {
    installInpObserverInPage()
    timeline.emit(eventEntry(1, 5000))
    timeline.deliver()
    timeline.emit(eventEntry(2, 4000))
    resetInpInPage()
    timeline.emit(eventEntry(3, 24))
    const drained = drainInpInPage()
    assert.equal(drained.supported, true)
    assert.deepEqual(
      drained.entries.map((item) => item.interactionId),
      [3]
    )
  })
  withFakeTimeline(["layout-shift"], () => {
    installInpObserverInPage()
    assert.equal(drainInpInPage().supported, false)
  })
})

test("validateInpRecord rejects empty or unauthenticated records and accepts high INP", () => {
  assert.equal(
    validateInpRecord(
      {
        summary: { overall: { inpMs: 2500, interactionCount: 2 } },
        environment: { authenticated: true },
      },
      { requiresAuth: true }
    ).ok,
    true
  )

  for (const [record, options] of [
    [
      {
        summary: { overall: { inpMs: null, interactionCount: 1 } },
        environment: { authenticated: true },
      },
      { requiresAuth: true },
    ],
    [
      {
        summary: { overall: { inpMs: 120, interactionCount: 0 } },
        environment: { authenticated: true },
      },
      { requiresAuth: true },
    ],
    [
      {
        summary: { overall: { inpMs: 120, interactionCount: 2 } },
        environment: { authenticated: false },
      },
      { requiresAuth: true },
    ],
  ]) {
    const outcome = validateInpRecord(record, options)
    assert.equal(outcome.ok, false)
    assert.ok(typeof outcome.reason === "string" && outcome.reason.length > 0)
  }
})

async function measure(options = {}, { credentials = FAKE_CREDENTIALS } = {}) {
  const lab = createFakeLab(options)
  const directory = await mkdtemp(path.join(tmpdir(), "lab-inp-"))
  const outPath = path.join(directory, "inp.json")
  try {
    const record = await runLabInpMeasurement({
      baseUrl: FAKE_ORIGIN,
      outPath,
      credentials,
      launchBrowser: lab.launchBrowser,
      timeouts: FAKE_TIMEOUTS,
    })
    return { lab, record, saved: JSON.parse(await readFile(outPath, "utf8")) }
  } catch (error) {
    assert.equal(existsSync(outPath), false, "a failed run must not write a record")
    error.lab = lab
    throw error
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

test("a signed-in run measures hydrated, throttled pages a signed-in user can open", async () => {
  const { lab, record, saved } = await measure()
  assert.equal(record.environment.authenticated, true)
  assert.equal(saved.notice, "record only, not a gate")
  // 950 ms is what the fake reports under throttling; 5000 ms is left over from the load.
  assert.equal(saved.summary.overall.inpMs, 950)
  assert.equal(saved.summary.overall.worstMs, 950)
  assert.ok(lab.log.filter((item) => item.type === "click").every((item) => item.hydrated))
  const visited = lab.log.filter((item) => item.type === "goto").map((item) => item.path)
  assert.deepEqual(
    [...new Set(visited)],
    ["/news", "/dashboard", "/events", "/schedule"],
    "a signed-in user cannot open /login"
  )
  const latency = lab.log.find((item) => item.method === "Network.emulateNetworkConditions")
  assert.equal(latency.params.latency, CDP_SLOW_4G_CPU_4X.latencyMs)
  assert.ok(lab.log.indexOf(latency) < lab.log.findIndex((item) => item.type === "goto"))
  assert.equal(lab.log.find((item) => item.type === "context").options.serviceWorkers, "block")
  assert.equal(lab.isLoggedIn(), false, "the run signs its session out")
})

test("the password goes to the API without redirects and never into a page", async () => {
  const { lab } = await measure()
  const requests = lab.log.filter((item) => item.type === "get" || item.type === "post")
  assert.ok(requests.length >= 3)
  assert.ok(requests.every((item) => item.init.maxRedirects === 0))
  const carriers = lab.log.filter((item) =>
    JSON.stringify(item).includes(FAKE_CREDENTIALS.password)
  )
  assert.deepEqual(
    carriers.map((item) => item.url),
    [`${FAKE_ORIGIN}/api/v1/auth/login/json`]
  )
})

test("a signed-out run measures only the login page", async () => {
  const { record } = await measure({}, { credentials: null })
  assert.equal(record.environment.authenticated, false)
  assert.deepEqual(
    record.measurements.interactions.map((item) => item.route),
    ["/login", "/login"]
  )
})

test("a run that cannot measure fails without a record", async () => {
  for (const [options, reason] of [
    [{ loginStatus: 401 }, /sign-in failed/u],
    [{ usersMeStatus: 401 }, /sign-in failed/u],
    [{ gotoError: new Error("net::ERR_CONNECTION_REFUSED") }, /CONNECTION_REFUSED/u],
    [{ navStatus: 503 }, /503/u],
    [{ neverHydrates: true }, /did not hydrate/u],
    [{ hidden: ["#navbar-account-btn"] }, /does not show a signed-in user/u],
    [{ redirects: { "/news": `${FAKE_ORIGIN}/login` } }, /redirected to \/login/u],
    [{ redirects: { "/news": "http://192.0.2.1/news" } }, /left http/u],
    [{ inpUnsupported: true }, /observer is missing/u],
    [{ silentSelectors: ["main .news-category-bar button:not([aria-current])"] }, /not measured/u],
    [{ deadClicks: true }, /had no visible effect/u],
    [{ lateRedirects: { "/news": `${FAKE_ORIGIN}/login` } }, /redirected to \/login/u],
  ]) {
    await assert.rejects(() => measure(options), reason, JSON.stringify(options))
  }
})

test("every click and every typed text must change something", async () => {
  for (const selector of [
    "main .news-category-bar button:not([aria-current])",
    "#navbar-account-btn",
    'button[aria-controls="mobile-drawer"]',
    'main [role="tab"][aria-selected="false"]',
  ]) {
    await assert.rejects(
      () => measure({ deadSelectors: [selector] }),
      /had no visible effect/u,
      selector
    )
  }
  for (const selector of [
    'input[type="email"], input[name="email"]',
    'input[type="password"], input[name="password"]',
  ]) {
    await assert.rejects(
      () => measure({ deadSelectors: [selector] }, { credentials: null }),
      /had no visible effect/u,
      selector
    )
  }
})

test("no step clicks a tab or a chip that is already selected, on any weekday", async () => {
  for (let selectedTab = 0; selectedTab < 7; selectedTab += 1) {
    const { lab } = await measure({ selectedTab })
    const clicks = lab.log.filter((item) => item.type === "click")
    assert.equal(clicks.length, 5)
    assert.ok(clicks.every((item) => item.before["aria-selected"] !== "true"))
    assert.ok(clicks.every((item) => item.before["aria-current"] === undefined))
  }
})

test("a step whose control is already in the target state fails the run", async () => {
  await assert.rejects(
    () => measure({ menusOpen: true }),
    /step navbar-account-menu could not be performed: the control is already in the target state/u
  )
})

test("a run whose session check fails signs the session out again", async () => {
  const failure = await measure({ usersMeStatus: 500 }).catch((error) => error)
  assert.match(failure.message, /sign-in failed.*500/u)
  assert.ok(failure.lab.log.some((item) => item.url?.endsWith("/api/v1/auth/logout")))
  assert.equal(failure.lab.isLoggedIn(), false)
})

test("an existing record is never overwritten", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "lab-inp-"))
  const outPath = path.join(directory, "inp.json")
  try {
    await writeFile(outPath, "raw record")
    const lab = createFakeLab()
    await assert.rejects(
      () =>
        runLabInpMeasurement({
          baseUrl: FAKE_ORIGIN,
          outPath,
          launchBrowser: lab.launchBrowser,
          timeouts: FAKE_TIMEOUTS,
        }),
      /refusing to overwrite/u
    )
    assert.equal(lab.launches(), 0, "nothing is measured that could not be written")
    // Also when the record appears while the run measures.
    await assert.rejects(() => writeLabMetricsRecord(outPath, {}), /refusing to overwrite/u)
    assert.equal(await readFile(outPath, "utf8"), "raw record")
    assert.deepEqual(await readdir(directory), ["inp.json"])
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test("a failed sign-in never repeats the password or the address", async () => {
  const loginError = new Error(`fill("${FAKE_CREDENTIALS.password}") for ${FAKE_CREDENTIALS.email}`)
  const failure = await measure({ loginError }).catch((error) => error)
  assert.match(failure.message, /sign-in failed/u)
  for (const secret of Object.values(FAKE_CREDENTIALS)) {
    assert.equal(`${failure.message}${failure.stack}`.includes(secret), false)
  }
  assert.equal(failure.cause, undefined)
})

test("readLabCredentials takes both variables or neither", () => {
  assert.equal(readLabCredentials({}), undefined)
  assert.deepEqual(
    readLabCredentials({ LAB_USER_EMAIL: "a@example.test", LAB_USER_PASSWORD: "x" }),
    { email: "a@example.test", password: "x" }
  )
  assert.throws(() => readLabCredentials({ LAB_USER_EMAIL: "a@example.test" }), /both/u)
  assert.throws(() => readLabCredentials({ LAB_USER_PASSWORD: "x" }), /both/u)
})

test("the hydration sign, the signed-in control and the lab timeouts", async () => {
  globalThis.__APP_HYDRATED = true
  assert.equal(isAppHydratedInPage(), true)
  delete globalThis.__APP_HYDRATED
  assert.equal(isAppHydratedInPage(), false)
  assert.equal(SIGNED_IN_SELECTOR, "#navbar-account-btn")
  assert.ok(LAB_TIMEOUTS.navigationMs >= 60_000 && LAB_TIMEOUTS.actionMs >= 30_000)

  const warnings = []
  await signOutQuietly(null, (line) => warnings.push(line))
  await signOutQuietly(
    async () => {
      throw new Error("offline")
    },
    (line) => warnings.push(line)
  )
  assert.equal(warnings.length, 1)
})

test("parseCliArgs parses required/optional flags and rejects invalid input", () => {
  const outPath = path.join(tmpdir(), "lab-inp.json")
  const parsed = parseCliArgs(["--base-url", "http://127.0.0.1:8080/foo", "--out", outPath])
  assert.equal(parsed.baseUrl, "http://127.0.0.1:8080")
  assert.equal(parsed.outPath, outPath)

  assert.throws(() => parseCliArgs([]))
  assert.throws(() => parseCliArgs(["--out", outPath]))
  assert.throws(() => parseCliArgs(["--base-url", "http://127.0.0.1:8080", "--unknown-flag"]))
  assert.throws(() => parseCliArgs(["--base-url", "ftp://127.0.0.1:8080"]))
})

test("buildInpInteractionPlan keeps the signed-out and signed-in pages apart", () => {
  const signedOut = buildInpInteractionPlan(false)
  assert.ok(signedOut.length > 0 && signedOut.every((step) => step.route === "/login"))
  const signedIn = buildInpInteractionPlan(true)
  assert.ok(signedIn.every((step) => step.route !== "/login"))
  assert.deepEqual(
    signedIn.filter((step) => step.effect.attribute === "aria-expanded").map((step) => step.id),
    ["navbar-account-menu", "mobile-drawer-toggle"]
  )
})

test("summarizeInpMeasurements aggregates results without throwing on high INP", () => {
  const emptySummary = summarizeInpMeasurements([])
  assert.equal(emptySummary.overall.inpMs, null)
  assert.equal(emptySummary.overall.worstMs, null)
  assert.equal(emptySummary.overall.interactionCount, 0)
  assert.deepEqual(emptySummary.byInteraction, [])

  const summary = summarizeInpMeasurements([
    {
      id: "login-email-input",
      route: "/login",
      entries: [{ interactionId: 1, name: "keydown", duration: 120 }],
      totalInteractionCount: 1,
    },
    {
      id: "events-filter-click",
      route: "/events",
      entries: [{ interactionId: 2, name: "click", duration: 900 }],
      totalInteractionCount: 1,
    },
  ])
  assert.equal(summary.overall.inpMs, 900)
  assert.equal(summary.overall.worstMs, 900)
  assert.equal(summary.overall.interactionCount, 2)
  assert.equal(summary.byInteraction.length, 2)
  assert.equal(summary.byInteraction[0].id, "login-email-input")
  assert.equal(summary.byInteraction[0].route, "/login")
  assert.equal(summary.byInteraction[0].inpMs, 120)
  assert.equal(summary.byInteraction[1].id, "events-filter-click")
  assert.equal(summary.byInteraction[1].route, "/events")
  assert.equal(summary.byInteraction[1].inpMs, 900)
})
