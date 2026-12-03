import { expect, loginAs, test } from "./fixtures"
import type { CDPSession, Page } from "@playwright/test"
import {
  HEAP_PLATEAU_TOLERANCE_BYTES,
  MEASURED_CYCLES,
  WARM_UP_CYCLES,
  counterGrowthWindows,
  heapPlateauMeans,
  settleViewerCleanup,
  trackInFlightApiRequests,
  type MemorySnapshot,
} from "./heap-plateau"
import {
  MAP_LIVE_URL,
  activateLiveMap,
  routeDeterministicMapResources,
  trackMapResourceRequests,
} from "./map-live-resources"

// R86 (§13 «протестирован на утечки памяти при анимациях», outside Stories). The
// traceability gap asks to "open and close the messenger and the map 20 times, then assert
// the heap plateau with the same helper as story-viewer-memory.live.spec.ts" at 390 and
// 1440, RU, light; the row also records that no listener-leak check exists. The cycle
// counts, the 512 KiB tolerance and the plateau rule therefore come from that helper.
//
// One warm-up plus 20 measured cycles of SPA navigation, each followed by a forced-GC
// snapshot, does not fit the 60 s default; the same per-test override is used by the
// other multi-cycle live specs.
const MEMORY_CYCLE_TEST_TIMEOUT_MS = 180_000
const DEFERRED_OVERLAYS_READY_EVENT = "ue:deferred-global-overlays-ready"

type DeferredOverlaysProbeWindow = Window & { __ueDeferredGlobalOverlaysReady?: boolean }

test.use({ trace: "off", screenshot: "off", video: "off" })

test("messenger open-close cycles reach a heap plateau without listener growth", async ({
  page,
}, testInfo) => {
  test.setTimeout(MEMORY_CYCLE_TEST_TIMEOUT_MS)
  await prepareMemoryPage(page, testInfo.project.name)
  await page.goto("/dashboard")
  await expectRussianLightDocument(page, "/dashboard")

  const trigger = page.locator("#global-messenger-btn")
  const newChat = page.getByRole("button", { name: "Новый чат", exact: true })
  await expect(trigger).toBeVisible()
  const cdp = await page.context().newCDPSession(page)
  try {
    const snapshots = await measureOpenCloseCycles(page, cdp, async () => {
      await trigger.click()
      await expect.poll(() => new URL(page.url()).pathname).toBe("/messenger")
      await expect(newChat).toBeVisible()
      await page.goBack()
      await expect.poll(() => new URL(page.url()).pathname).toBe("/dashboard")
      await expect(newChat).toHaveCount(0)
      await expect(trigger).toBeVisible()
    })
    expectMemoryPlateau(snapshots, "messenger")
  } finally {
    await cdp.detach()
  }
})

test("map open-close cycles reach a heap plateau without listener growth", async ({
  page,
}, testInfo) => {
  test.setTimeout(MEMORY_CYCLE_TEST_TIMEOUT_MS)
  const pendingMapRequests = trackMapResourceRequests(page)
  await routeDeterministicMapResources(page)
  await prepareMemoryPage(page, testInfo.project.name)
  await page.goto(MAP_LIVE_URL)
  await expectRussianLightDocument(page, "/map")

  // The first activation loads the lazy MapLibre chunk; the logo then opens the dashboard
  // through the router, so every later cycle stays in this document's heap.
  const canvas = page.locator(".maplibregl-canvas")
  await activateLiveMap(page, pendingMapRequests)
  await page.locator("#navbar-logo-link").click()
  await expect.poll(() => new URL(page.url()).pathname).toBe("/dashboard")
  await expect(canvas).toHaveCount(0)

  const cdp = await page.context().newCDPSession(page)
  try {
    const snapshots = await measureOpenCloseCycles(page, cdp, async () => {
      await page.goBack()
      await expect.poll(() => new URL(page.url()).pathname).toBe("/map")
      await activateLiveMap(page, pendingMapRequests)
      await page.goForward()
      await expect.poll(() => new URL(page.url()).pathname).toBe("/dashboard")
      await expect(canvas).toHaveCount(0)
      await expect(page.getByTestId("map-activation-placeholder")).toHaveCount(0)
    })
    expectMemoryPlateau(snapshots, "map")
  } finally {
    await cdp.detach()
  }
})

// Keep helpers below the live declarations: their line numbers identify diagnostic evidence.
async function prepareMemoryPage(page: Page, project: string): Promise<void> {
  await page.setViewportSize(
    project === "mobile" ? { width: 390, height: 844 } : { width: 1440, height: 900 }
  )
  trackInFlightApiRequests(page)
  await page.addInitScript((eventName: string) => {
    const probe = window as DeferredOverlaysProbeWindow
    probe.__ueDeferredGlobalOverlaysReady = false
    window.addEventListener(
      eventName,
      () => {
        probe.__ueDeferredGlobalOverlaysReady = true
      },
      { once: true }
    )
  }, DEFERRED_OVERLAYS_READY_EVENT)
  await page.emulateMedia({ colorScheme: "light" })
  await loginAs(page, "student")
}

async function expectRussianLightDocument(page: Page, pathname: string): Promise<void> {
  await expect.poll(() => new URL(page.url()).pathname).toBe(pathname)
  await page.waitForFunction(() => window.__APP_HYDRATED === true)
  await expect(page.locator("html")).toHaveAttribute("lang", "ru")
  await expect(page.locator("html")).toHaveAttribute("data-color-scheme", "light")
  await expect(page.getByRole("main")).toBeVisible()
}

/**
 * Run the warm-up cycle, wait until the deferred global overlays have mounted (the
 * warm-up click promotes them), then take one settled snapshot after every measured cycle.
 */
async function measureOpenCloseCycles(
  page: Page,
  cdp: CDPSession,
  openAndClose: () => Promise<void>
): Promise<MemorySnapshot[]> {
  for (let cycle = 0; cycle < WARM_UP_CYCLES; cycle += 1) {
    await openAndClose()
  }
  await page.waitForFunction(
    () => (window as DeferredOverlaysProbeWindow).__ueDeferredGlobalOverlaysReady === true
  )
  await settleViewerCleanup(page, cdp)

  const snapshots: MemorySnapshot[] = []
  for (let cycle = 0; cycle < MEASURED_CYCLES; cycle += 1) {
    await openAndClose()
    snapshots.push(await settleViewerCleanup(page, cdp))
  }
  return snapshots
}

function expectMemoryPlateau(snapshots: readonly MemorySnapshot[], surface: string): void {
  expect(snapshots, surface + " measured cycles").toHaveLength(MEASURED_CYCLES)
  const { earlyHeapMean, lateHeapMean } = heapPlateauMeans(
    snapshots.map((snapshot) => snapshot.jsHeapUsedBytes)
  )
  expect(lateHeapMean, surface + " heap plateau").toBeLessThanOrEqual(
    earlyHeapMean + HEAP_PLATEAU_TOLERANCE_BYTES
  )
  for (const counter of ["jsEventListeners", "documents"] as const) {
    const { earlyMax, lateMin } = counterGrowthWindows(
      snapshots.map((snapshot) => snapshot.domCounters[counter])
    )
    expect(lateMin, surface + " " + counter + " do not grow per cycle").toBeLessThanOrEqual(
      earlyMax
    )
  }
}
