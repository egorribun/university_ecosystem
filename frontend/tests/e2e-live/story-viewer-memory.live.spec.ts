import {
  SERVICE_WORKER_BOOTSTRAP_EVENT,
  type ServiceWorkerBootstrapEventDetail,
} from "../../src/app/pwaEvents"
import { expect, loginAs, ownedSessionOrigin } from "./fixtures"
import type { CDPSession, Page, Request } from "@playwright/test"
import {
  markStorySetupStage,
  openStoryBackgroundTab,
  recordStorySetupCleanupFailure,
  recordStorySetupFailure,
  storyVisibilityTest,
} from "./story-visibility-fixtures"
import {
  RETAINED_HEAP_SNAPSHOT_CYCLES,
  retainedHeapPlateau,
  takeHeapSnapshotSummary,
  type HeapSnapshotSummary,
} from "./heap-plateau"

const SEEDED_STORY_TITLE = /(?:Сессия: советы по подготовке|Exam season: preparation tips)/u
const WARM_UP_CYCLES = 1
const MEASURED_CYCLES = 20
const HEAP_PLATEAU_TOLERANCE_BYTES = 512 * 1024

type DOMCounters = {
  documents: number
  nodes: number
  jsEventListeners: number
}

type MemorySnapshot = {
  domCounters: DOMCounters
}

type StoryBootstrapStatus = ServiceWorkerBootstrapEventDetail["status"] | null
type StoryBootstrapProbeWindow = Window & {
  __ueServiceWorkerBootstrapStatus?: StoryBootstrapStatus
}
type StoryDeferredOverlaysProbeWindow = Window & {
  __ueDeferredGlobalOverlaysReady?: boolean
}

const STORY_MEMORY_DIAGNOSTIC_SCHEMA = 2
const STORY_DEFERRED_OVERLAYS_READY_EVENT = "ue:deferred-global-overlays-ready"
const STORY_MEMORY_DIAGNOSTIC_PREFIX = "STORY_MEMORY_DIAG "
const STORY_MEMORY_CYCLE_TRACE_PREFIX = "STORY_MEMORY_CYCLE_TRACE_DIAG "
const STORY_MEMORY_LISTENER_EVENTS = [
  "appinstalled",
  "beforeinstallprompt",
  "visibilitychange",
  "focus",
  "blur",
  "focusin",
  "focusout",
  "keydown",
  "keyup",
  "click",
  "ecosystem:push-education-requested",
  "mousedown",
  "mouseup",
  "pointerdown",
  "pointerup",
  "touchstart",
  "touchend",
  "online",
  "offline",
  "pwa:need-refresh",
  "resize",
  "scroll",
] as const

type StoryMemoryDiagnosticProject = "desktop" | "mobile"
type StoryMemoryListenerEvent = (typeof STORY_MEMORY_LISTENER_EVENTS)[number]
type StoryMemoryListenerBucket = "other" | StoryMemoryListenerEvent
type StoryMemoryListenerMetric = "total" | StoryMemoryListenerBucket
type StoryMemoryListenerCounts = Record<StoryMemoryListenerMetric, number>
type StoryMemoryDiagnosticListenerCounts = Record<StoryMemoryListenerMetric, number | null>
type StoryMemoryListenerBuckets = {
  window: StoryMemoryListenerCounts
  document: StoryMemoryListenerCounts
  documentTree: StoryMemoryListenerCounts
}
type StoryMemoryDiagnosticListeners = {
  window: StoryMemoryDiagnosticListenerCounts
  document: StoryMemoryDiagnosticListenerCounts
  documentTree: StoryMemoryDiagnosticListenerCounts
}
type StoryMemoryDiagnosticDOM = {
  documents: number | null
  nodes: number | null
  jsEventListeners: number | null
}
type StoryMemoryDiagnosticRecord = {
  schema: 2
  project: StoryMemoryDiagnosticProject
  phase: "cycle0-after-settle-before-assertion"
  diagnosticStatus: "available" | "unavailable"
  warmDOM: StoryMemoryDiagnosticDOM
  cycle0DOM: StoryMemoryDiagnosticDOM
  warmListeners: StoryMemoryDiagnosticListeners
  cycle0Listeners: StoryMemoryDiagnosticListeners
}
type StoryMemoryCycle0Trace = {
  baseline: DOMCounters
  dialogOpen: DOMCounters | null
  hiddenResumed: DOMCounters | null
  afterCloseSettled: DOMCounters | null
  mismatch?: StoryMemoryMismatch
}
type StoryMemoryRemoteObject = { objectId?: string }
type StoryMemoryEventListener = {
  type: string
  handler?: StoryMemoryRemoteObject
  originalHandler?: StoryMemoryRemoteObject
}

function newStoryMemoryListenerCounts<Value extends number | null>(
  value: Value
): Record<StoryMemoryListenerMetric, Value> {
  return {
    total: value,
    other: value,
    appinstalled: value,
    beforeinstallprompt: value,
    visibilitychange: value,
    focus: value,
    blur: value,
    focusin: value,
    focusout: value,
    keydown: value,
    keyup: value,
    click: value,
    "ecosystem:push-education-requested": value,
    mousedown: value,
    mouseup: value,
    pointerdown: value,
    pointerup: value,
    touchstart: value,
    touchend: value,
    online: value,
    offline: value,
    "pwa:need-refresh": value,
    resize: value,
    scroll: value,
  }
}

async function readStoryMemoryListenerCounts(
  cdp: CDPSession,
  targetName: "window" | "document" | "documentTree",
  expression: "window" | "document" | "document.documentElement",
  depth: 0 | -1
): Promise<StoryMemoryListenerCounts> {
  const objectGroup = "story-memory-" + targetName
  const remoteObjectIds = new Set<string>()
  let counts: StoryMemoryListenerCounts | null = null
  let readFailed = false
  let releaseFailed = false
  try {
    const evaluation = (await cdp.send("Runtime.evaluate", {
      expression,
      objectGroup,
      returnByValue: false,
      generatePreview: false,
    })) as { result?: StoryMemoryRemoteObject }
    const objectId = evaluation.result?.objectId
    if (typeof objectId !== "string") {
      throw new Error("Story listener target unavailable")
    }
    remoteObjectIds.add(objectId)

    const response = (await cdp.send("DOMDebugger.getEventListeners", {
      objectId,
      depth,
      pierce: false,
    })) as { listeners?: StoryMemoryEventListener[] }
    if (!Array.isArray(response.listeners)) {
      throw new Error("Story listener list unavailable")
    }
    for (const listener of response.listeners) {
      for (const remote of [listener.handler, listener.originalHandler]) {
        if (typeof remote?.objectId === "string") {
          remoteObjectIds.add(remote.objectId)
        }
      }
    }

    const listenerCounts: StoryMemoryListenerCounts = newStoryMemoryListenerCounts<number>(0)
    const knownEvents = new Set<string>(STORY_MEMORY_LISTENER_EVENTS)
    for (const listener of response.listeners) {
      const metric: StoryMemoryListenerBucket = knownEvents.has(listener.type)
        ? (listener.type as StoryMemoryListenerEvent)
        : "other"
      listenerCounts.total += 1
      listenerCounts[metric] += 1
    }
    counts = listenerCounts
  } catch {
    readFailed = true
  } finally {
    for (const objectId of remoteObjectIds) {
      try {
        await cdp.send("Runtime.releaseObject", { objectId })
      } catch {
        releaseFailed = true
      }
    }
    try {
      await cdp.send("Runtime.releaseObjectGroup", { objectGroup })
    } catch {
      releaseFailed = true
    }
  }
  if (readFailed || releaseFailed || counts === null) {
    throw new Error("Story listener diagnostic unavailable")
  }
  return counts
}

async function captureStoryMemoryListeners(
  cdp: CDPSession
): Promise<StoryMemoryListenerBuckets | null> {
  try {
    const window = await readStoryMemoryListenerCounts(cdp, "window", "window", 0)
    const document = await readStoryMemoryListenerCounts(cdp, "document", "document", 0)
    const documentTree = await readStoryMemoryListenerCounts(
      cdp,
      "documentTree",
      "document.documentElement",
      -1
    )
    return { window, document, documentTree }
  } catch {
    return null
  }
}

function safeStoryMemoryDOM(counters: DOMCounters): StoryMemoryDiagnosticDOM | null {
  const values = [counters.documents, counters.nodes, counters.jsEventListeners]
  if (!values.every((value) => Number.isSafeInteger(value) && value >= 0)) {
    return null
  }
  return {
    documents: counters.documents,
    nodes: counters.nodes,
    jsEventListeners: counters.jsEventListeners,
  }
}

async function readStoryDOMCounters(cdp: CDPSession): Promise<DOMCounters | null> {
  try {
    const counters = (await cdp.send("Memory.getDOMCounters")) as DOMCounters
    const values = [counters.documents, counters.nodes, counters.jsEventListeners]
    if (!values.every((value) => Number.isSafeInteger(value) && value >= 0)) return null
    return {
      documents: counters.documents,
      nodes: counters.nodes,
      jsEventListeners: counters.jsEventListeners,
    }
  } catch {
    return null
  }
}
function emitStoryMemoryCycleTraceDiagnostic(
  projectName: string,
  trace: StoryMemoryCycle0Trace
): void {
  const project = projectName === "desktop" || projectName === "mobile" ? projectName : undefined
  if (!project) return
  const samples = {
    baseline: safeStoryMemoryDOM(trace.baseline),
    dialogOpen: trace.dialogOpen === null ? null : safeStoryMemoryDOM(trace.dialogOpen),
    hiddenResumed: trace.hiddenResumed === null ? null : safeStoryMemoryDOM(trace.hiddenResumed),
    afterCloseSettled:
      trace.afterCloseSettled === null ? null : safeStoryMemoryDOM(trace.afterCloseSettled),
  }
  const availableCount = Object.values(samples).filter((sample) => sample !== null).length
  const mismatch = trace.mismatch
  const regions = projectStoryMemoryRegionComparison(mismatch?.regions)
  const warmDOM =
    mismatch && typeof mismatch.warmDOM === "object" && mismatch.warmDOM !== null
      ? safeStoryMemoryDOM(mismatch.warmDOM)
      : null
  const actualDOM =
    mismatch && typeof mismatch.actualDOM === "object" && mismatch.actualDOM !== null
      ? safeStoryMemoryDOM(mismatch.actualDOM)
      : null
  const record = {
    schema: regions === null ? 1 : 2,
    project,
    diagnosticStatus:
      availableCount === 0 ? "unavailable" : availableCount === 4 ? "available" : "partial",
    samples,
    ...(mismatch &&
    Number.isInteger(mismatch.cycle) &&
    mismatch.cycle >= 0 &&
    mismatch.cycle < MEASURED_CYCLES &&
    warmDOM !== null &&
    actualDOM !== null
      ? { mismatch: projectStoryMemoryMismatch(mismatch, warmDOM, actualDOM, regions) }
      : {}),
  }
  try {
    process.stdout.write(`${STORY_MEMORY_CYCLE_TRACE_PREFIX}${JSON.stringify(record)}\n`)
  } catch {
    // Failure diagnostics must not change the original acceptance result.
  }
}

function safeStoryMemoryListeners(buckets: StoryMemoryListenerBuckets): boolean {
  return Object.values(buckets).every((counts) =>
    Object.values(counts).every((value) => Number.isSafeInteger(value) && value >= 0)
  )
}

function unavailableStoryMemoryListeners(): StoryMemoryDiagnosticListeners {
  return {
    window: newStoryMemoryListenerCounts(null),
    document: newStoryMemoryListenerCounts(null),
    documentTree: newStoryMemoryListenerCounts(null),
  }
}

function emitStoryMemoryDiagnosticRecord(
  projectName: string,
  warmSnapshot: MemorySnapshot,
  cycle0Snapshot: MemorySnapshot,
  warmListeners: StoryMemoryListenerBuckets | null,
  cycle0Listeners: StoryMemoryListenerBuckets | null
): void {
  const project = projectName === "desktop" || projectName === "mobile" ? projectName : undefined
  if (!project) return

  const warmDOM = safeStoryMemoryDOM(warmSnapshot.domCounters)
  const cycle0DOM = safeStoryMemoryDOM(cycle0Snapshot.domCounters)
  let record: StoryMemoryDiagnosticRecord
  if (
    warmDOM !== null &&
    cycle0DOM !== null &&
    warmListeners !== null &&
    cycle0Listeners !== null &&
    safeStoryMemoryListeners(warmListeners) &&
    safeStoryMemoryListeners(cycle0Listeners)
  ) {
    record = {
      schema: STORY_MEMORY_DIAGNOSTIC_SCHEMA,
      project,
      phase: "cycle0-after-settle-before-assertion",
      diagnosticStatus: "available",
      warmDOM,
      cycle0DOM,
      warmListeners,
      cycle0Listeners,
    }
  } else {
    record = {
      schema: STORY_MEMORY_DIAGNOSTIC_SCHEMA,
      project,
      phase: "cycle0-after-settle-before-assertion",
      diagnosticStatus: "unavailable",
      warmDOM: { documents: null, nodes: null, jsEventListeners: null },
      cycle0DOM: { documents: null, nodes: null, jsEventListeners: null },
      warmListeners: unavailableStoryMemoryListeners(),
      cycle0Listeners: unavailableStoryMemoryListeners(),
    }
  }
  try {
    process.stdout.write(`${STORY_MEMORY_DIAGNOSTIC_PREFIX}${JSON.stringify(record)}\n`)
  } catch {
    // Diagnostics must not change the acceptance outcome.
  }
}

// API requests can temporarily hold AbortSignal listeners. A snapshot is valid only if
// no request is in flight or starts while the frames and CDP measurements are collected.
const inFlightApiRequests = new WeakMap<Page, { pending: Set<Request>; generation: number }>()

function trackInFlightApiRequests(page: Page): void {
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

async function settleViewerCleanup(page: Page, cdp: CDPSession): Promise<MemorySnapshot> {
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
      const domCounters = (await cdp.send("Memory.getDOMCounters")) as DOMCounters
      if (inFlight.pending.size !== 0 || inFlight.generation !== generation) return false
      snapshot = { domCounters }
      return true
    })
    .toBe(true)
  if (snapshot === undefined) throw new Error("No settled story memory snapshot")
  return snapshot
}

// The warm baseline counts only once two consecutive settled readings agree. Client-side
// waits (a query retry backoff, a 429 Retry-After wait, a socket reconnect) can hold
// listeners on non-DOM targets with nothing on the wire; a single early reading captured
// them as a baseline that the measured cycles, once they were released, never returned to.
async function settleStableBaseline(
  page: Page,
  cdp: CDPSession
): Promise<{ snapshot: MemorySnapshot; readings: number }> {
  let previous = await settleViewerCleanup(page, cdp)
  let readings = 1
  let stable: MemorySnapshot | undefined
  await expect
    .poll(async () => {
      const next = await settleViewerCleanup(page, cdp)
      readings += 1
      const agreed = JSON.stringify(next.domCounters) === JSON.stringify(previous.domCounters)
      previous = next
      if (agreed) stable = next
      return agreed
    })
    .toBe(true)
  if (stable === undefined) throw new Error("No stable story memory baseline")
  return { snapshot: stable, readings }
}

// Like the counters, a retained-heap snapshot counts only if no API request was in flight
// or started while V8 wrote it.
async function settleHeapSummary(page: Page, cdp: CDPSession): Promise<HeapSnapshotSummary> {
  const inFlight = inFlightApiRequests.get(page)
  if (inFlight === undefined) throw new Error("API request tracking must start before snapshots")
  let summary: HeapSnapshotSummary | undefined
  await expect
    .poll(async () => {
      if (inFlight.pending.size !== 0) return false
      const generation = inFlight.generation
      const candidate = await takeHeapSnapshotSummary(cdp)
      if (inFlight.pending.size !== 0 || inFlight.generation !== generation) return false
      summary = candidate
      return true
    })
    .toBe(true)
  if (summary === undefined) throw new Error("No settled retained-heap snapshot")
  return summary
}

storyVisibilityTest(
  "a seeded story viewer reaches a memory plateau after 20 open-close cycles",
  async ({ page }, testInfo) => {
    try {
      trackInFlightApiRequests(page)
      markStorySetupStage(page, "bootstrap-listener")
      await page.addInitScript((eventName: string) => {
        const observedWindow = window as StoryBootstrapProbeWindow
        observedWindow.__ueServiceWorkerBootstrapStatus = null
        window.addEventListener(
          eventName,
          (event) => {
            observedWindow.__ueServiceWorkerBootstrapStatus = (
              event as CustomEvent<ServiceWorkerBootstrapEventDetail>
            ).detail.status
          },
          { once: true }
        )
      }, SERVICE_WORKER_BOOTSTRAP_EVENT)
      await page.addInitScript((eventName: string) => {
        const observedWindow = window as StoryDeferredOverlaysProbeWindow
        observedWindow.__ueDeferredGlobalOverlaysReady = false
        window.addEventListener(
          eventName,
          () => {
            observedWindow.__ueDeferredGlobalOverlaysReady = true
          },
          { once: true }
        )
      }, STORY_DEFERRED_OVERLAYS_READY_EVENT)
      markStorySetupStage(page, "login")
      await loginAs(page, "student")
      markStorySetupStage(page, "dashboard")
      await page.goto(new URL("/dashboard", ownedSessionOrigin()).toString())
      markStorySetupStage(page, "bootstrap")
      await page.waitForFunction(() => {
        const status = (window as StoryBootstrapProbeWindow).__ueServiceWorkerBootstrapStatus
        return status !== null && status !== undefined
      })
      const serviceWorkerBootstrapStatus = await page.evaluate(
        () => (window as StoryBootstrapProbeWindow).__ueServiceWorkerBootstrapStatus
      )
      expect(serviceWorkerBootstrapStatus).toBe("ready")

      markStorySetupStage(page, "story-trigger")
      const trigger = page.getByRole("button", { name: SEEDED_STORY_TITLE })
      const dialog = page.getByRole("dialog")
      await expect(trigger).toBeVisible()
      const storyWriteRequests: string[] = []
      page.on("request", (request) => {
        const requestUrl = new URL(request.url())
        if (
          requestUrl.pathname.startsWith("/api/v1/stories") &&
          !["GET", "HEAD"].includes(request.method())
        ) {
          storyWriteRequests.push(`${request.method()} ${requestUrl.pathname}`)
        }
      })
      markStorySetupStage(page, "baseline")
      const initialBodyOverflow = await page.locator("body").evaluate((body) => body.style.overflow)
      const cdp = await page.context().newCDPSession(page)

      const openAndClose = async (
        verifyHiddenPause = false,
        cycle0Trace?: StoryMemoryCycle0Trace
      ): Promise<MemorySnapshot> => {
        await trigger.click()
        await expect(dialog).toBeVisible()
        await expect(dialog).toHaveCount(1)
        await expect(dialog).toHaveAccessibleName(SEEDED_STORY_TITLE)
        if (verifyHiddenPause && cycle0Trace) {
          cycle0Trace.dialogOpen = await readStoryDOMCounters(cdp)
        }

        const activeProgress = dialog.locator('[role="progressbar"][aria-live="polite"]')
        const readProgress = async () => Number(await activeProgress.getAttribute("aria-valuenow"))
        await expect.poll(readProgress).toBeGreaterThan(0)

        if (verifyHiddenPause) {
          const backgroundPage = await openStoryBackgroundTab(page)
          try {
            await backgroundPage.goto("about:blank")
            await backgroundPage.bringToFront()
            await expect.poll(() => page.evaluate(() => document.visibilityState)).toBe("hidden")
            const hiddenProgress = await readProgress()
            await backgroundPage.waitForTimeout(1_000)
            expect(await readProgress()).toBe(hiddenProgress)

            await page.bringToFront()
            await expect.poll(() => page.evaluate(() => document.visibilityState)).toBe("visible")
            await expect.poll(readProgress).toBeGreaterThan(hiddenProgress)
            if (cycle0Trace) {
              cycle0Trace.hiddenResumed = await readStoryDOMCounters(cdp)
            }
          } finally {
            await backgroundPage.close()
            await page.bringToFront()
          }
        }

        await page.keyboard.press("Escape")
        await expect(dialog).toHaveCount(0)
        await expect(trigger).toBeFocused()
        await expect
          .poll(() => page.locator("body").evaluate((body) => body.style.overflow))
          .toBe(initialBodyOverflow)

        const snapshot = await settleViewerCleanup(page, cdp)
        if (verifyHiddenPause && cycle0Trace) {
          cycle0Trace.afterCloseSettled = snapshot.domCounters
        }
        return snapshot
      }
      let cycle0Trace: StoryMemoryCycle0Trace | undefined
      let warmRegions: StoryMemoryRegionCounts | null = null
      let bodyFailed = false
      let bodyError: unknown
      try {
        markStorySetupStage(page, "warm-up")
        for (let cycle = 0; cycle < WARM_UP_CYCLES; cycle += 1) {
          await openAndClose(true)
        }
        markStorySetupStage(page, "baseline")
        // The warm-up cycle above is the interaction that promotes the deferred global overlays
        // (SearchDialog, InstallPrompt; see DeferredGlobalOverlays.tsx). The
        // readiness event fires only after those lazy overlays have mounted, so waiting for it
        // keeps the warm snapshot after promotion. Measured cycles must then match this snapshot.
        await page.waitForFunction(
          () =>
            (window as StoryDeferredOverlaysProbeWindow).__ueDeferredGlobalOverlaysReady === true
        )
        const { snapshot: warmSnapshot, readings: baselineReadings } = await settleStableBaseline(
          page,
          cdp
        )
        // Diagnostic: more than two readings means transient listeners were still settling.
        testInfo.annotations.push({
          type: "story-memory-baseline-readings",
          description: String(baselineReadings),
        })
        warmRegions = await captureStoryMemoryRegions(page)
        const warmListenerCounts = await captureStoryMemoryListeners(cdp)
        cycle0Trace = {
          baseline: warmSnapshot.domCounters,
          dialogOpen: null,
          hiddenResumed: null,
          afterCloseSettled: null,
        }
        const retainedHeap: HeapSnapshotSummary[] = []
        for (let cycle = 0; cycle < MEASURED_CYCLES; cycle += 1) {
          markStorySetupStage(page, cycle === 0 ? "cycle0" : "measured-cycle")
          const snapshot = await openAndClose(cycle === 0, cycle === 0 ? cycle0Trace : undefined)
          if (cycle === 0) {
            const cycleListenerCounts =
              warmListenerCounts === null ? null : await captureStoryMemoryListeners(cdp)
            emitStoryMemoryDiagnosticRecord(
              testInfo.project.name,
              warmSnapshot,
              snapshot,
              warmListenerCounts,
              cycleListenerCounts
            )
          }
          markStorySetupStage(page, "acceptance")
          // A client-side wait can hold listeners for a moment here too (see
          // settleStableBaseline). They go again; what the viewer retains does not.
          let actualDOM = snapshot.domCounters
          try {
            await expect
              .poll(async () => {
                actualDOM = (await settleViewerCleanup(page, cdp)).domCounters
                return actualDOM
              })
              .toEqual(warmSnapshot.domCounters)
          } catch (error) {
            if (cycle0Trace !== undefined) {
              cycle0Trace.mismatch = {
                cycle,
                warmDOM: warmSnapshot.domCounters,
                actualDOM,
              }
            }
            throw error
          }
          if (RETAINED_HEAP_SNAPSHOT_CYCLES.includes(cycle)) {
            retainedHeap.push(await settleHeapSummary(page, cdp))
          }
        }
        markStorySetupStage(page, "acceptance")
        expect(storyWriteRequests).toEqual([])

        const { earlyRetainedBytes, lateRetainedBytes } = retainedHeapPlateau(retainedHeap)
        expect(lateRetainedBytes).toBeLessThanOrEqual(
          earlyRetainedBytes + HEAP_PLATEAU_TOLERANCE_BYTES
        )
      } catch (error) {
        recordStorySetupFailure(page, error)
        if (cycle0Trace !== undefined) {
          try {
            if (cycle0Trace.mismatch !== undefined) {
              cycle0Trace.mismatch.regions = {
                baseline: warmRegions,
                afterMismatch: await captureStoryMemoryRegions(page),
              }
            }
            emitStoryMemoryCycleTraceDiagnostic(testInfo.project.name, cycle0Trace)
          } catch {
            // A diagnostic failure must not replace the original acceptance error.
          }
        }
        bodyFailed = true
        bodyError = error
      }

      let cleanupFailed = false
      let cleanupError: unknown
      try {
        await cdp.detach()
      } catch (error) {
        recordStorySetupCleanupFailure(page)
        cleanupFailed = true
        cleanupError = error
      }
      if (bodyFailed) throw bodyError
      if (cleanupFailed) throw cleanupError
    } catch (error) {
      recordStorySetupFailure(page, error)
      throw error
    }
  }
)

type StoryMemoryRegionCounts = {
  connectedDocumentNodes: number
  mainNodes: number
  scheduleNodes: number
  newsNodes: number
  eventsNodes: number
  navNodes: number
  dialogNodes: number
  statusNodes: number
}

type StoryMemoryRegionComparison = {
  baseline: StoryMemoryRegionCounts | null
  afterMismatch: StoryMemoryRegionCounts | null
}

type StoryMemoryMismatch = {
  cycle: number
  warmDOM: DOMCounters
  actualDOM: DOMCounters
  regions?: StoryMemoryRegionComparison
}

function projectStoryMemoryRegionCounts(value: unknown): StoryMemoryRegionCounts | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null
  const counts = value as Record<keyof StoryMemoryRegionCounts, unknown>
  const projected = {
    connectedDocumentNodes: counts.connectedDocumentNodes,
    mainNodes: counts.mainNodes,
    scheduleNodes: counts.scheduleNodes,
    newsNodes: counts.newsNodes,
    eventsNodes: counts.eventsNodes,
    navNodes: counts.navNodes,
    dialogNodes: counts.dialogNodes,
    statusNodes: counts.statusNodes,
  }
  if (
    !Object.values(projected).every((count) => Number.isSafeInteger(count) && Number(count) >= 0)
  ) {
    return null
  }
  return projected as StoryMemoryRegionCounts
}

function projectStoryMemoryRegionComparison(value: unknown): StoryMemoryRegionComparison | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null
  const candidate = value as Record<string, unknown>
  const baseline =
    candidate.baseline === null ? null : projectStoryMemoryRegionCounts(candidate.baseline)
  const afterMismatch =
    candidate.afterMismatch === null
      ? null
      : projectStoryMemoryRegionCounts(candidate.afterMismatch)
  if (
    (candidate.baseline !== null && baseline === null) ||
    (candidate.afterMismatch !== null && afterMismatch === null)
  )
    return null
  return { baseline, afterMismatch }
}

function projectStoryMemoryMismatch(
  mismatch: StoryMemoryMismatch,
  warmDOM: StoryMemoryDiagnosticDOM,
  actualDOM: StoryMemoryDiagnosticDOM,
  regions: StoryMemoryRegionComparison | null
) {
  return {
    cycle: mismatch.cycle,
    warmDOM,
    actualDOM,
    ...(regions === null ? {} : { regions }),
  }
}

async function captureStoryMemoryRegions(page: Page): Promise<StoryMemoryRegionCounts | null> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const deadline = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), 1_000)
    })
    const result = await Promise.race([
      page.evaluate(() => {
        const limit = 100_000
        const countTree = (root: Node) => {
          const walker = document.createTreeWalker(root, NodeFilter.SHOW_ALL)
          let count = 1
          while (walker.nextNode()) {
            count += 1
            if (count > limit) throw new Error("Story memory region too large")
          }
          return count
        }
        const countMatches = (selector: string) => {
          let count = 0
          for (const element of document.querySelectorAll(selector)) {
            count += countTree(element)
            if (count > limit) throw new Error("Story memory regions too large")
          }
          return count
        }
        return {
          connectedDocumentNodes: countTree(document),
          mainNodes: countMatches("main"),
          scheduleNodes: countMatches(".vt-dash-schedule"),
          newsNodes: countMatches(".vt-dash-news"),
          eventsNodes: countMatches(".vt-dash-events"),
          navNodes: countMatches("nav"),
          dialogNodes: countMatches('[role="dialog"]'),
          statusNodes: countMatches('[role="status"]'),
        }
      }),
      deadline,
    ])
    return projectStoryMemoryRegionCounts(result)
  } catch {
    return null
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}
