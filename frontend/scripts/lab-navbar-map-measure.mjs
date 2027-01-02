import path from "node:path"
import process from "node:process"
import { fileURLToPath } from "node:url"

import { chromium } from "playwright"

import {
  MAP_LIVE_RESOURCE_HOST,
  MAP_LIVE_URL,
  routeDeterministicMapResources,
  trackMapResourceRequests,
} from "../tests/e2e-live/map-live-resources.ts"
import {
  LAB_TIMEOUTS,
  openLabPage,
  readLabCredentials,
  signInLabUser,
  signOutQuietly,
} from "./lab-browser.mjs"
import {
  aggregateClsEntries,
  aggregateFrameGaps,
  aggregateLongTasks,
  assertNoRecordYet,
  assessQuiescence,
  buildLabMetricsRecord,
  validateLabBaseUrl,
  writeLabMetricsRecord,
} from "./lab-metrics-record.mjs"

const __filename = fileURLToPath(import.meta.url)
const VALID_FLOWS = new Set(["all", "navbar", "map"])

export const NAVBAR_LAB_SPEC = Object.freeze({
  route: "/news",
  desktopViewport: { width: 1440, height: 900 },
  mobileViewport: { width: 390, height: 844 },
  compactScrollY: 180,
  stepPx: 24,
  maxDistancePx: 1200,
  settleFrames: 6,
  referenceLimits: {
    cls: 0.1,
    frameGapMs: 100,
    notice: "reference only, not a gate",
  },
})

export const MAP_LAB_SPEC = Object.freeze({
  route: MAP_LIVE_URL,
  zoomSteps: 3,
  gestureSequence: Object.freeze(["wheel-in", "pinch-in", "wheel-out"]),
  wheelDeltaPx: 500,
  pinchHalfSpreadsPx: Object.freeze([24, 52, 72]),
  referenceLimits: {
    longTaskMs: 50,
    notice: "reference only, not a gate",
  },
})

export function parseCliArgs(argv = process.argv.slice(2)) {
  let rawBaseUrl = null
  let outPath = path.resolve(process.cwd(), "artifacts/performance/browser-lab/navbar-map.json")
  let flow = "all"

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === "--base-url") {
      const value = argv[index + 1]
      if (!value || value.startsWith("--")) {
        throw new Error("--base-url requires a value")
      }
      rawBaseUrl = value
      index += 1
    } else if (arg === "--out") {
      const value = argv[index + 1]
      if (!value || value.startsWith("--")) {
        throw new Error("--out requires a value")
      }
      outPath = path.resolve(value)
      index += 1
    } else if (arg === "--flow") {
      const value = argv[index + 1]
      if (!value || value.startsWith("--")) {
        throw new Error("--flow requires a value")
      }
      flow = value
      index += 1
    } else {
      throw new Error(`unknown flag: ${arg}`)
    }
  }

  if (rawBaseUrl === null) {
    throw new Error("--base-url is required")
  }
  if (!VALID_FLOWS.has(flow)) {
    throw new Error(`invalid --flow value: ${flow} (expected all, navbar, or map)`)
  }
  return {
    baseUrl: validateLabBaseUrl(rawBaseUrl),
    outPath,
    flow,
  }
}

export function buildNavbarClsMeasurement({ desktop, mobile, rects = {} } = {}) {
  const view = ({ clsEntries, scrollTimestamps }) => ({
    cls: aggregateClsEntries(clsEntries),
    scroll: aggregateFrameGaps(scrollTimestamps),
  })
  return {
    desktop: view(desktop),
    mobile: view(mobile),
    rects,
    referenceLimits: NAVBAR_LAB_SPEC.referenceLimits,
  }
}

export function buildMapLongTaskMeasurement({
  firstLoadDesktopSamples,
  firstLoadMobileSamples,
  buttonZoomSamples,
  gestureZoomDesktopSamples,
  gestureZoomMobileSamples,
} = {}) {
  const thresholdMs = MAP_LAB_SPEC.referenceLimits.longTaskMs
  const aggregate = (samples) => {
    // An absent list means nobody measured; an empty one means no long task.
    if (!Array.isArray(samples)) throw new Error("a map long-task measurement is missing")
    return aggregateLongTasks(samples, thresholdMs)
  }
  return {
    firstLoadDesktop: aggregate(firstLoadDesktopSamples),
    firstLoadMobile: aggregate(firstLoadMobileSamples),
    buttonZoom: aggregate(buttonZoomSamples),
    gestureZoomDesktop: aggregate(gestureZoomDesktopSamples),
    gestureZoomMobile: aggregate(gestureZoomMobileSamples),
    referenceLimits: MAP_LAB_SPEC.referenceLimits,
  }
}

export function buildNavbarMapLabRecord({
  environment = {},
  navbar = null,
  map = null,
  flow = "all",
  recordedAt = new Date().toISOString(),
} = {}) {
  const kind =
    flow === "navbar"
      ? "navbar-cls"
      : flow === "map"
        ? "map-longtask"
        : "navbar-cls-and-map-longtask"
  const summary = {}
  if (navbar) {
    summary.navbar = {
      desktopCls: navbar.desktop.cls.sessionWindowCls,
      mobileCls: navbar.mobile.cls.sessionWindowCls,
      desktopMaxGapMs: navbar.desktop.scroll.maxGapMs,
      mobileMaxGapMs: navbar.mobile.scroll.maxGapMs,
    }
  }
  if (map) {
    summary.map = {
      firstLoadDesktopCountAtOrAbove50ms: map.firstLoadDesktop.countAtOrAboveThreshold,
      firstLoadDesktopMaxDurationMs: map.firstLoadDesktop.maxDurationMs,
      firstLoadMobileCountAtOrAbove50ms: map.firstLoadMobile.countAtOrAboveThreshold,
      firstLoadMobileMaxDurationMs: map.firstLoadMobile.maxDurationMs,
      buttonZoomCountAtOrAbove50ms: map.buttonZoom.countAtOrAboveThreshold,
      buttonZoomMaxDurationMs: map.buttonZoom.maxDurationMs,
      gestureDesktopCountAtOrAbove50ms: map.gestureZoomDesktop.countAtOrAboveThreshold,
      gestureDesktopMaxDurationMs: map.gestureZoomDesktop.maxDurationMs,
      gestureMobileCountAtOrAbove50ms: map.gestureZoomMobile.countAtOrAboveThreshold,
      gestureMobileMaxDurationMs: map.gestureZoomMobile.maxDurationMs,
    }
  }
  const measurements = {
    ...(navbar ? { navbar } : {}),
    ...(map ? { map } : {}),
  }
  return buildLabMetricsRecord({
    kind,
    environment,
    summary,
    measurements,
    recordedAt,
  })
}

// A skeleton or an error text also fills the page; only news cards are content.
const NEWS_ITEM_SELECTOR = 'main [data-testid="news-card"]'

export function assessNavbarPageContent({
  newsItemCount,
  mainTextLength,
  mainHeight,
  navbarHeight,
  scrollRange,
} = {}) {
  if (!(Number.isFinite(newsItemCount) && newsItemCount > 0)) {
    return { ok: false, reason: "navbar page shows no news item" }
  }
  if (!(Number.isFinite(mainTextLength) && mainTextLength > 0)) {
    return { ok: false, reason: "navbar page main content is empty" }
  }
  if (!(Number.isFinite(mainHeight) && mainHeight > 0)) {
    return { ok: false, reason: "navbar page main height is zero or missing" }
  }
  if (!(Number.isFinite(navbarHeight) && navbarHeight > 0)) {
    return { ok: false, reason: "navbar height is zero or missing" }
  }
  if (!(Number.isFinite(scrollRange) && scrollRange > 0)) {
    return { ok: false, reason: "navbar page has no scroll range" }
  }
  return { ok: true, reason: null }
}

export function assessMapPageContent({ canvasBox, zoomButtonVisible } = {}) {
  if (
    !canvasBox ||
    !(Number.isFinite(canvasBox.width) && canvasBox.width > 0) ||
    !(Number.isFinite(canvasBox.height) && canvasBox.height > 0)
  ) {
    return { ok: false, reason: "map canvas bounding box is missing or zero-sized" }
  }
  if (!zoomButtonVisible) {
    return { ok: false, reason: "map zoom button is not visible" }
  }
  return { ok: true, reason: null }
}

/** A zoom step counts only when the map camera really moved in its direction. */
export function assessZoomChange({ before, after, direction }) {
  if (!Number.isFinite(before) || !Number.isFinite(after)) return false
  return direction === "in" ? after > before : after < before
}

export function validateNavbarMapRecord(record, { flow = "all", requiresAuth = false } = {}) {
  if (!VALID_FLOWS.has(flow)) {
    throw new Error(`invalid flow: ${flow} (expected all, navbar, or map)`)
  }
  if (!record || typeof record !== "object") {
    throw new Error("navbar/map lab record must be an object")
  }
  if (requiresAuth && record.environment?.authenticated !== true) {
    throw new Error("navbar/map lab record must be authenticated when credentials are provided")
  }
  if (flow === "all" || flow === "navbar") {
    for (const width of ["desktop", "mobile"]) {
      const view = record.measurements?.navbar?.[width]
      if (!(view?.scroll?.frameCount > 0)) {
        throw new Error(`navbar lab record is missing ${width} scroll frames`)
      }
      if (!(Number.isFinite(view.cls?.sessionWindowCls) && view.cls.sessionWindowCls >= 0)) {
        throw new Error(`navbar lab record is missing the ${width} CLS measurement`)
      }
    }
  }
  if (flow === "all" || flow === "map") {
    for (const name of [
      "firstLoadDesktop",
      "firstLoadMobile",
      "buttonZoom",
      "gestureZoomDesktop",
      "gestureZoomMobile",
    ]) {
      if (!Number.isInteger(record.measurements?.map?.[name]?.count)) {
        throw new Error(`map lab record is missing the ${name} measurement`)
      }
    }
  }
  return record
}

export function waitFramesInPage(frames) {
  return new Promise((resolve) => {
    let remaining = frames
    const tick = () => {
      remaining -= 1
      if (remaining <= 0) resolve()
      else globalThis.requestAnimationFrame(tick)
    }
    globalThis.requestAnimationFrame(tick)
  })
}

export function installClsObserverInPage() {
  const state = { supported: false, entries: [], drain: null }
  globalThis.__labCls = state
  const Observer = globalThis.PerformanceObserver
  if (!Observer?.supportedEntryTypes?.includes("layout-shift")) return
  const capture = (list) => {
    for (const entry of list) {
      state.entries.push({
        value: entry.value,
        startTime: entry.startTime,
        hadRecentInput: Boolean(entry.hadRecentInput),
      })
    }
  }
  const observer = new Observer((list) => capture(list.getEntries()))
  observer.observe({ type: "layout-shift", buffered: true })
  state.drain = () => {
    capture(observer.takeRecords())
    observer.disconnect()
  }
  state.supported = true
}

export function drainClsInPage() {
  const state = globalThis.__labCls
  if (!state?.supported) return { supported: false, entries: [] }
  state.drain()
  return { supported: true, entries: state.entries }
}

export function startLongTasksInPage() {
  const Observer = globalThis.PerformanceObserver
  if (!Observer?.supportedEntryTypes?.includes("longtask")) return false
  const samples = []
  const capture = (list) => {
    for (const entry of list) {
      samples.push({ startTime: entry.startTime, duration: entry.duration })
    }
  }
  const observer = new Observer((list) => capture(list.getEntries()))
  observer.observe({ type: "longtask", buffered: false })
  globalThis.__labLongTasks = () => {
    capture(observer.takeRecords())
    observer.disconnect()
    return samples
  }
  return true
}

export function stopLongTasksInPage() {
  const stop = globalThis.__labLongTasks
  delete globalThis.__labLongTasks
  return stop ? { supported: true, samples: stop() } : { supported: false, samples: [] }
}

export function readNavbarContentInPage() {
  const main = globalThis.document.querySelector("main")
  const navbar = globalThis.document.querySelector("nav.vt-navbar")
  return {
    newsItemCount: globalThis.document.querySelectorAll('main [data-testid="news-card"]').length,
    mainTextLength: main?.textContent?.trim().length ?? 0,
    mainHeight: main?.getBoundingClientRect().height ?? 0,
    navbarHeight: navbar?.getBoundingClientRect().height ?? 0,
    scrollRange: Math.max(
      0,
      globalThis.document.documentElement.scrollHeight - globalThis.innerHeight
    ),
  }
}

export async function settleNavbarInPage() {
  await globalThis.document.fonts.ready
  const images = Array.from(globalThis.document.querySelectorAll("nav.vt-navbar img"))
  await Promise.all(images.map((image) => image.decode().catch(() => {})))
  const pill = globalThis.document.querySelector("nav.vt-navbar > div")
  await Promise.all(
    (pill?.getAnimations() ?? []).map((animation) => animation.finished.catch(() => {}))
  )
}

export function scrollToInPage(y) {
  globalThis.scrollTo(0, y)
}

export function readRectInPage(element) {
  const rect = element.getBoundingClientRect()
  return { top: rect.top, height: rect.height }
}

export function scriptedScrollInPage({ distance, step, settleFrames }) {
  return new Promise((resolve) => {
    const timestamps = []
    let maxScrollY = 0
    let position = 0
    let returning = false
    let remainingSettleFrames = settleFrames
    const frame = (timestamp) => {
      timestamps.push(timestamp)
      maxScrollY = Math.max(maxScrollY, globalThis.scrollY)
      if (!returning) {
        position = Math.min(distance, position + step)
        returning = position === distance
      } else if (position > 0) {
        position = Math.max(0, position - step)
      } else {
        remainingSettleFrames -= 1
        if (remainingSettleFrames === 0) {
          resolve({ timestamps, maxScrollY })
          return
        }
      }
      globalThis.scrollTo({ top: position, behavior: "instant" })
      globalThis.requestAnimationFrame(frame)
    }
    globalThis.requestAnimationFrame(frame)
  })
}

async function measureNavbarView(context, origin, viewport, { compact, timeouts }) {
  const page = await context.newPage()
  try {
    await page.setViewportSize(viewport)
    await page.addInitScript(installClsObserverInPage)
    await openLabPage(page, { origin, route: NAVBAR_LAB_SPEC.route, signedIn: true, timeouts })
    await page.locator("nav.vt-navbar").waitFor({ state: "visible", timeout: timeouts.actionMs })
    await page
      .locator(NEWS_ITEM_SELECTOR)
      .first()
      .waitFor({ state: "visible", timeout: timeouts.actionMs })
      .catch(() => {
        throw new Error(`navbar page at ${viewport.width}px shows no news item`)
      })
    await page.evaluate(settleNavbarInPage)
    const content = await page.evaluate(readNavbarContentInPage)
    const ready = assessNavbarPageContent(content)
    if (!ready.ok) {
      throw new Error(`navbar page at ${viewport.width}px is invalid: ${ready.reason}`)
    }

    const rects = {}
    if (compact) {
      const navbar = page.locator("nav.vt-navbar")
      rects.initial = await navbar.evaluate(readRectInPage)
      await page.evaluate(scrollToInPage, NAVBAR_LAB_SPEC.compactScrollY)
      await page.evaluate(waitFramesInPage, 4)
      rects.compact = await navbar.evaluate(readRectInPage)
      await page.evaluate(scrollToInPage, 0)
      await page.evaluate(settleNavbarInPage)
      rects.final = await navbar.evaluate(readRectInPage)
    }

    const scroll = await page.evaluate(scriptedScrollInPage, {
      distance: Math.min(content.scrollRange, NAVBAR_LAB_SPEC.maxDistancePx),
      step: NAVBAR_LAB_SPEC.stepPx,
      settleFrames: NAVBAR_LAB_SPEC.settleFrames,
    })
    if (!(scroll.maxScrollY > 0)) {
      throw new Error(`navbar page at ${viewport.width}px did not scroll`)
    }
    // Read the shifts only now: the window covers the load and the whole scroll.
    const cls = await page.evaluate(drainClsInPage)
    if (!cls.supported) {
      throw new Error("the layout-shift observer is missing or unsupported")
    }
    return { rects, clsEntries: cls.entries, scrollTimestamps: scroll.timestamps }
  } finally {
    await page.close()
  }
}

async function measureNavbar(context, origin, timeouts) {
  const desktop = await measureNavbarView(context, origin, NAVBAR_LAB_SPEC.desktopViewport, {
    compact: true,
    timeouts,
  })
  const mobile = await measureNavbarView(context, origin, NAVBAR_LAB_SPEC.mobileViewport, {
    compact: false,
    timeouts,
  })
  return buildNavbarClsMeasurement({ desktop, mobile, rects: desktop.rects })
}

/** The camera zoom as the map writes it into the address. */
function readZoom(page) {
  return Number(new URL(page.url()).searchParams.get("z"))
}

async function waitForZoomChange(page, before, direction, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  while (!assessZoomChange({ before, after: readZoom(page), direction })) {
    if (Date.now() >= deadline) {
      throw new Error(`the map did not zoom ${direction} within ${timeoutMs} ms`)
    }
    await page.evaluate(waitFramesInPage, 2)
  }
}

async function waitForMapQuiescence(page, map, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  let lastRevision = -1
  let stablePolls = 0
  while (Date.now() < deadline) {
    await page.evaluate(waitFramesInPage, 2)
    const revision = map.revision()
    const state = assessQuiescence({
      // The pinned style and a tile must have arrived, not only nothing be pending.
      pendingCount: map.pending.size + (map.loaded() ? 0 : 1),
      currentRevision: revision,
      lastRevision,
      stablePolls,
    })
    if (state.settled) return
    stablePolls = state.nextStablePolls
    lastRevision = revision
  }
  throw new Error(`the map did not settle within ${timeoutMs} ms`)
}

async function prepareMapPage(page, origin, timeouts) {
  const served = new Set()
  let revision = 0
  const pending = trackMapResourceRequests(page)
  page.on("request", (request) => {
    if (new URL(request.url()).hostname === MAP_LIVE_RESOURCE_HOST) revision += 1
  })
  page.on("requestfinished", (request) => {
    const url = new URL(request.url())
    if (url.hostname === MAP_LIVE_RESOURCE_HOST) served.add(url.pathname.split("/")[1])
  })
  const map = {
    pending,
    revision: () => revision,
    loaded: () => served.has("styles") && served.has("data"),
  }

  await routeDeterministicMapResources(page)
  await openLabPage(page, { origin, route: MAP_LAB_SPEC.route, signedIn: true, timeouts })
  await page
    .locator(".map-viewport[data-map-fullscreen-root]")
    .scrollIntoViewIfNeeded({ timeout: timeouts.actionMs })
  const canvas = page.locator(".maplibregl-canvas")
  await canvas.waitFor({ state: "visible", timeout: timeouts.actionMs })
  await canvas.scrollIntoViewIfNeeded()
  await waitForMapQuiescence(page, map, timeouts.settleMs)

  const zoomIn = page.getByRole("button", { name: /Приблизить|Zoom in/u })
  const zoomButtonVisible = await zoomIn
    .waitFor({ state: "visible", timeout: timeouts.actionMs })
    .then(() => true)
    .catch(() => false)
  const box = await canvas.boundingBox()
  const ready = assessMapPageContent({ canvasBox: box, zoomButtonVisible })
  if (!ready.ok) {
    throw new Error(`map page is invalid: ${ready.reason}`)
  }
  return { map, zoomIn, box }
}

/** Run `interact` with a working long-task observer and return what it saw. */
async function recordLongTasks(page, interact) {
  if (!(await page.evaluate(startLongTasksInPage))) {
    throw new Error("the long-task observer is unsupported: nothing can be measured")
  }
  await interact()
  const result = await page.evaluate(stopLongTasksInPage)
  if (!result.supported) {
    throw new Error("the long-task observer was lost: the page reloaded during the measurement")
  }
  return result.samples
}

/**
 * Long tasks from the navigation to /map until the map has settled. The observer is an init
 * script, so it runs before the first script of the page. Every load is cold: the pinned map
 * routes of prepareMapPage turn the HTTP cache of the page off.
 */
async function measureMapFirstLoad(context, origin, viewport, timeouts) {
  const page = await context.newPage()
  try {
    await page.setViewportSize(viewport)
    await page.addInitScript(startLongTasksInPage)
    await prepareMapPage(page, origin, timeouts)
    const result = await page.evaluate(stopLongTasksInPage)
    if (!result.supported) {
      throw new Error("the long-task observer did not run during the map load")
    }
    return result.samples
  } finally {
    await page.close()
  }
}

async function zoomStep(page, map, direction, gesture, timeouts) {
  const before = readZoom(page)
  await gesture()
  await waitForZoomChange(page, before, direction, timeouts.settleMs)
  await waitForMapQuiescence(page, map, timeouts.settleMs)
}

async function measureMapButtonZoom(context, origin, timeouts) {
  const page = await context.newPage()
  try {
    await page.setViewportSize(NAVBAR_LAB_SPEC.desktopViewport)
    const { map, zoomIn } = await prepareMapPage(page, origin, timeouts)
    return await recordLongTasks(page, async () => {
      for (let step = 0; step < MAP_LAB_SPEC.zoomSteps; step += 1) {
        await zoomStep(page, map, "in", () => zoomIn.click(), timeouts)
      }
    })
  } finally {
    await page.close()
  }
}

async function pinchMapOpen(page, touchSession, origin) {
  const touchPoints = (halfSpread) => [
    { id: 0, x: origin.x - halfSpread, y: origin.y, force: 1 },
    { id: 1, x: origin.x + halfSpread, y: origin.y, force: 1 },
  ]
  const [startSpread, ...moveSpreads] = MAP_LAB_SPEC.pinchHalfSpreadsPx
  await touchSession.send("Input.dispatchTouchEvent", {
    type: "touchStart",
    touchPoints: touchPoints(startSpread),
  })
  for (const halfSpread of moveSpreads) {
    await page.evaluate(waitFramesInPage, 2)
    await touchSession.send("Input.dispatchTouchEvent", {
      type: "touchMove",
      touchPoints: touchPoints(halfSpread),
    })
  }
  await page.evaluate(waitFramesInPage, 2)
  await touchSession.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] })
}

async function measureMapGestureZoom(context, origin, viewport, timeouts) {
  const page = await context.newPage()
  const touchSession = await context.newCDPSession(page)
  try {
    await page.setViewportSize(viewport)
    await touchSession.send("Emulation.setTouchEmulationEnabled", {
      enabled: true,
      maxTouchPoints: 2,
    })
    const { map, box } = await prepareMapPage(page, origin, timeouts)
    const center = { x: box.x + box.width / 2, y: box.y + box.height / 2 }
    await page.mouse.move(center.x, center.y)

    return await recordLongTasks(page, async () => {
      for (const gesture of MAP_LAB_SPEC.gestureSequence) {
        const wheel = (deltaY) => () => page.mouse.wheel(0, deltaY)
        const perform = {
          "wheel-in": wheel(-MAP_LAB_SPEC.wheelDeltaPx),
          "pinch-in": () => pinchMapOpen(page, touchSession, center),
          "wheel-out": wheel(MAP_LAB_SPEC.wheelDeltaPx),
        }[gesture]
        const direction = gesture === "wheel-out" ? "out" : "in"
        await zoomStep(page, map, direction, perform, timeouts)
      }
    })
  } finally {
    await touchSession.detach().catch(() => {})
    await page.close()
  }
}

async function measureMap(context, origin, timeouts) {
  const firstLoadDesktopSamples = await measureMapFirstLoad(
    context,
    origin,
    NAVBAR_LAB_SPEC.desktopViewport,
    timeouts
  )
  const firstLoadMobileSamples = await measureMapFirstLoad(
    context,
    origin,
    NAVBAR_LAB_SPEC.mobileViewport,
    timeouts
  )
  const buttonZoomSamples = await measureMapButtonZoom(context, origin, timeouts)
  const gestureZoomDesktopSamples = await measureMapGestureZoom(
    context,
    origin,
    NAVBAR_LAB_SPEC.desktopViewport,
    timeouts
  )
  const gestureZoomMobileSamples = await measureMapGestureZoom(
    context,
    origin,
    NAVBAR_LAB_SPEC.mobileViewport,
    timeouts
  )
  return buildMapLongTaskMeasurement({
    firstLoadDesktopSamples,
    firstLoadMobileSamples,
    buttonZoomSamples,
    gestureZoomDesktopSamples,
    gestureZoomMobileSamples,
  })
}

export async function runNavbarMapLabMeasurement({
  baseUrl,
  outPath,
  flow = "all",
  credentials,
  launchBrowser = () => chromium.launch({ headless: true }),
  timeouts = LAB_TIMEOUTS,
}) {
  const origin = validateLabBaseUrl(baseUrl)
  if (!VALID_FLOWS.has(flow)) {
    throw new Error(`invalid flow: ${flow} (expected all, navbar, or map)`)
  }
  if (!credentials) {
    throw new Error(
      "/news and /map need a signed-in user: set LAB_USER_EMAIL and LAB_USER_PASSWORD"
    )
  }

  assertNoRecordYet(outPath)
  const browser = await launchBrowser()
  let signOut = null
  try {
    // A service worker would answer map requests past the pinned fixtures.
    const context = await browser.newContext({ serviceWorkers: "block" })
    signOut = await signInLabUser({ context, origin, credentials })

    const navbar =
      flow === "all" || flow === "navbar" ? await measureNavbar(context, origin, timeouts) : null
    const map =
      flow === "all" || flow === "map" ? await measureMap(context, origin, timeouts) : null

    const record = buildNavbarMapLabRecord({
      environment: { baseUrl: origin, flow, authenticated: true, browser: browser.version() },
      navbar,
      map,
      flow,
    })
    validateNavbarMapRecord(record, { flow, requiresAuth: true })
    await writeLabMetricsRecord(outPath, record)
    return record
  } finally {
    await signOutQuietly(signOut)
    await browser.close()
  }
}

async function main() {
  const args = parseCliArgs(process.argv.slice(2))
  await runNavbarMapLabMeasurement({
    ...args,
    credentials: readLabCredentials(process.env),
  })
  process.stdout.write(`Wrote browser lab metrics record to ${args.outPath}\n`)
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : ""
if (
  invokedPath &&
  (process.platform === "win32"
    ? invokedPath.toLowerCase() === __filename.toLowerCase()
    : invokedPath === __filename)
) {
  main().catch((error) => {
    const message = error instanceof Error ? error.message : String(error)
    process.stderr.write(`[lab-navbar-map-measure] fatal: ${message}\n`)
    process.exit(1)
  })
}
