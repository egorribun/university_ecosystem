import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"

import {
  LAB_METRICS_FORMAT,
  LAB_METRICS_SCHEMA_VERSION,
  LAB_RECORD_NOTICE,
  aggregateClsEntries,
  aggregateFrameGaps,
  aggregateLongTasks,
  assessQuiescence,
  writeLabMetricsRecord,
} from "./lab-metrics-record.mjs"
import {
  FAKE_CREDENTIALS,
  FAKE_ORIGIN,
  FAKE_TIMEOUTS,
  createFakeLab,
  withFakeTimeline,
} from "./lab-fake-browser.mjs"
import {
  assessMapPageContent,
  assessNavbarPageContent,
  assessZoomChange,
  buildMapLongTaskMeasurement,
  buildNavbarClsMeasurement,
  buildNavbarMapLabRecord,
  drainClsInPage,
  installClsObserverInPage,
  parseCliArgs,
  runNavbarMapLabMeasurement,
  startLongTasksInPage,
  stopLongTasksInPage,
  validateNavbarMapRecord,
} from "./lab-navbar-map-measure.mjs"

test("aggregateClsEntries filters recent input, windows CLS, and never throws", () => {
  assert.deepEqual(aggregateClsEntries([]), {
    totalCls: 0,
    sessionWindowCls: 0,
    shiftCount: 0,
    maxShift: 0,
  })

  const windowed = aggregateClsEntries([
    { value: 0.05, startTime: 0, hadRecentInput: false },
    { value: 0.04, startTime: 800, hadRecentInput: false },
    { value: 0.5, startTime: 900, hadRecentInput: true },
    { value: 0.12, startTime: 2000, hadRecentInput: false },
    { value: 0.06, startTime: 2900, hadRecentInput: false },
  ])
  assert.ok(Math.abs(windowed.totalCls - 0.27) < 1e-9)
  assert.ok(Math.abs(windowed.sessionWindowCls - 0.18) < 1e-9)
  assert.equal(windowed.shiftCount, 4)
  assert.equal(windowed.maxShift, 0.12)

  const cappedWindow = aggregateClsEntries([
    { value: 0.02, startTime: 0, hadRecentInput: false },
    { value: 0.02, startTime: 900, hadRecentInput: false },
    { value: 0.02, startTime: 1800, hadRecentInput: false },
    { value: 0.02, startTime: 2700, hadRecentInput: false },
    { value: 0.02, startTime: 3600, hadRecentInput: false },
    { value: 0.02, startTime: 4500, hadRecentInput: false },
    { value: 0.02, startTime: 5400, hadRecentInput: false },
  ])
  assert.ok(Math.abs(cappedWindow.totalCls - 0.14) < 1e-9)
  // A span of five seconds closes the window, so does a gap of one second.
  assert.ok(Math.abs(cappedWindow.sessionWindowCls - 0.12) < 1e-9)
  const spaced = aggregateClsEntries([
    { value: 0.04, startTime: 0 },
    { value: 0.03, startTime: 1000 },
  ])
  assert.equal(spaced.sessionWindowCls, 0.04)
  const spanned = aggregateClsEntries(
    [0, 900, 1800, 2700, 3600, 4500, 5000].map((startTime) => ({ value: 0.01, startTime }))
  )
  assert.ok(Math.abs(spanned.sessionWindowCls - 0.06) < 1e-9)

  const highCls = aggregateClsEntries([{ value: 0.35, startTime: 100, hadRecentInput: false }])
  assert.equal(highCls.totalCls, 0.35)
  assert.equal(highCls.sessionWindowCls, 0.35)
  assert.equal(highCls.shiftCount, 1)
  assert.equal(highCls.maxShift, 0.35)
})

test("aggregateFrameGaps computes stats on ordered frames and throws on out-of-order input", () => {
  assert.deepEqual(aggregateFrameGaps([]), {
    frameCount: 0,
    gapCount: 0,
    medianGapMs: null,
    p95GapMs: null,
    maxGapMs: null,
  })
  assert.deepEqual(aggregateFrameGaps([16.7]), {
    frameCount: 1,
    gapCount: 0,
    medianGapMs: null,
    p95GapMs: null,
    maxGapMs: null,
  })

  const stats = aggregateFrameGaps([0, 16, 32, 48, 228])
  assert.equal(stats.frameCount, 5)
  assert.equal(stats.gapCount, 4)
  assert.equal(stats.medianGapMs, 16)
  assert.equal(stats.p95GapMs, 180)
  assert.equal(stats.maxGapMs, 180)

  assert.throws(() => aggregateFrameGaps([100, 90]), RangeError)
})

test("aggregateLongTasks aggregates numeric and object samples without throwing", () => {
  assert.deepEqual(aggregateLongTasks([]), {
    count: 0,
    countAtOrAboveThreshold: 0,
    thresholdMs: 50,
    maxDurationMs: null,
    totalBlockingTimeMs: 0,
    medianDurationMs: null,
    p95DurationMs: null,
  })

  const subThreshold = aggregateLongTasks([12, 49])
  assert.equal(subThreshold.count, 2)
  assert.equal(subThreshold.countAtOrAboveThreshold, 0)
  assert.equal(subThreshold.totalBlockingTimeMs, 0)
  assert.equal(subThreshold.maxDurationMs, 49)

  const numeric = aggregateLongTasks([30, 85, 120])
  assert.deepEqual(numeric, {
    count: 3,
    countAtOrAboveThreshold: 2,
    thresholdMs: 50,
    maxDurationMs: 120,
    totalBlockingTimeMs: 105,
    medianDurationMs: 85,
    p95DurationMs: 120,
  })

  const objects = aggregateLongTasks([{ duration: 30 }, { duration: 85 }, { duration: 120 }])
  assert.deepEqual(objects, numeric)
})

test("buildNavbarClsMeasurement keeps reference limits non-gating for high CLS and gaps", () => {
  const rects = {
    initial: { top: 0, height: 64 },
    compact: { top: 0, height: 64 },
    final: { top: 0, height: 64 },
  }
  const measurement = buildNavbarClsMeasurement({
    desktop: {
      clsEntries: [{ value: 0.25, startTime: 100, hadRecentInput: false }],
      scrollTimestamps: [0, 16, 176],
    },
    mobile: { clsEntries: [], scrollTimestamps: [0, 16, 32] },
    rects,
  })
  assert.equal(measurement.desktop.cls.sessionWindowCls, 0.25)
  assert.equal(measurement.mobile.cls.sessionWindowCls, 0)
  assert.equal(measurement.desktop.scroll.maxGapMs, 160)
  assert.equal(measurement.mobile.scroll.maxGapMs, 16)
  assert.deepEqual(measurement.rects, rects)
  assert.deepEqual(measurement.referenceLimits, {
    cls: 0.1,
    frameGapMs: 100,
    notice: "reference only, not a gate",
  })
})

test("buildMapLongTaskMeasurement keeps reference limits non-gating for long tasks", () => {
  const measurement = buildMapLongTaskMeasurement({
    firstLoadDesktopSamples: [{ duration: 64 }, { duration: 215 }],
    firstLoadMobileSamples: [],
    buttonZoomSamples: [{ duration: 30 }, { duration: 85 }],
    gestureZoomDesktopSamples: [{ duration: 120 }],
    gestureZoomMobileSamples: [],
  })
  assert.equal(measurement.firstLoadDesktop.countAtOrAboveThreshold, 2)
  assert.equal(measurement.firstLoadDesktop.maxDurationMs, 215)
  assert.equal(measurement.firstLoadDesktop.totalBlockingTimeMs, 179)
  assert.equal(measurement.firstLoadMobile.count, 0)
  assert.equal(measurement.firstLoadMobile.maxDurationMs, null)
  assert.equal(measurement.buttonZoom.countAtOrAboveThreshold, 1)
  assert.equal(measurement.buttonZoom.maxDurationMs, 85)
  assert.equal(measurement.buttonZoom.totalBlockingTimeMs, 35)
  assert.equal(measurement.gestureZoomDesktop.countAtOrAboveThreshold, 1)
  assert.equal(measurement.gestureZoomDesktop.maxDurationMs, 120)
  assert.equal(measurement.gestureZoomDesktop.totalBlockingTimeMs, 70)
  assert.equal(measurement.gestureZoomMobile.count, 0)
  assert.equal(measurement.gestureZoomMobile.countAtOrAboveThreshold, 0)
  assert.equal(measurement.gestureZoomMobile.maxDurationMs, null)
  assert.deepEqual(measurement.referenceLimits, {
    longTaskMs: 50,
    notice: "reference only, not a gate",
  })
})

test("buildNavbarMapLabRecord and writeLabMetricsRecord round-trip of the record schema", async () => {
  const tempDir = await mkdtemp(path.join(tmpdir(), "lab-navbar-map-"))
  try {
    const outPath = path.join(tempDir, "nested", "navbar-map.json")
    const navbar = buildNavbarClsMeasurement({
      desktop: {
        clsEntries: [{ value: 0.02, startTime: 50 }],
        scrollTimestamps: [0, 16, 32],
      },
      mobile: { clsEntries: [], scrollTimestamps: [0, 16, 32] },
      rects: { initial: { top: 0, height: 64 } },
    })
    const map = buildMapLongTaskMeasurement({
      firstLoadDesktopSamples: [{ duration: 70 }],
      firstLoadMobileSamples: [],
      buttonZoomSamples: [{ duration: 25 }],
      gestureZoomDesktopSamples: [{ duration: 60 }],
      gestureZoomMobileSamples: [],
    })
    const record = buildNavbarMapLabRecord({
      environment: { baseUrl: "http://127.0.0.1:8080", flow: "all" },
      navbar,
      map,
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
    assert.equal(parsed.recorded_at, "2026-12-22T00:00:00.000Z")
    assert.deepEqual(parsed, record)
  } finally {
    await rm(tempDir, { recursive: true, force: true })
  }
})

test("parseCliArgs validates --base-url, --out, --flow, and rejects invalid flags", () => {
  const outPath = path.join(tmpdir(), "lab-navbar-map.json")
  const defaults = parseCliArgs(["--base-url", "http://127.0.0.1:8080/x", "--out", outPath])
  assert.equal(defaults.baseUrl, "http://127.0.0.1:8080")
  assert.equal(defaults.outPath, outPath)
  assert.equal(defaults.flow, "all")

  for (const flow of ["all", "navbar", "map"]) {
    const parsed = parseCliArgs(["--base-url", "http://127.0.0.1:8080", "--flow", flow])
    assert.equal(parsed.flow, flow)
  }

  assert.throws(() => parseCliArgs([]))
  assert.throws(() => parseCliArgs(["--out", outPath]))
  assert.throws(() => parseCliArgs(["--base-url", "http://127.0.0.1:8080", "--flow", "invalid"]))
  assert.throws(() => parseCliArgs(["--base-url", "http://127.0.0.1:8080", "--unknown"]))
  assert.throws(() => parseCliArgs(["--base-url", "ftp://127.0.0.1:8080"]))
})

test("assessQuiescence increments stable polls and resets on pending work or revision change", () => {
  assert.deepEqual(
    assessQuiescence({
      pendingCount: 0,
      currentRevision: 3,
      lastRevision: 3,
      stablePolls: 0,
      requiredStablePolls: 2,
    }),
    { nextStablePolls: 1, settled: false }
  )
  assert.deepEqual(
    assessQuiescence({
      pendingCount: 0,
      currentRevision: 3,
      lastRevision: 3,
      stablePolls: 1,
      requiredStablePolls: 2,
    }),
    { nextStablePolls: 2, settled: true }
  )
  assert.deepEqual(
    assessQuiescence({
      pendingCount: 1,
      currentRevision: 3,
      lastRevision: 3,
      stablePolls: 1,
      requiredStablePolls: 2,
    }),
    { nextStablePolls: 0, settled: false }
  )
  assert.deepEqual(
    assessQuiescence({
      pendingCount: 0,
      currentRevision: 4,
      lastRevision: 3,
      stablePolls: 1,
      requiredStablePolls: 2,
    }),
    { nextStablePolls: 0, settled: false }
  )
})

test("assessNavbarPageContent accepts loaded content and rejects empty states", () => {
  const valid = {
    newsItemCount: 1,
    mainTextLength: 40,
    mainHeight: 900,
    navbarHeight: 64,
    scrollRange: 300,
  }
  assert.equal(assessNavbarPageContent(valid).ok, true)
  for (const key of Object.keys(valid)) {
    const outcome = assessNavbarPageContent({ ...valid, [key]: 0 })
    assert.equal(outcome.ok, false, key)
    assert.ok(outcome.reason)
  }
})

test("assessMapPageContent needs a sized canvas and the zoom control", () => {
  const valid = { canvasBox: { width: 800, height: 600 }, zoomButtonVisible: true }
  assert.equal(assessMapPageContent(valid).ok, true)
  for (const override of [
    { canvasBox: null },
    { canvasBox: { width: 0, height: 600 } },
    { canvasBox: { width: 800, height: 0 } },
    { zoomButtonVisible: false },
  ]) {
    assert.equal(assessMapPageContent({ ...valid, ...override }).ok, false)
  }
})

test("assessZoomChange accepts only movement in the asked direction", () => {
  assert.equal(assessZoomChange({ before: 17, after: 18, direction: "in" }), true)
  assert.equal(assessZoomChange({ before: 17, after: 16, direction: "out" }), true)
  assert.equal(assessZoomChange({ before: 17, after: 17, direction: "in" }), false)
  assert.equal(assessZoomChange({ before: 17, after: 16, direction: "in" }), false)
  assert.equal(assessZoomChange({ before: Number.NaN, after: 18, direction: "in" }), false)
})

test("validateNavbarMapRecord needs every view, and high values stay non-gating", () => {
  const view = { scroll: { frameCount: 3 }, cls: { sessionWindowCls: 9 } }
  const task = { count: 40 }
  const record = () =>
    structuredClone({
      environment: { authenticated: true },
      measurements: {
        navbar: { desktop: view, mobile: view },
        map: {
          firstLoadDesktop: task,
          firstLoadMobile: task,
          buttonZoom: task,
          gestureZoomDesktop: task,
          gestureZoomMobile: task,
        },
      },
    })
  assert.ok(validateNavbarMapRecord(record(), { requiresAuth: true }))
  for (const damage of [
    (item) => (item.environment.authenticated = false),
    (item) => (item.measurements.navbar.mobile.scroll.frameCount = 0),
    (item) => delete item.measurements.navbar.mobile.cls,
    (item) => delete item.measurements.map.firstLoadDesktop,
    (item) => delete item.measurements.map.firstLoadMobile,
    (item) => delete item.measurements.map.gestureZoomMobile,
  ]) {
    const damaged = record()
    damage(damaged)
    assert.throws(() => validateNavbarMapRecord(damaged, { requiresAuth: true }))
  }
  assert.throws(() => validateNavbarMapRecord(null))
  assert.throws(() => validateNavbarMapRecord(record(), { flow: "other" }))
  assert.throws(() => buildMapLongTaskMeasurement({}), /missing/u)
  assert.throws(
    () =>
      buildMapLongTaskMeasurement({
        buttonZoomSamples: [],
        gestureZoomDesktopSamples: [],
        gestureZoomMobileSamples: [],
      }),
    /missing/u,
    "a zoom-only run is not a complete map measurement"
  )
})

const shift = (value, startTime, hadRecentInput = false) => ({
  entryType: "layout-shift",
  value,
  startTime,
  hadRecentInput,
})
const longTask = (startTime, duration) => ({ entryType: "longtask", startTime, duration })

test("the CLS observer keeps the shifts of the load and every captured field", () => {
  withFakeTimeline(["layout-shift", "longtask"], (timeline) => {
    timeline.emit(shift(0.1, 1))
    installClsObserverInPage()
    timeline.emit(shift(0.3, 2, true))
    timeline.deliver()
    timeline.emit(shift(0.2, 3))
    const cls = drainClsInPage()
    assert.equal(cls.supported, true)
    assert.deepEqual(
      cls.entries,
      [shift(0.1, 1), shift(0.3, 2, true), shift(0.2, 3)].map(
        ({ value, startTime, hadRecentInput }) => ({ value, startTime, hadRecentInput })
      )
    )
  })
})

test("long tasks are counted from the start of the measurement only", () => {
  withFakeTimeline(["layout-shift", "longtask"], (timeline) => {
    timeline.emit(longTask(1, 500))
    assert.equal(startLongTasksInPage(), true)
    timeline.emit(longTask(2, 70))
    timeline.deliver()
    timeline.emit(longTask(3, 90))
    assert.deepEqual(stopLongTasksInPage(), {
      supported: true,
      samples: [
        { startTime: 2, duration: 70 },
        { startTime: 3, duration: 90 },
      ],
    })
    assert.equal(stopLongTasksInPage().supported, false)
  })
  withFakeTimeline(["event"], () => {
    installClsObserverInPage()
    assert.equal(drainClsInPage().supported, false)
    assert.equal(startLongTasksInPage(), false)
  })
})

async function measure(options = {}, { flow = "all", credentials = FAKE_CREDENTIALS } = {}) {
  const lab = createFakeLab(options)
  const directory = await mkdtemp(path.join(tmpdir(), "lab-navbar-map-"))
  const outPath = path.join(directory, "navbar-map.json")
  try {
    const record = await runNavbarMapLabMeasurement({
      baseUrl: FAKE_ORIGIN,
      outPath,
      flow,
      credentials,
      launchBrowser: lab.launchBrowser,
      timeouts: FAKE_TIMEOUTS,
    })
    return { lab, record, saved: JSON.parse(await readFile(outPath, "utf8")) }
  } catch (error) {
    assert.equal(existsSync(outPath), false, "a failed run must not write a record")
    throw error
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

test("runNavbarMapLabMeasurement rejects a non-loopback base URL before the browser", async () => {
  const lab = createFakeLab()
  await assert.rejects(
    () =>
      runNavbarMapLabMeasurement({
        baseUrl: "http://192.0.2.1:8080",
        outPath: path.join(tmpdir(), "never.json"),
        credentials: FAKE_CREDENTIALS,
        launchBrowser: lab.launchBrowser,
      }),
    /loopback/u
  )
  assert.equal(lab.launches(), 0)
})

test("both pages need a signed-in user, so no credentials means no run", async () => {
  await assert.rejects(() => measure({}, { credentials: null }), /signed-in user/u)
})

test("CLS covers the scripted scroll on both widths and every zoom is measured", async () => {
  const { lab, saved } = await measure()
  // The load shift (0.01) and the scroll shift (0.2) are in separate session windows.
  assert.equal(saved.summary.navbar.desktopCls, 0.2)
  assert.equal(saved.summary.navbar.mobileCls, 0.2)
  assert.equal(saved.summary.map.buttonZoomCountAtOrAbove50ms, 3)
  assert.equal(saved.summary.map.gestureDesktopCountAtOrAbove50ms, 3)
  assert.equal(saved.summary.map.gestureMobileCountAtOrAbove50ms, 3)
  const settled = { top: 0, height: 64 }
  assert.deepEqual(saved.measurements.navbar.rects.initial, settled)
  assert.deepEqual(saved.measurements.navbar.rects.final, settled)
  assert.equal(saved.environment.authenticated, true)
  assert.equal(lab.log.find((item) => item.type === "context").options.serviceWorkers, "block")
  assert.equal(lab.isLoggedIn(), false, "the run signs its session out")
})

test("the first load is observed from its navigation on, at both widths", async () => {
  const { lab, saved } = await measure({}, { flow: "map" })
  const loads = lab.log.filter((item) => item.type === "goto" && item.path === "/map")
  // The zoom loads that follow keep their own window, which starts on a settled map.
  assert.deepEqual(
    loads.map(({ width, observed }) => ({ width, observed })),
    [
      { width: 1440, observed: true },
      { width: 390, observed: true },
      { width: 1440, observed: false },
      { width: 1440, observed: false },
      { width: 390, observed: false },
    ]
  )
  assert.equal(saved.summary.map.firstLoadDesktopCountAtOrAbove50ms, 2)
  assert.equal(saved.summary.map.firstLoadDesktopMaxDurationMs, 210)
  assert.equal(saved.summary.map.firstLoadMobileCountAtOrAbove50ms, 2)
  assert.equal(saved.summary.map.firstLoadMobileMaxDurationMs, 240)
  assert.equal(saved.measurements.map.firstLoadDesktop.totalBlockingTimeMs, 185)
  assert.equal(saved.measurements.map.firstLoadMobile.totalBlockingTimeMs, 215)
  assert.equal(saved.summary.map.buttonZoomCountAtOrAbove50ms, 3)
})

test("a navbar or map run that cannot measure fails without a record", async () => {
  for (const [options, reason] of [
    [{ loginStatus: 401 }, /sign-in failed/u],
    [{ neverHydrates: true }, /did not hydrate/u],
    [{ redirects: { "/news": `${FAKE_ORIGIN}/login` } }, /redirected to \/login/u],
    [{ lateRedirects: { "/news": `${FAKE_ORIGIN}/login` } }, /redirected to \/login/u],
    [{ newsItems: 0 }, /shows no news item/u],
    [{ mainTextLength: 0 }, /main content is empty/u],
    [{ scrollRange: 0 }, /no scroll range/u],
    [{ maxScrollY: 0 }, /did not scroll/u],
    [{ clsUnsupported: true }, /layout-shift observer/u],
    [{ longTaskUnsupported: true }, /long-task observer/u],
    [{ canvasBox: null }, /canvas/u],
    [{ hidden: ["zoom-in"] }, /zoom button/u],
    [{ deadZoomButton: true }, /did not zoom in/u],
    [{ deadWheel: true }, /did not zoom in/u],
    [{ deadPinch: true }, /did not zoom in/u],
    [{ mapResources: ["styles/dark"] }, /did not settle/u],
  ]) {
    await assert.rejects(() => measure(options), reason, JSON.stringify(options))
  }
})

test("the map must be settled before the measurement and again after every zoom", async () => {
  const early = createFakeLab({ mapResources: ["styles/dark"] })
  await assert.rejects(
    () =>
      runNavbarMapLabMeasurement({
        baseUrl: FAKE_ORIGIN,
        outPath: path.join(tmpdir(), "never.json"),
        flow: "map",
        credentials: FAKE_CREDENTIALS,
        launchBrowser: early.launchBrowser,
        timeouts: FAKE_TIMEOUTS,
      }),
    /did not settle/u
  )
  assert.equal(
    early.log.filter((item) => item.selector === "zoom-in").length,
    0,
    "nothing is zoomed on a map that never loaded"
  )
  await assert.rejects(
    () => measure({ hangingTileAfterZoom: true }, { flow: "map" }),
    /did not settle/u
  )
})
