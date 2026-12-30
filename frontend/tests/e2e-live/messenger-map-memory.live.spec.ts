import { expect, loginAs, test } from "./fixtures"
import type { CDPSession, Page } from "@playwright/test"
import {
  HEAP_PLATEAU_TOLERANCE_BYTES,
  MEASURED_CYCLES,
  RETAINED_HEAP_SNAPSHOT_CYCLES,
  WARM_UP_CYCLES,
  counterGrowthWindows,
  retainedHeapPlateau,
  settleHeapSummary,
  settleViewerCleanup,
  trackInFlightApiRequests,
  type HeapSnapshotSummary,
  type MemorySnapshot,
} from "./heap-plateau"
import {
  MAP_LIVE_URL,
  routeDeterministicMapResources,
  trackMapResourceRequests,
  waitForLiveMap,
  waitForMapResources,
} from "./map-live-resources"

// («протестирован на утечки памяти при анимациях», outside Stories): open and close
// the messenger and the map 20 times at 390 and 1440, RU, light, with the cycle counts, the
// 512 KiB tolerance and the plateau rule of story-viewer-memory.live.spec.ts, and check that
// listeners and documents do not grow. The plateau compares retained heap without V8
// compiled code, which keeps growing while repeated navigation tiers the app's code up.
// One warm-up plus 20 measured SPA cycles with forced-GC snapshots needs this override.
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
    const measured = await measureOpenCloseCycles(page, cdp, async () => {
      await trigger.click()
      await expect.poll(() => new URL(page.url()).pathname).toBe("/messenger")
      await expect(newChat).toBeVisible()
      await page.goBack()
      await expect.poll(() => new URL(page.url()).pathname).toBe("/dashboard")
      await expect(newChat).toHaveCount(0)
      await expect(trigger).toBeVisible()
    })
    expectMemoryPlateau(measured, "messenger")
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
  const firstMapResources = waitForMapResources(page)
  await page.goto(MAP_LIVE_URL)
  await expectRussianLightDocument(page, "/map")

  // The first visit loads the lazy MapLibre chunk with the page; the logo then opens the
  // dashboard through the router, so every later cycle stays in this document's heap.
  const canvas = page.locator(".maplibregl-canvas")
  await waitForLiveMap(page, pendingMapRequests, firstMapResources)
  await page.locator("#navbar-logo-link").click()
  await expect.poll(() => new URL(page.url()).pathname).toBe("/dashboard")
  await expect(canvas).toHaveCount(0)

  const cdp = await page.context().newCDPSession(page)
  try {
    const measured = await measureOpenCloseCycles(page, cdp, async () => {
      const mapResources = waitForMapResources(page)
      await page.goBack()
      await expect.poll(() => new URL(page.url()).pathname).toBe("/map")
      await waitForLiveMap(page, pendingMapRequests, mapResources)
      await page.goForward()
      await expect.poll(() => new URL(page.url()).pathname).toBe("/dashboard")
      await expect(canvas).toHaveCount(0)
      await expect(page.getByTestId("map-loading-placeholder")).toHaveCount(0)
    })
    expectMemoryPlateau(measured, "map")

    await test.step("mobile drawer and navbar compact-on-scroll cycles reach a heap plateau", () =>
      verifyDrawerAndNavbarMemoryPlateau(page, cdp, testInfo.project.name))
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
 * Re-read settled DOM counters until two consecutive readings agree.
 * Client-side waits (a query retry backoff, a 429 Retry-After wait, a socket
 * reconnect) can hold listeners on non-DOM targets for a moment with nothing
 * on the wire; a single reading would count them as retained state.
 */
async function settleStableCounters(page: Page, cdp: CDPSession): Promise<MemorySnapshot> {
  let previous = await settleViewerCleanup(page, cdp)
  let stable: MemorySnapshot | undefined
  await expect
    .poll(async () => {
      const next = await settleViewerCleanup(page, cdp)
      const agreed =
        next.domCounters.documents === previous.domCounters.documents &&
        next.domCounters.nodes === previous.domCounters.nodes &&
        next.domCounters.jsEventListeners === previous.domCounters.jsEventListeners
      previous = next
      if (agreed) stable = next
      return agreed
    })
    .toBe(true)
  if (stable === undefined) throw new Error("No stable memory counters")
  return stable
}

/**
 * Run the warm-up cycle, wait until the deferred global overlays have mounted (the
 * warm-up click promotes them) and consecutive settled readings agree, then wait until
 * consecutive settled readings agree after every measured cycle and take a retained-heap
 * snapshot after the last cycle of the first and the last window.
 */
async function measureOpenCloseCycles(
  page: Page,
  cdp: CDPSession,
  openAndClose: () => Promise<void>
): Promise<MeasuredCycles> {
  for (let cycle = 0; cycle < WARM_UP_CYCLES; cycle += 1) {
    await openAndClose()
  }
  await page.waitForFunction(
    () => (window as DeferredOverlaysProbeWindow).__ueDeferredGlobalOverlaysReady === true
  )
  await settleStableCounters(page, cdp)

  const snapshots: MemorySnapshot[] = []
  const retainedHeap: HeapSnapshotSummary[] = []
  for (let cycle = 0; cycle < MEASURED_CYCLES; cycle += 1) {
    await openAndClose()
    snapshots.push(await settleStableCounters(page, cdp))
    if (RETAINED_HEAP_SNAPSHOT_CYCLES.includes(cycle)) {
      retainedHeap.push(await settleHeapSummary(page, cdp))
    }
  }
  return { snapshots, retainedHeap }
}

type MeasuredCycles = {
  snapshots: MemorySnapshot[]
  retainedHeap: HeapSnapshotSummary[]
}

function expectMemoryPlateau({ snapshots, retainedHeap }: MeasuredCycles, surface: string): void {
  expect(snapshots, surface + " measured cycles").toHaveLength(MEASURED_CYCLES)
  const { earlyRetainedBytes, lateRetainedBytes } = retainedHeapPlateau(retainedHeap)
  expect(lateRetainedBytes, surface + " retained heap plateau").toBeLessThanOrEqual(
    earlyRetainedBytes + HEAP_PLATEAU_TOLERANCE_BYTES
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

async function verifyDrawerAndNavbarMemoryPlateau(
  page: Page,
  cdp: CDPSession,
  project: string
): Promise<void> {
  if (project === "mobile") {
    const trigger = page.locator('button[aria-controls="mobile-drawer"]')
    const drawer = page.locator('#mobile-drawer[role="dialog"]')
    await expect(trigger).toBeVisible()
    const drawerMeasured = await measureOpenCloseCycles(page, cdp, async () => {
      await trigger.click()
      await expect(drawer).toBeVisible()
      await page.keyboard.press("Escape")
      await expect(drawer).toBeHidden()
    })
    expectMemoryPlateau(drawerMeasured, "mobile-drawer")
  }

  await page.goto("/news")
  await expectRussianLightDocument(page, "/news")
  const scrollRange = await page.evaluate(
    () => document.documentElement.scrollHeight - window.innerHeight
  )
  expect(scrollRange, "seeded News scrolls past the navbar compact threshold").toBeGreaterThan(180)
  const targetScrollY = Math.min(scrollRange, 360)

  const navbarMeasured = await measureOpenCloseCycles(page, cdp, async () => {
    await page.evaluate((y) => window.scrollTo(0, y), targetScrollY)
    await page.waitForFunction(() => window.scrollY >= 72)
    await page.evaluate(() => window.scrollTo(0, 0))
    await page.waitForFunction(() => window.scrollY === 0)
  })
  expectMemoryPlateau(navbarMeasured, "navbar-compact-scroll")
}
