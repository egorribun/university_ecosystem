import { expect, type Page, type Request } from "@playwright/test"

export const MAP_LIVE_URL = "/map?z=17&lat=55.7144&lng=37.81478&p=0&b=0"
export const MAP_LIVE_RESOURCE_HOST = "tiles.openfreemap.org"

// The same fixture as map-zoom-longtask.live.spec.ts (messenger-map-memory.contract.test.mjs
// compares them). The public tile host is outside the stand's control, so its style and
// vector tiles are pinned; MapLibre still parses the style, requests the tiles through
// the same URL template and renders the canvas for real.
export const MAP_LIVE_DETERMINISTIC_STYLE = {
  version: 8,
  sources: {
    openmaptiles: {
      type: "vector",
      tiles: [`https://${MAP_LIVE_RESOURCE_HOST}/data/v3/{z}/{x}/{y}.pbf`],
      minzoom: 0,
      maxzoom: 14,
    },
  },
  layers: [{ id: "background", type: "background", paint: { "background-color": "#f4f6f8" } }],
}

export async function routeDeterministicMapResources(page: Page): Promise<void> {
  await page.route(`https://${MAP_LIVE_RESOURCE_HOST}/styles/**`, (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(MAP_LIVE_DETERMINISTIC_STYLE),
    })
  )
  await page.route(`https://${MAP_LIVE_RESOURCE_HOST}/data/v3/**`, (route) =>
    route.fulfill({ status: 200, contentType: "application/x-protobuf", body: Buffer.alloc(0) })
  )
}

/** Track the pinned map requests that are still in flight. */
export function trackMapResourceRequests(page: Page): Set<Request> {
  const pending = new Set<Request>()
  page.on("request", (request) => {
    if (new URL(request.url()).hostname === MAP_LIVE_RESOURCE_HOST) pending.add(request)
  })
  page.on("requestfinished", (request) => pending.delete(request))
  page.on("requestfailed", (request) => pending.delete(request))
  return pending
}

/**
 * Start waiting for the pinned style and a vector tile. The map loads with the /map page,
 * so call this before the navigation that opens it and pass the result to waitForLiveMap.
 */
export function waitForMapResources(page: Page): Promise<unknown> {
  const mapResponse = (prefix: string) =>
    page.waitForResponse((response) => {
      const url = new URL(response.url())
      return (
        url.hostname === MAP_LIVE_RESOURCE_HOST && url.pathname.startsWith(prefix) && response.ok()
      )
    })
  return Promise.all([mapResponse("/styles/"), mapResponse("/data/v3/")])
}

/**
 * Wait until the map of the current /map document has fetched the pinned style and a vector
 * tile, replaced its loading placeholder, sized its canvas and has no map request in flight.
 */
export async function waitForLiveMap(
  page: Page,
  pendingMapRequests: Set<Request>,
  mapResources: Promise<unknown>
) {
  await mapResources

  const canvas = page.locator(".maplibregl-canvas")
  await expect(canvas).toBeVisible()
  await expect(page.getByTestId("map-loading-placeholder")).toHaveCount(0)
  await expect
    .poll(() =>
      canvas.evaluate((element) => {
        const canvasElement = element as HTMLCanvasElement
        return canvasElement.width > 0 && canvasElement.height > 0
      })
    )
    .toBe(true)
  await expect.poll(() => pendingMapRequests.size).toBe(0)
}
