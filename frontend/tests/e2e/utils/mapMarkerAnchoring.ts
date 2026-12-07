import type { CDPSession, Locator, Page } from "@playwright/test"
import { expect } from "../test"
import { gotoWithTransientRetry } from "./navigation"

/**
 * Frame sampling for "map markers stay on their coordinates".
 *
 * Each sampled frame compares the anchored point of every marker (the bottom
 * centre of a pin, the centre of a POI dot) with the point MapLibre projects
 * its coordinate to in that frame, plus the marker's own fixed offset. Only
 * markers that share one coordinate have an offset. Open popups are measured
 * the same way, and the canvas must cover the marker layer exactly. Overlays
 * are measured while their coordinate is in or near the view.
 */

export const MAX_MARKER_DRIFT_PX = 1
/** Frames with an unchanged camera that close a sampled gesture. */
const SETTLE_FRAMES = 12
const PINCH_STEPS = 10

const EMPTY_STYLE = {
  version: 8,
  sources: {},
  layers: [{ id: "background", type: "background", paint: { "background-color": "#eceae6" } }],
}

/** Three events in two campus buildings: one building holds two of them. */
const BUILDING_EVENTS = [
  { id: "uuid-marker-1", location: "ГУК-301" },
  { id: "uuid-marker-2", location: "ГУК-214" },
  { id: "uuid-marker-3", location: "ПА-105" },
].map(({ id, location }, index) => ({
  id,
  title: `Событие ${index + 1}`,
  description: "Событие на карте",
  location,
  location_en: location,
  event_type: "lecture",
  event_type_en: "lecture",
  starts_at: `2026-12-${10 + index}T09:00:00Z`,
  ends_at: `2026-12-${10 + index}T11:00:00Z`,
  created_at: "2026-12-01T09:00:00Z",
  created_by: "uuid-1",
  is_active: true,
  about: null,
  about_en: null,
  files: [],
  participant_count: index,
  is_registered: false,
  my_qr_code: null,
}))

export interface GestureSummary {
  frames: number
  movingFrames: number
  /** Markers measured in at least one frame. */
  markers: number
  popups: number
  maxDrift: number
  worst: string
  maxCanvasMisalignment: number
  zoomRange: [number, number]
  /** Largest screen distance the starting centre travelled during the sample. */
  maxTravel: number
}

export interface MarkerLayoutEntry {
  key: string
  offset: [number, number]
}

type ProbeHandle = {
  start: (settleFrames: number) => void
  finish: () => Promise<GestureSummary>
  layout: () => MarkerLayoutEntry[]
  drift: (pin: Element) => number
  settled: () => Promise<void>
  map: {
    easeTo: (options: Record<string, unknown>) => void
    flyTo: (options: Record<string, unknown>) => void
  }
}

type ProbeWindow = Window & { __markerProbe: ProbeHandle }

export async function nextFrame(page: Page): Promise<void> {
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())))
}

/** The events list the map requests, with or without the API version prefix. */
const EVENTS_PATHS = new Set(["/api/events", "/api/events/", "/api/v1/events", "/api/v1/events/"])

/**
 * Open a pitched view of the campus at the given zoom with three building
 * events, normal motion and the given theme, and wait until it is settled.
 * Install the mock API first: the events served here take precedence over its
 * own.
 */
export async function openAnchoringMap(
  page: Page,
  options: {
    width: number
    height: number
    zoom: number
    theme: "light" | "dark"
    mobileTouch: boolean
  }
): Promise<CDPSession | null> {
  await page.route(
    (url) => EVENTS_PATHS.has(url.pathname),
    (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          items: BUILDING_EVENTS,
          total: BUILDING_EVENTS.length,
          limit: 50,
          cursor: null,
          next_cursor: null,
          has_more: false,
        }),
      })
  )
  await page.route(/^https:\/\/tiles\.openfreemap\.org\/styles\//u, (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(EMPTY_STYLE),
    })
  )
  await page.addInitScript((mode) => localStorage.setItem("ue-mode", mode), options.theme)
  await page.emulateMedia({ colorScheme: options.theme, reducedMotion: "no-preference" })
  await page.setViewportSize({ width: options.width, height: options.height })

  let touchSession: CDPSession | null = null
  if (options.mobileTouch) {
    touchSession = await page.context().newCDPSession(page)
    await touchSession.send("Emulation.setDeviceMetricsOverride", {
      width: options.width,
      height: options.height,
      deviceScaleFactor: 1,
      mobile: true,
    })
    await touchSession.send("Emulation.setTouchEmulationEnabled", {
      enabled: true,
      maxTouchPoints: 2,
    })
  }

  // A restored, pitched viewport: the campus without the fly-in.
  await gotoWithTransientRetry(page, `/map?z=${options.zoom}&lat=55.7144&lng=37.81478&p=45&b=0`, {
    waitUntil: "commit",
  })
  await expect
    .poll(() => page.evaluate(() => document.documentElement.classList.contains("dark")))
    .toBe(options.theme === "dark")
  await page.locator(".map-viewport[data-map-fullscreen-root]").scrollIntoViewIfNeeded()
  await expect(page.locator(".maplibregl-canvas")).toBeVisible()
  await installMarkerProbe(page)
  // Three event pins join the building and POI markers once the events load.
  await expect(page.locator(".map-event-pin")).toHaveCount(BUILDING_EVENTS.length)
  await settleMap(page)
  return touchSession
}

/**
 * Expose the page's MapLibre map and a frame sampler. The app does not expose
 * its map, so the probe reads react-map-gl's map context, and the MapLibre
 * instance of each marker and popup, from the React tree that renders them.
 */
async function installMarkerProbe(page: Page): Promise<void> {
  await page.waitForFunction(() => {
    type Hook = { memoizedState?: unknown; next?: Hook | null }
    type Fiber = {
      memoizedProps?: Record<string, unknown> | null
      memoizedState?: Hook | null
      child?: Fiber | null
      sibling?: Fiber | null
      return?: Fiber | null
    }
    type LngLat = [number, number]
    type Overlay = {
      getLngLat: () => { lng: number; lat: number }
      getOffset?: () => { x: number; y: number }
      options?: { offset?: unknown }
    }
    type ProbeMap = {
      loaded: () => boolean
      isMoving: () => boolean
      project: (lngLat: LngLat) => { x: number; y: number }
      getContainer: () => HTMLElement
      getCanvas: () => HTMLCanvasElement
      getZoom: () => number
      getPitch: () => number
      getBearing: () => number
      getCenter: () => { lng: number; lat: number }
    }
    const probeWindow = window as unknown as { __markerProbe?: unknown }
    if (probeWindow.__markerProbe) return true

    const fiberOf = (element: Element): Fiber | undefined => {
      const key = Object.keys(element).find((name) => name.startsWith("__reactFiber$"))
      return key ? (element as unknown as Record<string, Fiber>)[key] : undefined
    }
    const container = document.querySelector(".maplibregl-map")
    const root = container ? fiberOf(container) : undefined
    let found: ProbeMap | null = null
    const pending: Fiber[] = root?.child ? [root.child] : []
    while (pending.length > 0 && !found) {
      const fiber = pending.pop()!
      const value = fiber.memoizedProps?.value as
        { map?: { getMap?: () => ProbeMap } | null } | undefined
      if (typeof value?.map?.getMap === "function") found = value.map.getMap()
      if (fiber.child) pending.push(fiber.child)
      if (fiber.sibling) pending.push(fiber.sibling)
    }
    if (!found || !found.loaded()) return false
    const map: ProbeMap = found
    /** How far outside the view an overlay's coordinate is still measured. */
    const NEAR_VIEW_PX = 200

    /**
     * The MapLibre Marker or Popup that react-map-gl keeps in a hook of the
     * overlay component holding an element. Its live position and offset are
     * what MapLibre places, whichever of a fiber's two copies the DOM points to.
     */
    const overlayInstance = (element: Element | null): Overlay => {
      let fiber = element ? fiberOf(element) : undefined
      while (fiber) {
        for (let hook = fiber.memoizedState; hook; hook = hook.next) {
          const value = hook.memoizedState
          if (Array.isArray(value) && typeof value[0]?.getLngLat === "function") {
            return value[0] as Overlay
          }
        }
        fiber = fiber.return ?? undefined
      }
      throw new Error("A map overlay is not rendered by react-map-gl")
    }
    /** Marker and bottom-anchored popup offsets as a screen-space point. */
    const pointOffset = (offset: unknown): [number, number] => {
      if (Array.isArray(offset)) return [Number(offset[0]), Number(offset[1])]
      if (typeof offset === "number") return [0, -offset]
      return [0, 0]
    }

    const readMarker = (wrapper: Element) => {
      const pin = wrapper.firstElementChild as HTMLElement
      const marker = overlayInstance(pin)
      const lngLat = marker.getLngLat()
      const offset = marker.getOffset!()
      return {
        pin,
        label: pin.getAttribute("aria-label") ?? pin.className,
        lngLat: [lngLat.lng, lngLat.lat] as LngLat,
        offset: [offset.x, offset.y] as [number, number],
        centred: wrapper.classList.contains("maplibregl-marker-anchor-center"),
      }
    }
    const readMarkers = () => [...document.querySelectorAll(".maplibregl-marker")].map(readMarker)

    /** How far a marker is drawn from its coordinate plus offset, in CSS pixels. */
    const markerDrift = (
      marker: ReturnType<typeof readMarker>,
      box: DOMRect,
      point = map.project(marker.lngLat)
    ) => {
      const rect = marker.pin.getBoundingClientRect()
      const x = rect.left + rect.width / 2
      const y = marker.centred ? rect.top + rect.height / 2 : rect.bottom
      return Math.hypot(
        x - (box.left + point.x + marker.offset[0]),
        y - (box.top + point.y + marker.offset[1])
      )
    }

    const readPopups = () =>
      [...document.querySelectorAll<HTMLElement>(".maplibregl-popup")].map((popup) => {
        const content = popup.querySelector(".maplibregl-popup-content > div")
        const instance = overlayInstance(content?.firstElementChild ?? content ?? null)
        const lngLat = instance.getLngLat()
        return {
          popup,
          lngLat: [lngLat.lng, lngLat.lat] as LngLat,
          offset: pointOffset(instance.options?.offset),
        }
      })

    const camera = () => {
      const center = map.getCenter()
      return [center.lng, center.lat, map.getZoom(), map.getPitch(), map.getBearing()]
    }

    const sample = (settleFrames: number) =>
      new Promise((resolve) => {
        const markers = readMarkers()
        const popups = readPopups()
        const start = map.getCenter()
        const startCentre: LngLat = [start.lng, start.lat]
        const origin = map.project(startCentre)
        const measuredMarkers = new Set<number>()
        let frames = 0
        let movingFrames = 0
        let stillFrames = 0
        let maxDrift = 0
        let worst = "none"
        let maxCanvasMisalignment = 0
        let zoomMin = map.getZoom()
        let zoomMax = zoomMin
        let maxTravel = 0
        let previous = camera()

        const measure = () => {
          const box = map.getContainer().getBoundingClientRect()
          const canvas = map.getCanvas().getBoundingClientRect()
          maxCanvasMisalignment = Math.max(
            maxCanvasMisalignment,
            Math.abs(canvas.left - box.left),
            Math.abs(canvas.top - box.top),
            Math.abs(canvas.right - box.right),
            Math.abs(canvas.bottom - box.bottom)
          )
          // Only overlays near the view are drawn where they can be seen; far
          // beyond a pitched horizon a projection runs to millions of pixels.
          const nearView = (point: { x: number; y: number }) =>
            point.x >= -NEAR_VIEW_PX &&
            point.x <= box.width + NEAR_VIEW_PX &&
            point.y >= -NEAR_VIEW_PX &&
            point.y <= box.height + NEAR_VIEW_PX
          markers.forEach((marker, index) => {
            const point = map.project(marker.lngLat)
            if (!nearView(point)) return
            measuredMarkers.add(index)
            const drift = markerDrift(marker, box, point)
            if (drift > maxDrift) {
              maxDrift = drift
              worst = `${marker.label} in frame ${frames}`
            }
          })
          for (const popup of popups) {
            const point = map.project(popup.lngLat)
            if (!nearView(point)) continue
            const rect = popup.popup.getBoundingClientRect()
            const drift = Math.hypot(
              rect.left + rect.width / 2 - (box.left + point.x + popup.offset[0]),
              rect.bottom - (box.top + point.y + popup.offset[1])
            )
            if (drift > maxDrift) {
              maxDrift = drift
              worst = `popup in frame ${frames}`
            }
          }
          const travelled = map.project(startCentre)
          maxTravel = Math.max(
            maxTravel,
            Math.hypot(travelled.x - origin.x, travelled.y - origin.y)
          )
          const zoom = map.getZoom()
          zoomMin = Math.min(zoomMin, zoom)
          zoomMax = Math.max(zoomMax, zoom)
        }

        const onFrame = () => {
          measure()
          frames += 1
          const current = camera()
          const moved = current.some((value, index) => value !== previous[index])
          previous = current
          if (moved) movingFrames += 1
          stillFrames = moved || map.isMoving() ? 0 : stillFrames + 1
          if (stillFrames >= settleFrames && !probe.gestureRunning) {
            resolve({
              frames,
              movingFrames,
              markers: measuredMarkers.size,
              popups: popups.length,
              maxDrift,
              worst,
              maxCanvasMisalignment,
              zoomRange: [zoomMin, zoomMax],
              maxTravel,
            })
            return
          }
          requestAnimationFrame(onFrame)
        }
        requestAnimationFrame(onFrame)
      })

    const probe = {
      map,
      gestureRunning: false,
      sampling: null as Promise<unknown> | null,
      start(settleFrames: number) {
        probe.gestureRunning = true
        probe.sampling = sample(settleFrames)
      },
      finish() {
        probe.gestureRunning = false
        return probe.sampling
      },
      layout: () =>
        readMarkers().map((marker) => ({
          // MapLibre re-wraps a marker's longitude as it renders, which can
          // change the last digits of the coordinate it reports.
          key: `${marker.lngLat[0].toFixed(7)},${marker.lngLat[1].toFixed(7)}`,
          offset: marker.offset,
        })),
      drift: (pin: Element) =>
        markerDrift(
          readMarker(pin.closest(".maplibregl-marker")!),
          map.getContainer().getBoundingClientRect()
        ),
      /** Resolve once the camera is still and every finite animation has ended. */
      settled: () =>
        new Promise<void>((resolve) => {
          let still = 0
          const check = () => {
            const animating = document
              .getAnimations()
              .some(
                (animation) =>
                  animation.playState === "running" &&
                  animation.effect?.getTiming().iterations !== Infinity
              )
            still = map.isMoving() || animating ? 0 : still + 1
            if (still >= 2) resolve()
            else requestAnimationFrame(check)
          }
          requestAnimationFrame(check)
        }),
    }
    probeWindow.__markerProbe = probe
    return true
  })
}

export async function settleMap(page: Page): Promise<void> {
  await page.evaluate(() => (window as unknown as ProbeWindow).__markerProbe.settled())
}

/** How far a marker pin is drawn from its coordinate plus offset, now. */
export async function markerDrift(pin: Locator): Promise<number> {
  return pin.evaluate((element) => (window as unknown as ProbeWindow).__markerProbe.drift(element))
}

/** The scale an element's computed transform applies; 1 without a transform. */
export async function computedScale(element: Locator): Promise<number> {
  return element.evaluate((node) => {
    const { transform } = getComputedStyle(node)
    return transform === "none" ? 1 : new DOMMatrixReadOnly(transform).a
  })
}

/**
 * The first marker pin matching `selector` that the pointer reaches at its
 * centre, with room around it on the map for the popup it opens.
 */
export async function reachableMarker(page: Page, selector: string): Promise<Locator> {
  const index = await page.evaluate((pinSelector) => {
    const canvas = document.querySelector(".maplibregl-canvas")!.getBoundingClientRect()
    const top = Math.max(canvas.top, 0)
    const bottom = Math.min(canvas.bottom, window.innerHeight)
    return [...document.querySelectorAll(pinSelector)].findIndex((pin) => {
      const rect = pin.getBoundingClientRect()
      const x = rect.left + rect.width / 2
      const y = rect.top + rect.height / 2
      return (
        x > canvas.left + 160 &&
        x < canvas.right - 160 &&
        y > top + 200 &&
        y < bottom - 40 &&
        pin.contains(document.elementFromPoint(x, y))
      )
    })
  }, selector)
  expect(index, `a ${selector} marker must be reachable on the map`).toBeGreaterThanOrEqual(0)
  return page.locator(selector).nth(index)
}

/**
 * For each named selector, the place in the paint order at `point` of its
 * topmost element (0 is drawn on top; -1 is absent). Elements matching
 * `reveal` ignore the pointer, so they are hit-tested only for this call.
 */
export async function paintOrderAt<Layer extends string>(
  page: Page,
  point: { x: number; y: number },
  layers: Record<Layer, string>,
  reveal?: string
): Promise<Record<Layer, number>> {
  const probe: { point: { x: number; y: number }; layers: Record<string, string>; reveal: string } =
    { point, layers, reveal: reveal ?? "" }
  const order = await page.evaluate(({ point, layers, reveal }) => {
    const revealed = reveal ? [...document.querySelectorAll<HTMLElement>(reveal)] : []
    for (const element of revealed) element.style.pointerEvents = "auto"
    const stack = document.elementsFromPoint(point.x, point.y)
    for (const element of revealed) element.style.pointerEvents = ""
    return Object.fromEntries(
      Object.entries(layers).map(([name, selector]) => [
        name,
        stack.findIndex((element) => element.closest(selector) !== null),
      ])
    )
  }, probe)
  return order as Record<Layer, number>
}

export async function readMarkerLayout(page: Page): Promise<MarkerLayoutEntry[]> {
  return page.evaluate(() => (window as unknown as ProbeWindow).__markerProbe.layout())
}

/** Sample every frame from just before `gesture` until the camera has settled. */
export async function sampleGesture(
  page: Page,
  gesture: () => Promise<void>
): Promise<GestureSummary> {
  await page.evaluate(
    (frames) => (window as unknown as ProbeWindow).__markerProbe.start(frames),
    SETTLE_FRAMES
  )
  await gesture()
  return page.evaluate(() => (window as unknown as ProbeWindow).__markerProbe.finish())
}

export async function runCameraAnimation(
  page: Page,
  method: "easeTo" | "flyTo",
  options: Record<string, unknown>
): Promise<void> {
  await page.evaluate(
    ({ method, options }) => (window as unknown as ProbeWindow).__markerProbe.map[method](options),
    { method, options }
  )
}

/** A point on the bare canvas at least `clearance` pixels from every marker. */
export async function emptyCanvasPoint(
  page: Page,
  clearance: number
): Promise<{ x: number; y: number }> {
  const point = await page.evaluate((margin) => {
    const canvas = document.querySelector(".maplibregl-canvas")!.getBoundingClientRect()
    const pins = [...document.querySelectorAll(".maplibregl-marker > *")].map((pin) =>
      pin.getBoundingClientRect()
    )
    const top = Math.max(canvas.top, 0)
    const bottom = Math.min(canvas.bottom, window.innerHeight)
    const width = Math.max(1, canvas.width - 2 * margin)
    const height = Math.max(1, bottom - top - 2 * margin)
    for (let step = 0; step < 400; step += 1) {
      const x = canvas.left + margin + ((step * 37) % width)
      const y = top + margin + ((step * 53) % height)
      const clear = pins.every(
        (pin) =>
          x < pin.left - margin ||
          x > pin.right + margin ||
          y < pin.top - margin ||
          y > pin.bottom + margin
      )
      if (clear && document.elementFromPoint(x, y)?.classList.contains("maplibregl-canvas")) {
        return { x, y }
      }
    }
    return null
  }, clearance)
  expect(point, "the map must show bare canvas to start a gesture on").not.toBeNull()
  return point!
}

/**
 * Unit steps from `from` toward the centre of the visible canvas, so that a
 * drag or swipe along them ends on the map and its pointer release reaches it.
 */
export async function towardCanvasCentre(
  page: Page,
  from: { x: number; y: number }
): Promise<{ x: 1 | -1; y: 1 | -1 }> {
  const centre = await page.evaluate(() => {
    const canvas = document.querySelector(".maplibregl-canvas")!.getBoundingClientRect()
    const left = Math.max(canvas.left, 0)
    const right = Math.min(canvas.right, window.innerWidth)
    const top = Math.max(canvas.top, 0)
    const bottom = Math.min(canvas.bottom, window.innerHeight)
    return { x: (left + right) / 2, y: (top + bottom) / 2 }
  })
  return { x: from.x <= centre.x ? 1 : -1, y: from.y <= centre.y ? 1 : -1 }
}

/**
 * A two-finger touch pinch about `centre`: the fingers move from `fromHalfSpan`
 * to `toHalfSpan` pixels either side of it, one step per frame.
 */
export async function touchPinch(
  page: Page,
  touch: CDPSession,
  centre: { x: number; y: number },
  fromHalfSpan: number,
  toHalfSpan: number
): Promise<void> {
  const fingers = (halfSpan: number) => [
    { id: 0, x: centre.x - halfSpan, y: centre.y, force: 1 },
    { id: 1, x: centre.x + halfSpan, y: centre.y, force: 1 },
  ]
  await touch.send("Input.dispatchTouchEvent", {
    type: "touchStart",
    touchPoints: fingers(fromHalfSpan),
  })
  for (let step = 1; step <= PINCH_STEPS; step += 1) {
    await nextFrame(page)
    await touch.send("Input.dispatchTouchEvent", {
      type: "touchMove",
      touchPoints: fingers(fromHalfSpan + ((toHalfSpan - fromHalfSpan) * step) / PINCH_STEPS),
    })
  }
  await nextFrame(page)
  await touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] })
}

export function expectMarkersGlued(summary: GestureSummary, gesture: string): void {
  expect(summary.markers, `${gesture}: markers measured near the view`).toBeGreaterThanOrEqual(3)
  expect(summary.movingFrames, `${gesture}: frames sampled while the camera moved`).toBeGreaterThan(
    2
  )
  expect(
    summary.maxCanvasMisalignment,
    `${gesture}: the canvas covers the marker layer`
  ).toBeLessThanOrEqual(MAX_MARKER_DRIFT_PX)
  expect(summary.maxDrift, `${gesture}: worst drift, ${summary.worst}`).toBeLessThanOrEqual(
    MAX_MARKER_DRIFT_PX
  )
}

/**
 * A marker alone on its coordinate sits exactly on it; markers that share a
 * coordinate keep one on it and place the others at distinct fixed offsets.
 */
export function expectCoordinateLayout(layout: readonly MarkerLayoutEntry[]): void {
  const groups = new Map<string, [number, number][]>()
  for (const { key, offset } of layout) groups.set(key, [...(groups.get(key) ?? []), offset])
  // The two buildings with events and the two shops in one mall.
  expect([...groups.values()].filter((offsets) => offsets.length > 1)).toHaveLength(3)
  for (const offsets of groups.values()) {
    const onCoordinate = offsets.filter(([x, y]) => x === 0 && y === 0)
    expect(onCoordinate, `markers on one coordinate: ${JSON.stringify(offsets)}`).toHaveLength(1)
    expect(new Set(offsets.map((offset) => offset.join(","))).size).toBe(offsets.length)
  }
}
