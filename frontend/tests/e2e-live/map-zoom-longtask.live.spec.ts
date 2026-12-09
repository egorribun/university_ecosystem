import { expect, liveTestSlotDeadlineAtMs, loginAs, test } from "./fixtures"
import {
  markMapZoomFailure,
  reportMapZoomAfterEach,
  reportMapZoomLongTasks,
} from "./map-zoom-longtask-diagnostic"
import { readMapZoomAttribution, stopLongTaskMeasurement } from "./map-zoom-longtask-measurement"
import type {
  LongTaskSample,
  MeasuredLongTaskSample,
  WindowWithMapZoomObserver,
} from "./map-zoom-longtask-measurement"
import type { CDPSession, Locator, Page, Request } from "@playwright/test"

const MAP_URL = "/map?z=17&lat=55.7144&lng=37.81478&p=0&b=0"
const MAP_RESOURCE_HOST = "tiles.openfreemap.org"
const LONG_TASK_THRESHOLD_MS = 50
const ZOOM_STEPS = 3

// The public tile host is outside the stand's control, so its style and vector
// tiles are pinned to a local fixture. MapLibre itself still runs for real: it
// parses this style, requests the tile through the same URL template, and
// renders the canvas that the zoom control and long-task observer exercise.
const deterministicStyle = {
  version: 8,
  sources: {
    openmaptiles: {
      type: "vector",
      tiles: [`https://${MAP_RESOURCE_HOST}/data/v3/{z}/{x}/{y}.pbf`],
      minzoom: 0,
      maxzoom: 14,
    },
  },
  layers: [{ id: "background", type: "background", paint: { "background-color": "#f4f6f8" } }],
}

interface MapCamera {
  zoom: number
  latitude: number
  longitude: number
}

async function readCamera(page: Page, phase?: { step: number; phase: number }): Promise<MapCamera> {
  return page.evaluate((mark) => {
    const marks = (window as WindowWithMapZoomObserver).__mapZoomPhaseMarks
    const previous = marks?.at(-1)
    if (mark && marks && (previous?.step !== mark.step || previous.phase !== mark.phase)) {
      marks.push({ ...mark, at: performance.now() })
    }
    const query = new URLSearchParams(window.location.search)
    return {
      zoom: Number(query.get("z")),
      latitude: Number(query.get("lat")),
      longitude: Number(query.get("lng")),
    }
  }, phase)
}

function isMapResource(request: Request): boolean {
  return new URL(request.url()).hostname === MAP_RESOURCE_HOST
}

async function waitForMapNetworkQuiescence(
  page: Page,
  pendingRequests: Set<Request>,
  requestRevision: () => number,
  step?: number
): Promise<void> {
  let lastRevision = -1
  let stablePolls = 0

  await expect
    .poll(
      async () => {
        await page.evaluate(
          (measurementStep) =>
            new Promise<void>((resolve) => {
              const marks = (window as WindowWithMapZoomObserver).__mapZoomPhaseMarks
              const previous = marks?.at(-1)
              if (
                measurementStep &&
                marks &&
                (previous?.step !== measurementStep || previous.phase !== 3)
              ) {
                marks.push({ step: measurementStep, phase: 3, at: performance.now() })
              }
              requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
            }),
          step
        )

        const revision = requestRevision()
        if (pendingRequests.size === 0 && revision === lastRevision) {
          stablePolls += 1
        } else {
          stablePolls = 0
        }
        lastRevision = revision
        return stablePolls >= 2
      },
      { message: "real map resources and rendered camera settle before measurement" }
    )
    .toBe(true)
}

test("live MapLibre zoom has no main-thread long task at or above 50 ms", async ({
  page,
  browserName,
}) => {
  test.skip(browserName !== "chromium", "longtask performance entries require Chromium")

  const pendingMapRequests = new Set<Request>()
  let mapRequestRevision = 0
  page.on("request", (request) => {
    if (!isMapResource(request)) return
    pendingMapRequests.add(request)
    mapRequestRevision += 1
  })
  page.on("requestfinished", (request) => pendingMapRequests.delete(request))
  page.on("requestfailed", (request) => pendingMapRequests.delete(request))

  await routeDeterministicMapResources(page)

  await loginAs(page, "student")

  // The map loads with the page, so its pinned resources are awaited from the navigation on.
  const styleResponsePromise = page.waitForResponse((response) => {
    const url = new URL(response.url())
    return (
      url.hostname === MAP_RESOURCE_HOST && url.pathname.startsWith("/styles/") && response.ok()
    )
  })
  const vectorTileResponsePromise = page.waitForResponse((response) => {
    const url = new URL(response.url())
    return (
      url.hostname === MAP_RESOURCE_HOST && url.pathname.startsWith("/data/v3/") && response.ok()
    )
  })

  await page.goto(MAP_URL, { waitUntil: "commit" })
  await mapFeatureViewport(page).scrollIntoViewIfNeeded()
  const [styleResponse, vectorTileResponse] = await Promise.all([
    styleResponsePromise,
    vectorTileResponsePromise,
  ])
  expect(styleResponse.ok()).toBe(true)
  expect(vectorTileResponse.ok()).toBe(true)

  const canvas = page.locator(".maplibregl-canvas")
  await expect(canvas).toBeVisible()
  await expect
    .poll(() =>
      canvas.evaluate((element) => {
        const canvasElement = element as HTMLCanvasElement
        return canvasElement.width > 0 && canvasElement.height > 0
      })
    )
    .toBe(true)
  await expect.poll(async () => Number.isFinite((await readCamera(page)).zoom)).toBe(true)
  await waitForMapNetworkQuiescence(page, pendingMapRequests, () => mapRequestRevision)

  const zoomIn = page.getByRole("button", { name: /Приблизить|Zoom in/u })
  await expect(zoomIn).toBeVisible()
  const initialCamera = await readCamera(page)

  const measurementAvailable = await page.evaluate(() => {
    if (!PerformanceObserver.supportedEntryTypes.includes("longtask")) return false

    const measurementWindow = window as WindowWithMapZoomObserver
    const samples: LongTaskSample[] = []
    const observer = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        if (entry.entryType === "longtask") {
          samples.push({ startTime: entry.startTime, duration: entry.duration })
        }
      }
    })

    observer.observe({ type: "longtask", buffered: false })
    measurementWindow.__mapZoomLongTaskObserver = observer
    measurementWindow.__mapZoomLongTaskSamples = samples
    measurementWindow.__mapZoomPhaseMarks = []
    measurementWindow.__mapZoomMeasurementStartedAt = performance.now()
    return true
  })
  expect(measurementAvailable, "Chromium exposes longtask PerformanceObserver entries").toBe(true)

  const longTaskSamples: MeasuredLongTaskSample[] = []
  try {
    for (let step = 0; step < ZOOM_STEPS; step += 1) {
      const measurementStep = step + 1
      const previousZoom = (await readCamera(page, { step: measurementStep, phase: 1 })).zoom
      await zoomIn.click()
      await expect
        .poll(async () => (await readCamera(page, { step: measurementStep, phase: 2 })).zoom, {
          message: "the real zoom control updates the MapLibre camera",
        })
        .not.toBe(previousZoom)
      await waitForMapNetworkQuiescence(
        page,
        pendingMapRequests,
        () => mapRequestRevision,
        measurementStep
      )
    }
  } finally {
    longTaskSamples.push(...(await stopLongTaskMeasurement(page, LONG_TASK_THRESHOLD_MS)))
  }

  expect((await readCamera(page)).zoom).toBeGreaterThan(initialCamera.zoom)
  const blockingTasks = longTaskSamples.filter(
    (sample) => sample.duration >= LONG_TASK_THRESHOLD_MS
  )
  if (blockingTasks.length > 0) {
    reportMapZoomLongTasks(
      test.info().project.name,
      test.info().retry,
      blockingTasks.map(({ step, phase, duration }) => ({ step, phase, duration }))
    )
  }
  try {
    expect(blockingTasks, "zoom must not create a main-thread long task of 50 ms or more").toEqual(
      []
    )
  } catch (error) {
    if (blockingTasks.length > 0) {
      markMapZoomFailure(test.info(), blockingTasks.length, () => readMapZoomAttribution(page))
    }
    throw error
  }
})

test.afterEach(async ({ browserName }, info) => {
  if (browserName !== "chromium") return
  await reportMapZoomAfterEach(info, liveTestSlotDeadlineAtMs)
})

// R20 (§5 «Устранить лаги и микрофризы… при… анимациях зума»). The traceability gap asks
// to "add a pinch and a wheel zoom sequence to the longtask measurement" at 390 and 1440,
// RU, light, under the same 50 ms budget. Three gestures keep the three-step phase-mark
// layout that stopLongTaskMeasurement and the diagnostics attribute tasks to.
const GESTURE_ZOOM_SEQUENCE = ["wheel-in", "pinch-in", "wheel-out"] as const
// The same wheel delta and two-finger spreads as map-gesture-isolation.live.spec.ts.
const GESTURE_WHEEL_DELTA_PX = 500
const GESTURE_PINCH_HALF_SPREADS_PX = [24, 52, 72] as const

test("live MapLibre wheel and pinch zoom have no long task at or above 50 ms", async ({
  page,
  browserName,
}, testInfo) => {
  expect(browserName, "longtask entries and CDP touch input require Chromium").toBe("chromium")
  const mobile = testInfo.project.name === "mobile"
  await page.setViewportSize(mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 })

  const pendingMapRequests = new Set<Request>()
  let mapRequestRevision = 0
  page.on("request", (request) => {
    if (!isMapResource(request)) return
    pendingMapRequests.add(request)
    mapRequestRevision += 1
  })
  page.on("requestfinished", (request) => pendingMapRequests.delete(request))
  page.on("requestfailed", (request) => pendingMapRequests.delete(request))
  await routeDeterministicMapResources(page)

  // A pinch needs two simultaneous touch points in both projects.
  const touchSession = await page.context().newCDPSession(page)
  try {
    await touchSession.send("Emulation.setTouchEmulationEnabled", {
      enabled: true,
      maxTouchPoints: 2,
    })
    await page.emulateMedia({ colorScheme: "light" })
    await loginAs(page, "student")
    // The map loads with the page, so its pinned resources are awaited from the navigation on.
    const styleResponsePromise = page.waitForResponse((response) => {
      const url = new URL(response.url())
      return (
        url.hostname === MAP_RESOURCE_HOST && url.pathname.startsWith("/styles/") && response.ok()
      )
    })
    const vectorTileResponsePromise = page.waitForResponse((response) => {
      const url = new URL(response.url())
      return (
        url.hostname === MAP_RESOURCE_HOST && url.pathname.startsWith("/data/v3/") && response.ok()
      )
    })
    await page.goto(MAP_URL, { waitUntil: "commit" })

    await expect(page.locator("html")).toHaveAttribute("lang", "ru")
    await expect(page.locator("html")).toHaveAttribute("data-color-scheme", "light")
    await mapFeatureViewport(page).scrollIntoViewIfNeeded()
    await Promise.all([styleResponsePromise, vectorTileResponsePromise])

    const canvas = page.locator(".maplibregl-canvas")
    await expect(canvas).toBeVisible()
    await expect
      .poll(() =>
        canvas.evaluate((element) => {
          const canvasElement = element as HTMLCanvasElement
          return canvasElement.width > 0 && canvasElement.height > 0
        })
      )
      .toBe(true)
    await expect.poll(async () => Number.isFinite((await readCamera(page)).zoom)).toBe(true)
    await canvas.scrollIntoViewIfNeeded()
    await waitForMapNetworkQuiescence(page, pendingMapRequests, () => mapRequestRevision)

    const origin = await waitForMapGestureOrigin(canvas)
    await page.mouse.move(origin.x, origin.y)
    const initialCamera = await readCamera(page)
    expect(
      await startMapZoomLongTaskMeasurement(page),
      "Chromium exposes longtask PerformanceObserver entries"
    ).toBe(true)

    const longTaskSamples: MeasuredLongTaskSample[] = []
    try {
      for (const [index, gesture] of GESTURE_ZOOM_SEQUENCE.entries()) {
        const measurementStep = index + 1
        const previousZoom = (await readCamera(page, { step: measurementStep, phase: 1 })).zoom
        if (gesture === "pinch-in") {
          await pinchMapOpen(page, touchSession, origin)
        } else {
          await page.mouse.wheel(
            0,
            gesture === "wheel-in" ? -GESTURE_WHEEL_DELTA_PX : GESTURE_WHEEL_DELTA_PX
          )
        }
        const zoomPoll = expect.poll(
          async () => (await readCamera(page, { step: measurementStep, phase: 2 })).zoom,
          { message: `the ${gesture} gesture moves the MapLibre camera` }
        )
        if (gesture === "wheel-out") await zoomPoll.toBeLessThan(previousZoom)
        else await zoomPoll.toBeGreaterThan(previousZoom)
        await waitForMapNetworkQuiescence(
          page,
          pendingMapRequests,
          () => mapRequestRevision,
          measurementStep
        )
      }
    } finally {
      longTaskSamples.push(...(await stopLongTaskMeasurement(page, LONG_TASK_THRESHOLD_MS)))
    }

    expect((await readCamera(page)).zoom).toBeGreaterThan(initialCamera.zoom)
    const blockingTasks = longTaskSamples.filter(
      (sample) => sample.duration >= LONG_TASK_THRESHOLD_MS
    )
    if (blockingTasks.length > 0) {
      reportMapZoomLongTasks(
        testInfo.project.name,
        testInfo.retry,
        blockingTasks.map(({ step, phase, duration }) => ({ step, phase, duration }))
      )
      markMapZoomFailure(testInfo, blockingTasks.length, () => readMapZoomAttribution(page))
    }
    expect(
      blockingTasks,
      "wheel and pinch zoom must not create a main-thread long task of 50 ms or more"
    ).toEqual([])
  } finally {
    try {
      await touchSession
        .send("Emulation.setTouchEmulationEnabled", { enabled: false })
        .catch(() => undefined)
    } finally {
      await touchSession.detach().catch(() => undefined)
    }
  }
})

// Keep helpers below the live declarations: their line numbers identify diagnostic evidence.
async function routeDeterministicMapResources(page: Page): Promise<void> {
  await page.route(`https://${MAP_RESOURCE_HOST}/styles/**`, (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(deterministicStyle),
    })
  )
  await page.route(`https://${MAP_RESOURCE_HOST}/data/v3/**`, (route) =>
    route.fulfill({ status: 200, contentType: "application/x-protobuf", body: Buffer.alloc(0) })
  )
}

/**
 * The map feature's own viewport. While the lazy map feature loads, the /map route shows a
 * skeleton that reuses the `.map-viewport` sizing class. A scroll resolves its element once,
 * so a scroll bound to that skeleton fails when React replaces it; the feature viewport, the
 * only fullscreen root, stays attached.
 */
function mapFeatureViewport(page: Page): Locator {
  return page.locator(".map-viewport[data-map-fullscreen-root]")
}

async function startMapZoomLongTaskMeasurement(page: Page): Promise<boolean> {
  return page.evaluate(() => {
    if (!PerformanceObserver.supportedEntryTypes.includes("longtask")) return false

    const measurementWindow = window as WindowWithMapZoomObserver
    const samples: LongTaskSample[] = []
    const observer = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        if (entry.entryType === "longtask") {
          samples.push({ startTime: entry.startTime, duration: entry.duration })
        }
      }
    })

    observer.observe({ type: "longtask", buffered: false })
    measurementWindow.__mapZoomLongTaskObserver = observer
    measurementWindow.__mapZoomLongTaskSamples = samples
    measurementWindow.__mapZoomPhaseMarks = []
    measurementWindow.__mapZoomMeasurementStartedAt = performance.now()
    return true
  })
}

/** Wait until the canvas centre and the widest pinch points all hit the live map. */
async function waitForMapGestureOrigin(canvas: Locator): Promise<{ x: number; y: number }> {
  const captured: { origin: { x: number; y: number } | null } = { origin: null }
  await expect
    .poll(
      async () => {
        captured.origin = await canvas.evaluate(
          (element, offsets) => {
            const container = element.closest(".maplibregl-canvas-container")
            const rect = element.getBoundingClientRect()
            if (!container || rect.width <= 0 || rect.height <= 0) return null
            const x = rect.x + rect.width / 2
            const y = rect.y + rect.height / 2
            const hitsMap = offsets.every((offset) => {
              const target = document.elementFromPoint(x + offset, y)
              return target !== null && container.contains(target)
            })
            return hitsMap ? { x, y } : null
          },
          [0, -GESTURE_PINCH_HALF_SPREADS_PX[2], GESTURE_PINCH_HALF_SPREADS_PX[2]]
        )
        return captured.origin !== null
      },
      { message: "the wheel and pinch points hit the live map interaction surface" }
    )
    .toBe(true)
  if (captured.origin === null) throw new Error("map gesture origin was not captured")
  return captured.origin
}

/** Spread two touch points apart, letting MapLibre render a frame between moves. */
async function pinchMapOpen(
  page: Page,
  touchSession: CDPSession,
  origin: { x: number; y: number }
): Promise<void> {
  const touchPoints = (halfSpread: number) => [
    { id: 0, x: origin.x - halfSpread, y: origin.y, force: 1 },
    { id: 1, x: origin.x + halfSpread, y: origin.y, force: 1 },
  ]
  const [startSpread, ...moveSpreads] = GESTURE_PINCH_HALF_SPREADS_PX
  await touchSession.send("Input.dispatchTouchEvent", {
    type: "touchStart",
    touchPoints: touchPoints(startSpread),
  })
  for (const halfSpread of moveSpreads) {
    await page.evaluate(
      () =>
        new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
        )
    )
    await touchSession.send("Input.dispatchTouchEvent", {
      type: "touchMove",
      touchPoints: touchPoints(halfSpread),
    })
  }
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
      )
  )
  await touchSession.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] })
}
