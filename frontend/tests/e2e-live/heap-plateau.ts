import { expect, type CDPSession, type Page, type Request } from "@playwright/test"

// Shared by the messenger and map open-close memory acceptance. The cycle counts, the
// tolerance, the snapshot helper and the plateau rule are those of
// story-viewer-memory.live.spec.ts; messenger-map-memory.contract.test.mjs fails on drift.
export const WARM_UP_CYCLES = 1
export const MEASURED_CYCLES = 20
export const HEAP_PLATEAU_TOLERANCE_BYTES = 512 * 1024
// The plateau compares the mean of the first and the last five measured samples.
export const HEAP_PLATEAU_WINDOW = 5

export type DOMCounters = {
  documents: number
  nodes: number
  jsEventListeners: number
}

export type MemorySnapshot = {
  domCounters: DOMCounters
  jsHeapUsedBytes: number
}

// API requests can temporarily hold AbortSignal listeners. A snapshot is valid only if
// no request is in flight or starts while the frames and CDP measurements are collected.
const inFlightApiRequests = new WeakMap<Page, { pending: Set<Request>; generation: number }>()

export function trackInFlightApiRequests(page: Page): void {
  const inFlight = { pending: new Set<Request>(), generation: 0 }
  inFlightApiRequests.set(page, inFlight)
  const settle = (request: Request) => {
    inFlight.pending.delete(request)
  }
  page.on("request", (request) => {
    if (new URL(request.url()).pathname.startsWith("/api/")) {
      inFlight.pending.add(request)
      inFlight.generation += 1
    }
  })
  page.on("requestfinished", settle)
  page.on("requestfailed", settle)
}

export async function settleViewerCleanup(page: Page, cdp: CDPSession): Promise<MemorySnapshot> {
  const inFlight = inFlightApiRequests.get(page)
  if (inFlight === undefined) throw new Error("API request tracking must start before snapshots")
  let snapshot: MemorySnapshot | undefined
  await expect
    .poll(async () => {
      if (inFlight.pending.size !== 0) return false
      const generation = inFlight.generation
      await page.evaluate(
        () =>
          new Promise<void>((resolve) => {
            window.requestAnimationFrame(() => window.requestAnimationFrame(() => resolve()))
          })
      )
      await cdp.send("HeapProfiler.collectGarbage")
      const [domCounters, heapUsage] = await Promise.all([
        cdp.send("Memory.getDOMCounters") as Promise<DOMCounters>,
        cdp.send("Runtime.getHeapUsage") as Promise<{ usedSize: number }>,
      ])
      if (inFlight.pending.size !== 0 || inFlight.generation !== generation) return false
      snapshot = { domCounters, jsHeapUsedBytes: heapUsage.usedSize }
      return true
    })
    .toBe(true)
  if (snapshot === undefined) throw new Error("No settled story memory snapshot")
  return snapshot
}

function requireMeasuredWindow(samples: readonly number[]): void {
  if (samples.length < 2 * HEAP_PLATEAU_WINDOW || !samples.every(Number.isFinite)) {
    throw new Error("a plateau needs two disjoint windows of finite measured samples")
  }
}

/** The story-viewer plateau rule: early and late means of the measured heap samples. */
export function heapPlateauMeans(samples: readonly number[]): {
  earlyHeapMean: number
  lateHeapMean: number
} {
  requireMeasuredWindow(samples)
  const earlyHeapMean =
    samples.slice(0, HEAP_PLATEAU_WINDOW).reduce((total, bytes) => total + bytes, 0) /
    HEAP_PLATEAU_WINDOW
  const lateHeapMean =
    samples.slice(-HEAP_PLATEAU_WINDOW).reduce((total, bytes) => total + bytes, 0) /
    HEAP_PLATEAU_WINDOW
  return { earlyHeapMean, lateHeapMean }
}

/**
 * Leak growth of a settled DOM counter. A per-cycle leak raises every late sample above
 * every early one, so the smallest late count exceeds the largest early count; transient
 * noise that also appears early does not.
 */
export function counterGrowthWindows(samples: readonly number[]): {
  earlyMax: number
  lateMin: number
} {
  requireMeasuredWindow(samples)
  return {
    earlyMax: Math.max(...samples.slice(0, HEAP_PLATEAU_WINDOW)),
    lateMin: Math.min(...samples.slice(-HEAP_PLATEAU_WINDOW)),
  }
}
