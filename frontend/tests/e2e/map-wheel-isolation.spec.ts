import type { Locator } from "@playwright/test"
import { expect, test, type Page } from "./test"
import { useMockApi } from "./utils/mockApi"
import { gotoWithTransientRetry } from "./utils/navigation"
import {
  computedScale,
  emptyCanvasPoint,
  expectCoordinateLayout,
  expectMarkersGlued,
  markerDrift,
  MAX_MARKER_DRIFT_PX,
  nextFrame,
  openAnchoringMap,
  paintOrderAt,
  reachableMarker,
  readMarkerLayout,
  runCameraAnimation,
  sampleGesture,
  settleMap,
  touchPinch,
  towardCanvasCentre,
} from "./utils/mapMarkerAnchoring"

// Every map gesture here drives the real WebGL map; touch input uses Chromium CDP.
test.skip(
  ({ browserName }) => browserName !== "chromium",
  "the map gesture tests require Chromium WebGL and CDP touch input"
)

const CAMPUS_CENTER = [37.81478, 55.7144] as const

const deterministicStyle = {
  version: 8,
  sources: {
    openmaptiles: {
      type: "vector",
      tiles: ["https://tiles.openfreemap.org/data/v3/{z}/{x}/{y}.pbf"],
      minzoom: 0,
      maxzoom: 14,
    },
    "gesture-fixture": {
      type: "geojson",
      data: {
        type: "FeatureCollection",
        features: [
          {
            type: "Feature",
            properties: {},
            geometry: {
              type: "LineString",
              coordinates: [
                [CAMPUS_CENTER[0] - 0.003, CAMPUS_CENTER[1]],
                [CAMPUS_CENTER[0] + 0.003, CAMPUS_CENTER[1]],
              ],
            },
          },
        ],
      },
    },
  },
  layers: [
    { id: "background", type: "background", paint: { "background-color": "#f4f6f8" } },
    {
      id: "gesture-fixture-line",
      type: "line",
      source: "gesture-fixture",
      paint: { "line-color": "#e11d48", "line-width": 6 },
    },
  ],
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

type WheelObservation = { defaultPrevented: boolean; targetInsideMap: boolean } | null
type WindowWithWheelObservation = Window & { __mapWheelObservation?: WheelObservation }

async function openMapPage(
  page: Page,
  viewport: { width: number; height: number },
  mobileTouch = false
) {
  await page.setViewportSize(viewport)
  const touchSession = mobileTouch ? await page.context().newCDPSession(page) : null
  if (touchSession) {
    await touchSession.send("Emulation.setDeviceMetricsOverride", {
      width: viewport.width,
      height: viewport.height,
      deviceScaleFactor: 1,
      mobile: true,
    })
    await touchSession.send("Emulation.setTouchEmulationEnabled", {
      enabled: true,
      maxTouchPoints: 2,
    })
  }
  await page.emulateMedia({ reducedMotion: "reduce" })
  await page.route("https://tiles.openfreemap.org/styles/bright", async (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(deterministicStyle),
    })
  )
  await page.route("https://tiles.openfreemap.org/data/v3/**", async (route) =>
    route.fulfill({ status: 200, contentType: "application/x-protobuf", body: Buffer.alloc(0) })
  )

  await gotoWithTransientRetry(page, "/map?z=17&lat=55.7144&lng=37.81478&p=0&b=0", {
    waitUntil: "commit",
    timeout: 30_000,
  })

  // The map loads with the page; this viewport holds its loading state, then the map.
  const mapViewport = mapFeatureViewport(page)
  await expect(mapViewport).toBeVisible({ timeout: 30_000 })
  return { mapViewport, touchSession }
}

test("MapLibre captures wheel zoom without scrolling the page or shifting its viewport", async ({
  page,
}) => {
  await useMockApi(page)
  // Hold the MapLibre chunk so the loading state is measured before the map replaces it.
  let releaseMapChunk: () => void = () => undefined
  const mapChunkGate = new Promise<void>((resolve) => {
    releaseMapChunk = resolve
  })
  await page.route(/\/assets\/vendor-map-[^/]+\.js$/u, async (route) => {
    await mapChunkGate
    await route.continue()
  })
  const { mapViewport } = await openMapPage(page, { width: 1280, height: 900 })
  const loadingPlaceholder = page.getByTestId("map-loading-placeholder")
  await expect(loadingPlaceholder).toBeVisible()

  const initialScrollY = await page.evaluate(() => Math.round(window.scrollY))
  await page.mouse.move(12, 12)
  await page.mouse.wheel(0, 500)
  await expect
    .poll(() => page.evaluate(() => Math.round(window.scrollY)), {
      message: "wheel input outside the map must remain available to the page",
    })
    .toBeGreaterThan(initialScrollY)

  await mapViewport.scrollIntoViewIfNeeded()
  const beforeMapLoad = await mapViewport.boundingBox()
  expect(beforeMapLoad).not.toBeNull()
  const documentTopBefore =
    beforeMapLoad!.y + (await page.evaluate(() => Math.round(window.scrollY)))

  releaseMapChunk()
  const canvas = page.locator(".maplibregl-canvas")
  await expect(canvas).toBeVisible({ timeout: 30_000 })
  await expect(loadingPlaceholder).toHaveCount(0)

  const afterMapLoad = await mapViewport.boundingBox()
  expect(afterMapLoad).not.toBeNull()
  const documentTopAfter = afterMapLoad!.y + (await page.evaluate(() => Math.round(window.scrollY)))
  expect(Math.abs(documentTopAfter - documentTopBefore)).toBeLessThanOrEqual(1)
  expect(Math.abs(afterMapLoad!.height - beforeMapLoad!.height)).toBeLessThanOrEqual(1)

  const canvasBounds = await canvas.boundingBox()
  expect(canvasBounds).not.toBeNull()
  const scrollBeforeMapWheel = await page.evaluate(() => Math.round(window.scrollY))
  await page.evaluate(() => {
    const observedWindow = window as WindowWithWheelObservation
    observedWindow.__mapWheelObservation = null
    document.addEventListener(
      "wheel",
      (event) => {
        const target = event.target
        observedWindow.__mapWheelObservation = {
          defaultPrevented: event.defaultPrevented,
          targetInsideMap: target instanceof Element && target.closest(".maplibregl-map") !== null,
        }
      },
      { once: true, passive: true }
    )
  })

  await page.mouse.move(
    canvasBounds!.x + canvasBounds!.width / 2,
    canvasBounds!.y + canvasBounds!.height / 2
  )
  await page.mouse.wheel(0, 500)
  await expect
    .poll(() => page.evaluate(() => (window as WindowWithWheelObservation).__mapWheelObservation))
    .toEqual({ defaultPrevented: true, targetInsideMap: true })
  expect(await page.evaluate(() => Math.round(window.scrollY))).toBe(scrollBeforeMapWheel)
  await expect
    .poll(() => new URL(page.url()).searchParams.get("z"), {
      message: "a wheel gesture over the real map must update its camera viewport",
    })
    .not.toBe("17")
})

test("MapLibre captures a mobile two-finger pinch without page zoom or scroll", async ({
  page,
}) => {
  await useMockApi(page)
  const { mapViewport, touchSession } = await openMapPage(page, { width: 390, height: 844 }, true)
  expect(touchSession).not.toBeNull()

  try {
    await mapViewport.scrollIntoViewIfNeeded()
    const canvas = page.locator(".maplibregl-canvas")
    await expect(canvas).toBeVisible({ timeout: 30_000 })
    const canvasBounds = await canvas.boundingBox()
    expect(canvasBounds).not.toBeNull()

    const scrollBeforePinch = await page.evaluate(() => Math.round(window.scrollY))
    const pageScaleBeforePinch = await page.evaluate(() => window.visualViewport?.scale ?? 1)
    const zoomBeforePinch = new URL(page.url()).searchParams.get("z")
    const centerX = canvasBounds!.x + canvasBounds!.width / 2
    const centerY = canvasBounds!.y + canvasBounds!.height / 2

    await touchSession!.send("Input.dispatchTouchEvent", {
      type: "touchStart",
      touchPoints: [
        { id: 0, x: centerX - 24, y: centerY, force: 1 },
        { id: 1, x: centerX + 24, y: centerY, force: 1 },
      ],
    })
    await page.waitForTimeout(60)
    await touchSession!.send("Input.dispatchTouchEvent", {
      type: "touchMove",
      touchPoints: [
        { id: 0, x: centerX - 52, y: centerY, force: 1 },
        { id: 1, x: centerX + 52, y: centerY, force: 1 },
      ],
    })
    await page.waitForTimeout(60)
    await touchSession!.send("Input.dispatchTouchEvent", {
      type: "touchMove",
      touchPoints: [
        { id: 0, x: centerX - 72, y: centerY, force: 1 },
        { id: 1, x: centerX + 72, y: centerY, force: 1 },
      ],
    })
    await touchSession!.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] })

    await expect
      .poll(() => new URL(page.url()).searchParams.get("z"), {
        message: "a real two-finger gesture must change the MapLibre camera zoom",
      })
      .not.toBe(zoomBeforePinch)
    expect(await page.evaluate(() => Math.round(window.scrollY))).toBe(scrollBeforePinch)
    expect(await page.evaluate(() => window.visualViewport?.scale ?? 1)).toBeCloseTo(
      pageScaleBeforePinch,
      2
    )
  } finally {
    await touchSession!.send("Emulation.setTouchEmulationEnabled", { enabled: false })
    await touchSession!.detach()
  }
})

/*
 * Markers stay glued to their coordinates in every frame of every camera move
 * (see utils/mapMarkerAnchoring.ts for how a frame is measured).
 */

test("map markers stay on their coordinates through desktop mouse, wheel and camera moves", async ({
  page,
}) => {
  await useMockApi(page)
  // A level above the map's 16.5 zoom floor (CAMPUS_MIN_ZOOM), so wheeling out
  // still moves the camera before the floor stops it.
  await openAnchoringMap(page, {
    width: 1280,
    height: 900,
    zoom: 17.5,
    theme: "light",
    mobileTouch: false,
  })
  const layout = await readMarkerLayout(page)
  expectCoordinateLayout(layout)

  const dragStart = await emptyCanvasPoint(page, 48)
  const dragDirection = await towardCanvasCentre(page, dragStart)
  const drag = await sampleGesture(page, async () => {
    await page.mouse.move(dragStart.x, dragStart.y)
    await page.mouse.down()
    for (let step = 1; step <= 12; step += 1) {
      await page.mouse.move(
        dragStart.x + dragDirection.x * step * 14,
        dragStart.y + dragDirection.y * step * 8
      )
      await nextFrame(page)
    }
    await page.mouse.up()
  })
  expectMarkersGlued(drag, "mouse drag")
  expect(drag.maxTravel).toBeGreaterThan(100)

  const wheelPoint = await emptyCanvasPoint(page, 48)
  await page.mouse.move(wheelPoint.x, wheelPoint.y)
  const wheelOut = await sampleGesture(page, async () => {
    for (let notch = 0; notch < 4; notch += 1) {
      await page.mouse.wheel(0, 120)
      await nextFrame(page)
    }
  })
  expectMarkersGlued(wheelOut, "wheel zoom out")
  expect(wheelOut.zoomRange[1] - wheelOut.zoomRange[0]).toBeGreaterThan(0.5)

  const wheelIn = await sampleGesture(page, async () => {
    for (let notch = 0; notch < 4; notch += 1) {
      await page.mouse.wheel(0, -120)
      await nextFrame(page)
    }
  })
  expectMarkersGlued(wheelIn, "wheel zoom in")
  expect(wheelIn.zoomRange[1] - wheelIn.zoomRange[0]).toBeGreaterThan(0.5)

  const doubleClickPoint = await emptyCanvasPoint(page, 48)
  const doubleClick = await sampleGesture(page, () =>
    page.mouse.dblclick(doubleClickPoint.x, doubleClickPoint.y)
  )
  expectMarkersGlued(doubleClick, "double-click zoom")
  expect(doubleClick.zoomRange[1] - doubleClick.zoomRange[0]).toBeGreaterThan(0.5)

  const fly = await sampleGesture(page, () =>
    runCameraAnimation(page, "flyTo", {
      center: [37.8153, 55.7141],
      zoom: 15.4,
      pitch: 20,
      bearing: -30,
      duration: 700,
    })
  )
  expectMarkersGlued(fly, "flyTo")
  expect(fly.zoomRange[1] - fly.zoomRange[0]).toBeGreaterThan(1)

  // Selecting a building eases to it and opens its popup and the sidebar.
  const reachableBuilding = await page.evaluate(() =>
    [...document.querySelectorAll(".map-building-pin")].findIndex((pin) => {
      const rect = pin.getBoundingClientRect()
      const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2)
      return hit !== null && pin.contains(hit)
    })
  )
  expect(reachableBuilding, "a building pin must be clickable").toBeGreaterThanOrEqual(0)
  await page.locator(".map-building-pin").nth(reachableBuilding).click()
  await expect(page.locator(".map-building-pin--active")).toHaveCount(1)
  await expect(page.locator(".maplibregl-popup")).toHaveCount(1)
  await settleMap(page)

  const ease = await sampleGesture(page, () =>
    runCameraAnimation(page, "easeTo", {
      center: [37.8141, 55.7146],
      zoom: 17.6,
      pitch: 50,
      bearing: 25,
      duration: 600,
    })
  )
  expectMarkersGlued(ease, "easeTo with a selected building")
  expect(ease.popups).toBe(1)

  const popupWheelPoint = await emptyCanvasPoint(page, 48)
  await page.mouse.move(popupWheelPoint.x, popupWheelPoint.y)
  const wheelWithPopup = await sampleGesture(page, async () => {
    for (let notch = 0; notch < 3; notch += 1) {
      await page.mouse.wheel(0, 120)
      await nextFrame(page)
    }
  })
  expectMarkersGlued(wheelWithPopup, "wheel zoom with an open popup")
  expect(wheelWithPopup.popups).toBe(1)

  // No camera move changed where a marker sits relative to its coordinate.
  expect(await readMarkerLayout(page)).toEqual(layout)
})

test("map markers stay on their coordinates through mobile touch pan, pinch and camera moves", async ({
  page,
}) => {
  await useMockApi(page)
  // A level above the map's 16.5 zoom floor (CAMPUS_MIN_ZOOM), so a pinch out
  // still draws the markers together before the floor stops it.
  const touch = await openAnchoringMap(page, {
    width: 390,
    height: 844,
    zoom: 17.5,
    theme: "dark",
    mobileTouch: true,
  })
  expect(touch).not.toBeNull()
  try {
    const layout = await readMarkerLayout(page)
    expectCoordinateLayout(layout)

    const panStart = await emptyCanvasPoint(page, 40)
    const panDirection = await towardCanvasCentre(page, panStart)
    const pan = await sampleGesture(page, async () => {
      await touch!.send("Input.dispatchTouchEvent", {
        type: "touchStart",
        touchPoints: [{ id: 0, x: panStart.x, y: panStart.y, force: 1 }],
      })
      for (let step = 1; step <= 12; step += 1) {
        await nextFrame(page)
        await touch!.send("Input.dispatchTouchEvent", {
          type: "touchMove",
          touchPoints: [
            {
              id: 0,
              x: panStart.x + panDirection.x * step * 16,
              y: panStart.y + panDirection.y * step * 10,
              force: 1,
            },
          ],
        })
      }
      await nextFrame(page)
      await touch!.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] })
    })
    expectMarkersGlued(pan, "touch pan")
    expect(pan.maxTravel).toBeGreaterThan(80)

    // Pinching out draws the markers together, pinching in spreads them.
    const pinchOutCentre = await emptyCanvasPoint(page, 72)
    const pinchOut = await sampleGesture(page, () =>
      touchPinch(page, touch!, pinchOutCentre, 70, 20)
    )
    expectMarkersGlued(pinchOut, "pinch zoom out")
    expect(pinchOut.zoomRange[1] - pinchOut.zoomRange[0]).toBeGreaterThan(0.5)

    const pinchInCentre = await emptyCanvasPoint(page, 24)
    const pinchIn = await sampleGesture(page, () => touchPinch(page, touch!, pinchInCentre, 20, 70))
    expectMarkersGlued(pinchIn, "pinch zoom in")
    expect(pinchIn.zoomRange[1] - pinchIn.zoomRange[0]).toBeGreaterThan(0.5)

    // The pinch in ends about 1.8 levels above the floor; ease back by over one.
    const ease = await sampleGesture(page, () =>
      runCameraAnimation(page, "easeTo", {
        center: [37.8158, 55.7139],
        zoom: 17,
        pitch: 0,
        bearing: 40,
        duration: 600,
      })
    )
    expectMarkersGlued(ease, "easeTo")
    expect(ease.zoomRange[1] - ease.zoomRange[0]).toBeGreaterThan(1)

    expect(await readMarkerLayout(page)).toEqual(layout)
  } finally {
    await touch!.send("Emulation.setTouchEmulationEnabled", { enabled: false })
    await touch!.detach()
  }
})

/*
 * How pins, popups and the weather overlay are drawn over each other.
 */

/** At the map's zoom floor (CAMPUS_MIN_ZOOM), where markers sit closest. */
const DESKTOP_MAP = {
  width: 1280,
  height: 900,
  zoom: 16.5,
  theme: "light",
  mobileTouch: false,
} as const
/** The weather particle canvas, the only canvas on the map besides MapLibre's own. */
const WEATHER_CANVAS = ".maplibre-map-wrapper canvas:not(.maplibregl-canvas)"

async function centreOf(element: Locator): Promise<{ x: number; y: number }> {
  const box = await element.boundingBox()
  expect(box, "the element must be laid out").not.toBeNull()
  return { x: box!.x + box!.width / 2, y: box!.y + box!.height / 2 }
}

/** Pixels between the bottom of a popup, its tip included, and the top of a marker. */
async function clearanceAbove(popup: Locator, marker: Locator): Promise<number> {
  const [popupBox, markerBox] = await Promise.all([popup.boundingBox(), marker.boundingBox()])
  expect(popupBox && markerBox, "the popup and its marker must be laid out").toBeTruthy()
  return markerBox!.y - (popupBox!.y + popupBox!.height)
}

test("building pins grow on hover and selection about the point on their coordinate", async ({
  page,
}) => {
  await useMockApi(page)
  await openAnchoringMap(page, DESKTOP_MAP)
  const pin = await reachableMarker(page, ".map-building-pin")

  await pin.hover()
  await settleMap(page)
  expect(await computedScale(pin), "a hovered pin grows").toBeCloseTo(1.1, 3)
  expect(await markerDrift(pin)).toBeLessThanOrEqual(MAX_MARKER_DRIFT_PX)

  await pin.click()
  await expect(pin).toHaveClass(/\bmap-building-pin--active\b/u)
  await settleMap(page)
  expect(await computedScale(pin), "a selected pin grows further").toBeCloseTo(1.15, 3)
  expect(await markerDrift(pin)).toBeLessThanOrEqual(MAX_MARKER_DRIFT_PX)

  // With reduced motion a pin keeps its drawn size.
  await page.emulateMedia({ reducedMotion: "reduce" })
  await settleMap(page)
  expect(await computedScale(pin)).toBe(1)
  expect(await markerDrift(pin)).toBeLessThanOrEqual(MAX_MARKER_DRIFT_PX)
})

test("the selected building pin is drawn above neighbouring pins and under popups", async ({
  page,
}) => {
  await useMockApi(page)
  await openAnchoringMap(page, DESKTOP_MAP)
  // At the campus zoom floor the north-up view keeps every POI target clear of
  // the building pins (WCAG 2.5.8, fe0670b1f). The steepest pitch the map
  // allows, turned east, compresses the far rows until dots overlap pins again.
  await runCameraAnimation(page, "easeTo", { pitch: 70, bearing: 90, duration: 0 })
  await settleMap(page)
  // Tag a building pin and a POI dot that overlap it. POI markers follow the
  // building markers in the document, so the dot is drawn on top by default.
  const tagged = await page.evaluate(() => {
    const pinOf = (wrapper: Element) => wrapper.firstElementChild!.getBoundingClientRect()
    const wrappers = [...document.querySelectorAll(".maplibregl-marker")]
    for (const building of wrappers.filter((wrapper) =>
      wrapper.querySelector(":scope > .map-building-pin")
    )) {
      const neighbour = wrappers.find((wrapper) => {
        if (!wrapper.querySelector(":scope > .map-poi-pin")) return false
        const [a, b] = [pinOf(building), pinOf(wrapper)]
        const width = Math.min(a.right, b.right) - Math.max(a.left, b.left)
        const height = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top)
        return width >= 12 && height >= 12
      })
      if (neighbour) {
        building.setAttribute("data-probe", "building")
        neighbour.setAttribute("data-probe", "neighbour")
        return true
      }
    }
    return false
  })
  expect(tagged, "a POI dot must overlap a building pin at this zoom").toBe(true)
  const building = page.locator('[data-probe="building"] > .map-building-pin')
  const neighbour = page.locator('[data-probe="neighbour"] > .map-poi-pin')
  const layers = { building: '[data-probe="building"]', neighbour: '[data-probe="neighbour"]' }
  const overlapCentre = () =>
    page.evaluate(() => {
      const [a, b] = ["building", "neighbour"].map((name) =>
        document.querySelector(`[data-probe="${name}"] > *`)!.getBoundingClientRect()
      )
      return {
        x: (Math.max(a!.left, b!.left) + Math.min(a!.right, b!.right)) / 2,
        y: (Math.max(a!.top, b!.top) + Math.min(a!.bottom, b!.bottom)) / 2,
      }
    })

  const before = await paintOrderAt(page, await overlapCentre(), layers)
  expect(before.neighbour, "the later dot is drawn over an unselected pin").toBe(0)

  await building.focus()
  await page.keyboard.press("Enter")
  await expect(building).toHaveClass(/\bmap-building-pin--active\b/u)
  await settleMap(page)
  const selected = await paintOrderAt(page, await overlapCentre(), layers)
  expect(selected.building, "the selected pin is drawn over its neighbour").toBe(0)
  expect(selected.neighbour).toBeGreaterThan(0)

  // Hover the part of the dot the selected pin leaves uncovered: the dot's
  // tooltip opens above it and is drawn over the selected pin.
  const hoverPoint = await neighbour.evaluate((dot) => {
    const rect = dot.getBoundingClientRect()
    for (let dy = -16; dy <= 16; dy += 4) {
      for (let dx = -16; dx <= 16; dx += 4) {
        const x = rect.left + rect.width / 2 + dx
        const y = rect.top + rect.height / 2 + dy
        if (dot.contains(document.elementFromPoint(x, y))) return { x, y }
      }
    }
    return null
  })
  expect(hoverPoint, "part of the dot must stay uncovered").not.toBeNull()
  await page.mouse.move(hoverPoint!.x, hoverPoint!.y)
  const tooltip = page.locator(".maplibregl-popup.map-poi-tooltip")
  await expect(tooltip).toHaveCount(1)
  await settleMap(page)
  const tooltipOverPin = await page.evaluate(() => {
    const tip = document.querySelector(".map-poi-tooltip .maplibregl-popup-content")!
    const [a, b] = [tip, document.querySelector('[data-probe="building"] > *')!].map((element) =>
      element.getBoundingClientRect()
    )
    const left = Math.max(a!.left, b!.left)
    const right = Math.min(a!.right, b!.right)
    const top = Math.max(a!.top, b!.top)
    const bottom = Math.min(a!.bottom, b!.bottom)
    return right - left >= 2 && bottom - top >= 2
      ? { x: (left + right) / 2, y: (top + bottom) / 2 }
      : null
  })
  expect(tooltipOverPin, "the dot's tooltip must overlap the selected pin").not.toBeNull()
  const hovered = await paintOrderAt(page, tooltipOverPin!, {
    tooltip: ".map-poi-tooltip",
    building: layers.building,
  })
  expect(hovered.tooltip, "a popup is drawn over the selected pin").toBe(0)
  expect(hovered.building).toBeGreaterThan(0)
})

test("weather draws over the map imagery and under the markers and popups", async ({ page }) => {
  await useMockApi(page)
  await page.addInitScript(() => {
    // Weather particles stay off on devices that report few cores or little memory.
    Object.defineProperty(Navigator.prototype, "hardwareConcurrency", { get: () => 8 })
    Object.defineProperty(Navigator.prototype, "deviceMemory", { get: () => 8 })
  })
  await page.route(/^https:\/\/api\.open-meteo\.com\//u, (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ current: { temperature_2m: 3, weather_code: 63, is_day: 1 } }),
    })
  )
  await openAnchoringMap(page, DESKTOP_MAP)
  await expect(page.locator(WEATHER_CANVAS)).toHaveCount(1)
  const layers = { pin: ".maplibregl-marker", weather: WEATHER_CANVAS, map: ".maplibregl-canvas" }

  const pin = await reachableMarker(page, ".map-building-pin")
  const overPin = await paintOrderAt(page, await centreOf(pin), layers, WEATHER_CANVAS)
  expect(overPin.pin, "the pin is drawn on top").toBe(0)
  expect(overPin.weather, "weather is drawn under the pin").toBeGreaterThan(overPin.pin)
  expect(overPin.map, "weather is drawn over the map").toBeGreaterThan(overPin.weather)

  await pin.click()
  const popup = page.locator(".maplibregl-popup-content")
  await expect(popup).toHaveCount(1)
  await settleMap(page)
  const overPopup = await paintOrderAt(
    page,
    await centreOf(popup),
    { popup: ".maplibregl-popup", weather: WEATHER_CANVAS },
    WEATHER_CANVAS
  )
  expect(overPopup.popup, "the popup is drawn on top").toBe(0)
  expect(overPopup.weather, "weather is drawn under the popup").toBeGreaterThan(0)
})

test("popups and tooltips open clear of their marker as drawn", async ({ page }) => {
  await useMockApi(page)
  await openAnchoringMap(page, DESKTOP_MAP)

  // A POI dot grows while hovered, and stays hovered while its popup opens.
  const poi = await reachableMarker(page, ".map-poi-pin")
  await poi.hover()
  const tooltip = page.locator(".maplibregl-popup.map-poi-tooltip")
  await expect(tooltip).toHaveCount(1)
  await settleMap(page)
  expect(await clearanceAbove(tooltip, poi), "POI tooltip").toBeGreaterThanOrEqual(0)

  await poi.click()
  const popup = page.locator(".maplibregl-popup.map-popup-premium")
  await expect(popup).toHaveCount(1)
  await settleMap(page)
  expect(await clearanceAbove(popup, poi), "POI popup").toBeGreaterThanOrEqual(0)

  const event = await reachableMarker(page, ".map-event-pin")
  await event.click()
  await expect(popup).toHaveCount(1)
  await settleMap(page)
  expect(await clearanceAbove(popup, event), "event popup").toBeGreaterThanOrEqual(0)

  const building = await reachableMarker(page, ".map-building-pin")
  await building.click()
  await expect(building).toHaveClass(/\bmap-building-pin--active\b/u)
  await expect(popup).toHaveCount(1)
  await settleMap(page)
  expect(await clearanceAbove(popup, building), "building popup").toBeGreaterThanOrEqual(0)
})
