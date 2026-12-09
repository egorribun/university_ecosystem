import { expect, loginAs, test } from "./fixtures"
import type { Locator, Page } from "@playwright/test"

const CAMPUS_CENTER = { longitude: 37.81478, latitude: 55.7144 }
const CENTER_TOLERANCE_DEGREES = 0.0001
const MAP_URL = "/map?z=17&lat=55.7144&lng=37.81478&p=0&b=0"
const STABILITY_FRAME_COUNT = 6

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
                [CAMPUS_CENTER.longitude - 0.003, CAMPUS_CENTER.latitude],
                [CAMPUS_CENTER.longitude + 0.003, CAMPUS_CENTER.latitude],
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

type Camera = { zoom: number; latitude: number; longitude: number }
type PagePosition = {
  scrollX: number
  scrollY: number
  viewportOffsetLeft: number
  viewportOffsetTop: number
  viewportScale: number
}

async function readCamera(page: Page): Promise<Camera> {
  return page.evaluate(() => {
    const query = new URLSearchParams(window.location.search)
    return {
      zoom: Number(query.get("z")),
      latitude: Number(query.get("lat")),
      longitude: Number(query.get("lng")),
    }
  })
}

async function readPagePosition(page: Page): Promise<PagePosition> {
  return page.evaluate(() => {
    const visualViewport = window.visualViewport
    return {
      scrollX: Math.round(window.scrollX),
      scrollY: Math.round(window.scrollY),
      viewportOffsetLeft: Math.round(visualViewport?.offsetLeft ?? 0),
      viewportOffsetTop: Math.round(visualViewport?.offsetTop ?? 0),
      viewportScale: Number((visualViewport?.scale ?? 1).toFixed(2)),
    }
  })
}

async function expectPagePositionStableForFrames(
  page: Page,
  initialPosition: PagePosition,
  gesture: "wheel" | "pinch" | "pan"
) {
  const samples = await page.evaluate(async (sampleCount) => {
    const readPosition = () => {
      const visualViewport = window.visualViewport
      return {
        scrollX: Math.round(window.scrollX),
        scrollY: Math.round(window.scrollY),
        viewportOffsetLeft: Math.round(visualViewport?.offsetLeft ?? 0),
        viewportOffsetTop: Math.round(visualViewport?.offsetTop ?? 0),
        viewportScale: Number((visualViewport?.scale ?? 1).toFixed(2)),
      }
    }

    const positions = []
    for (let frameIndex = 0; frameIndex < sampleCount; frameIndex += 1) {
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
      positions.push(readPosition())
    }
    return positions
  }, STABILITY_FRAME_COUNT)

  expect(
    samples,
    `${gesture} must preserve page and visual viewport across settled frames`
  ).toEqual(Array.from({ length: STABILITY_FRAME_COUNT }, () => initialPosition))
}

function expectCenterNear(camera: Camera, expected: Pick<Camera, "latitude" | "longitude">) {
  expect(Math.abs(camera.latitude - expected.latitude)).toBeLessThanOrEqual(
    CENTER_TOLERANCE_DEGREES
  )
  expect(Math.abs(camera.longitude - expected.longitude)).toBeLessThanOrEqual(
    CENTER_TOLERANCE_DEGREES
  )
}

async function openLiveMap(page: Page, viewport: { width: number; height: number }, touch = false) {
  await page.setViewportSize(viewport)
  const touchSession = touch ? await page.context().newCDPSession(page) : null

  try {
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

    await page.emulateMedia({ colorScheme: "light", reducedMotion: "reduce" })
    await page.route("https://tiles.openfreemap.org/styles/**", (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(deterministicStyle),
      })
    )
    await page.route("https://tiles.openfreemap.org/data/v3/**", (route) =>
      route.fulfill({ status: 200, contentType: "application/x-protobuf", body: Buffer.alloc(0) })
    )

    await loginAs(page, "student")
    await page.goto(MAP_URL, { waitUntil: "commit" })
    // The map loads with the page; its placeholder is only a loading state, not a control.
    const mapViewport = mapFeatureViewport(page)
    await expect(mapViewport).toBeVisible({ timeout: 30_000 })
    await mapViewport.scrollIntoViewIfNeeded()

    const canvas = page.locator(".maplibregl-canvas")
    await expect(canvas).toBeVisible({ timeout: 30_000 })
    await expect
      .poll(async () => {
        const camera = await readCamera(page)
        return Number.isFinite(camera.zoom) && Number.isFinite(camera.latitude)
      })
      .toBe(true)

    return { canvas, touchSession }
  } catch (error) {
    if (touchSession) {
      await touchSession.send("Emulation.setTouchEmulationEnabled", { enabled: false })
      await touchSession.detach()
    }
    throw error
  }
}

test("live map captures wheel zoom without page scroll or center drift", async ({
  page,
  browserName,
}) => {
  test.skip(browserName !== "chromium", "the map gesture requires Chromium WebGL")
  test.skip((page.viewportSize()?.width ?? 0) < 640, "wheel scenario runs in the desktop project")

  const { canvas } = await openLiveMap(page, { width: 1440, height: 900 })
  const before = await readCamera(page)
  expect(before.zoom).toBe(17)
  expectCenterNear(before, CAMPUS_CENTER)
  const pagePositionBefore = await readPagePosition(page)
  const canvasBounds = await canvas.boundingBox()
  expect(canvasBounds).not.toBeNull()

  await page.mouse.move(
    canvasBounds!.x + canvasBounds!.width / 2,
    canvasBounds!.y + canvasBounds!.height / 2
  )
  expect(await wheelAndReadEndFrame(page)).toBe(pagePositionBefore.scrollY)

  await expect
    .poll(async () => (await readCamera(page)).zoom, {
      message: "wheel input over the live map must change the map zoom",
    })
    .not.toBe(before.zoom)
  expect(await readPagePosition(page)).toEqual(pagePositionBefore)
  await expectPagePositionStableForFrames(page, pagePositionBefore, "wheel")
  expectCenterNear(await readCamera(page), before)
})

test("live map leaves page scrolling available outside the map", async ({ page, browserName }) => {
  test.skip(browserName !== "chromium", "the map gesture requires Chromium WebGL")
  test.skip((page.viewportSize()?.width ?? 0) < 640, "wheel scenario runs in the desktop project")

  const { canvas } = await openLiveMap(page, { width: 1440, height: 900 })
  const canvasBounds = await canvas.boundingBox()
  expect(canvasBounds).not.toBeNull()
  const pointer = { x: 12, y: 12 }
  const pointInsideCanvas =
    pointer.x >= canvasBounds!.x &&
    pointer.x <= canvasBounds!.x + canvasBounds!.width &&
    pointer.y >= canvasBounds!.y &&
    pointer.y <= canvasBounds!.y + canvasBounds!.height
  expect(pointInsideCanvas, "the page-level wheel point is outside the map canvas").toBe(false)
  const pointInsideMap = await page.evaluate(({ x, y }) => {
    const target = document.elementFromPoint(x, y)
    return target instanceof Element && target.closest(".maplibregl-map") !== null
  }, pointer)
  expect(pointInsideMap, "the page-level wheel target is outside MapLibre").toBe(false)

  await page.evaluate(() => window.scrollTo(0, 0))
  const cameraBeforeWheel = await readCamera(page)
  const pagePositionBeforeWheel = await readPagePosition(page)
  expect(pagePositionBeforeWheel.scrollY).toBe(0)
  await page.mouse.move(pointer.x, pointer.y)
  await page.mouse.wheel(0, 500)

  await expect
    .poll(async () => (await readPagePosition(page)).scrollY, {
      message: "wheel input outside the map remains available to the document",
    })
    .toBeGreaterThan(pagePositionBeforeWheel.scrollY)
  const pagePositionAfterWheel = await readPagePosition(page)
  expect(pagePositionAfterWheel.scrollX).toBe(pagePositionBeforeWheel.scrollX)
  expect(pagePositionAfterWheel.viewportScale).toBe(pagePositionBeforeWheel.viewportScale)
  expect(await readCamera(page)).toEqual(cameraBeforeWheel)
  await expectPagePositionStableForFrames(page, pagePositionAfterWheel, "wheel")
})

test("live mobile map keeps pinch and one-finger pan inside the map", async ({
  page,
  browserName,
}) => {
  test.skip(browserName !== "chromium", "touch gestures require Chromium CDP")
  test.skip((page.viewportSize()?.width ?? 0) >= 640, "touch scenario runs in the mobile project")

  const { canvas, touchSession } = await openLiveMap(page, { width: 390, height: 844 }, true)
  await expect(page.locator("html")).toHaveAttribute("data-color-scheme", "light")
  expect(touchSession).not.toBeNull()

  try {
    await canvas.scrollIntoViewIfNeeded()
    const waitForTouchOrigin = async (offsets: readonly number[]) => {
      const result: {
        value: { x: number; y: number; camera: Camera; pagePosition: PagePosition } | null
      } = { value: null }
      await expect
        .poll(
          async () => {
            const candidate = await canvas.evaluate((element, xOffsets) => {
              const container = element.closest(".maplibregl-canvas-container")
              const rect = element.getBoundingClientRect()
              if (!container || rect.width <= 0 || rect.height <= 0) return null
              const x = rect.x + rect.width / 2
              const y = rect.y + rect.height / 2
              const targets = xOffsets.map((offset) => document.elementFromPoint(x + offset, y))
              if (!targets.every((target) => target && container.contains(target))) return null
              // Snapshot the same URL and viewport fields as the assertions in this task,
              // in the same browser turn as the hit test.
              const query = new URLSearchParams(window.location.search)
              const visualViewport = window.visualViewport
              return {
                x,
                y,
                camera: {
                  zoom: Number(query.get("z")),
                  latitude: Number(query.get("lat")),
                  longitude: Number(query.get("lng")),
                },
                pagePosition: {
                  scrollX: Math.round(window.scrollX),
                  scrollY: Math.round(window.scrollY),
                  viewportOffsetLeft: Math.round(visualViewport?.offsetLeft ?? 0),
                  viewportOffsetTop: Math.round(visualViewport?.offsetTop ?? 0),
                  viewportScale: Number((visualViewport?.scale ?? 1).toFixed(2)),
                },
              }
            }, offsets)
            if (candidate) result.value = candidate
            return candidate !== null
          },
          { message: "touch origins must hit the live map interaction surface" }
        )
        .toBe(true)
      if (!result.value) throw new Error("touch origin was not captured")
      return result.value
    }
    const pinchOrigin = await waitForTouchOrigin([-24, 24])
    const initialCamera = pinchOrigin.camera
    expect(initialCamera.zoom).toBe(17)
    expectCenterNear(initialCamera, CAMPUS_CENTER)
    const pagePositionBeforePinch = pinchOrigin.pagePosition
    const { x: centerX, y: centerY } = pinchOrigin

    await touchSession!.send("Input.dispatchTouchEvent", {
      type: "touchStart",
      touchPoints: [
        { id: 0, x: centerX - 24, y: centerY, force: 1 },
        { id: 1, x: centerX + 24, y: centerY, force: 1 },
      ],
    })
    await waitForAnimationFrames(page, 2)
    await touchSession!.send("Input.dispatchTouchEvent", {
      type: "touchMove",
      touchPoints: [
        { id: 0, x: centerX - 52, y: centerY, force: 1 },
        { id: 1, x: centerX + 52, y: centerY, force: 1 },
      ],
    })
    await waitForAnimationFrames(page, 2)
    await touchSession!.send("Input.dispatchTouchEvent", {
      type: "touchMove",
      touchPoints: [
        { id: 0, x: centerX - 72, y: centerY, force: 1 },
        { id: 1, x: centerX + 72, y: centerY, force: 1 },
      ],
    })
    await armGestureEndFrame(page, "touchend")
    await touchSession!.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] })
    expect(await readGestureEndFrame(page)).toBe(pagePositionBeforePinch.scrollY)

    await expect
      .poll(async () => (await readCamera(page)).zoom, {
        message: "two-finger touch must zoom the live map",
      })
      .not.toBe(initialCamera.zoom)
    expect(await readPagePosition(page)).toEqual(pagePositionBeforePinch)
    await expectPagePositionStableForFrames(page, pagePositionBeforePinch, "pinch")
    expectCenterNear(await readCamera(page), initialCamera)

    const panOrigin = await waitForTouchOrigin([0])
    const beforePan = panOrigin.camera
    const pagePositionBeforePan = panOrigin.pagePosition
    await touchSession!.send("Input.dispatchTouchEvent", {
      type: "touchStart",
      touchPoints: [{ id: 0, x: panOrigin.x, y: panOrigin.y, force: 1 }],
    })
    await waitForAnimationFrames(page, 2)
    await touchSession!.send("Input.dispatchTouchEvent", {
      type: "touchMove",
      touchPoints: [{ id: 0, x: panOrigin.x, y: panOrigin.y + 70, force: 1 }],
    })
    await waitForAnimationFrames(page, 2)
    await touchSession!.send("Input.dispatchTouchEvent", {
      type: "touchMove",
      touchPoints: [{ id: 0, x: panOrigin.x, y: panOrigin.y + 145, force: 1 }],
    })
    await touchSession!.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] })

    await expect
      .poll(async () => (await readCamera(page)).latitude, {
        message: "one-finger touch must pan the live map camera",
      })
      .not.toBe(beforePan.latitude)
    expect(await readPagePosition(page)).toEqual(pagePositionBeforePan)
    await expectPagePositionStableForFrames(page, pagePositionBeforePan, "pan")
  } finally {
    try {
      await touchSession!
        .send("Emulation.setTouchEmulationEnabled", { enabled: false })
        .catch(() => undefined)
    } finally {
      await touchSession!.detach().catch(() => undefined)
    }
  }
})

async function waitForAnimationFrames(page: Page, frameCount: number): Promise<void> {
  await page.evaluate(
    (count) =>
      new Promise<void>((resolve) => {
        let remaining = count
        const step = () => {
          remaining -= 1
          if (remaining <= 0) resolve()
          else requestAnimationFrame(step)
        }
        requestAnimationFrame(step)
      }),
    frameCount
  )
}

// Arm before dispatch so the browser, not the test runner, captures the first
// animation frame after the actual wheel or touchend event.
async function armGestureEndFrame(page: Page, eventType: "wheel" | "touchend") {
  await page.evaluate((type) => {
    const probeWindow = window as Window & { __r17GestureEndFrame?: Promise<number> }
    if (probeWindow.__r17GestureEndFrame) throw new Error("Gesture-end frame probe already exists")
    probeWindow.__r17GestureEndFrame = new Promise<number>((resolve) => {
      window.addEventListener(
        type,
        () => requestAnimationFrame(() => resolve(Math.round(window.scrollY))),
        { capture: true, once: true, passive: true }
      )
    })
  }, eventType)
}

async function readGestureEndFrame(page: Page): Promise<number> {
  return page.evaluate(async () => {
    const probeWindow = window as Window & { __r17GestureEndFrame?: Promise<number> }
    const frame = probeWindow.__r17GestureEndFrame
    if (!frame) throw new Error("Gesture-end frame probe is missing")
    const scrollY = await frame
    delete probeWindow.__r17GestureEndFrame
    return scrollY
  })
}

async function wheelAndReadEndFrame(page: Page): Promise<number> {
  await armGestureEndFrame(page, "wheel")
  await page.mouse.wheel(0, 500)
  return readGestureEndFrame(page)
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
