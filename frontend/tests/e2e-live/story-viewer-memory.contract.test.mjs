import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { URL } from "node:url"
import { isDeepStrictEqual } from "node:util"
import { runInNewContext } from "node:vm"
import test from "node:test"
import { JSDOM } from "jsdom"
import ts from "typescript"

const specUrl = new URL("./story-viewer-memory.live.spec.ts", import.meta.url)
const configUrl = new URL("../../playwright.live.config.ts", import.meta.url)
const seedUrl = new URL("../../../scripts/seed_demo_data.py", import.meta.url)
const dashboardStoriesUrl = new URL(
  "../../src/components/stories/DashboardStories.tsx",
  import.meta.url
)
const storyPlaybackUrl = new URL(
  "../../src/components/stories/useStoryPlayback.ts",
  import.meta.url
)
const visibilityFixtureUrl = new URL("./story-visibility-fixtures.ts", import.meta.url)
const deferredOverlaysUrl = new URL(
  "../../src/components/layout/DeferredGlobalOverlays.tsx",
  import.meta.url
)
const installPromptUrl = new URL("../../src/components/pwa/InstallPrompt.tsx", import.meta.url)
const pwaEventsUrl = new URL("../../src/app/pwaEvents.ts", import.meta.url)
const dashboardPageUrl = new URL("../../src/pages/Dashboard.tsx", import.meta.url)

test("live Stories acceptance proves heap plateau and hidden-tab pause after viewer cycles", async () => {
  const [
    spec,
    config,
    seed,
    dashboardStories,
    storyPlayback,
    visibilityFixture,
    deferredOverlays,
    installPrompt,
    pwaEvents,
  ] = await Promise.all([
    readFile(specUrl, "utf8"),
    readFile(configUrl, "utf8"),
    readFile(seedUrl, "utf8"),
    readFile(dashboardStoriesUrl, "utf8"),
    readFile(storyPlaybackUrl, "utf8"),
    readFile(visibilityFixtureUrl, "utf8"),
    readFile(deferredOverlaysUrl, "utf8"),
    readFile(installPromptUrl, "utf8"),
    readFile(pwaEventsUrl, "utf8"),
  ])

  assert.match(config, /testDir:\s*["']\.\/tests\/e2e-live["']/u)
  assert.match(config, /name:\s*["']desktop["']/u)
  assert.match(config, /name:\s*["']mobile["']/u)
  assert.match(config, /actionTimeout:\s*15_000/u)
  assert.match(config, /navigationTimeout:\s*45_000/u)
  assert.match(config, /ignoreHTTPSErrors:\s*true/u)
  assert.match(config, /locale:\s*["']ru-RU["']/u)
  assert.match(
    config,
    /name:\s*["']desktop["'],\s*use:\s*\{\s*\.\.\.devices\[["']Desktop Chrome["']\],\s*viewport:\s*\{\s*width:\s*1440,\s*height:\s*900\s*\}\s*\}/u
  )
  assert.match(
    config,
    /name:\s*["']mobile["'],\s*use:\s*\{\s*\.\.\.devices\[["']Pixel 7["']\],\s*viewport:\s*\{\s*width:\s*390,\s*height:\s*844\s*\}\s*\}/u
  )
  assert.match(config, /trace:\s*["']off["']/u)
  assert.match(config, /screenshot:\s*["']off["']/u)
  assert.match(config, /video:\s*["']off["']/u)
  assert.match(seed, /"title":\s*"🎓 Сессия: советы по подготовке"/u)
  assert.match(seed, /"title":\s*"🎓 Exam season: preparation tips"/u)
  assert.match(seed, /async def seed_stories[\s\S]*?is_active=True,[\s\S]*?expires_at=far_future/u)

  // One step timer plays the open story and every cleanup clears it.
  assert.match(dashboardStories, /useStoryPlayback\(\{/u)
  assert.match(storyPlayback, /timer = setTimeout\(handleStep, /u)
  assert.match(storyPlayback, /return \(\) => \{\s*clearTimeout\(timer\)/u)
  assert.match(dashboardStories, /window\.addEventListener\(["']keydown["'],\s*handleKey\)/u)
  assert.match(dashboardStories, /window\.removeEventListener\(["']keydown["'],\s*handleKey\)/u)
  assert.match(
    dashboardStories,
    /document\.addEventListener\(["']visibilitychange["'],\s*handleVisibilityChange\)/u
  )
  assert.match(
    dashboardStories,
    /document\.removeEventListener\(["']visibilitychange["'],\s*handleVisibilityChange\)/u
  )

  assert.match(
    spec,
    /storyVisibilityTest\(\s*["']a seeded story viewer reaches a memory plateau after 20 open-close cycles["']/u
  )
  assert.match(spec, /const WARM_UP_CYCLES = 1/u)
  // Ordering: warm-up cycle -> deferred-overlay readiness wait -> warm snapshot -> 20 measured
  // cycles, each asserting equality with the warm snapshot.
  const orderWarmUpLoop = spec.indexOf("for (let cycle = 0; cycle < WARM_UP_CYCLES; cycle += 1)")
  const orderReadinessWait = spec.indexOf(
    "__ueDeferredGlobalOverlaysReady === true",
    orderWarmUpLoop
  )
  const orderWarmSnapshot = spec.indexOf(
    "const { snapshot: warmSnapshot, readings: baselineReadings } = await settleStableBaseline("
  )
  const orderMeasuredLoop = spec.indexOf("for (let cycle = 0; cycle < MEASURED_CYCLES; cycle += 1)")
  const orderPerCycleEquality = spec.indexOf(".toEqual(warmSnapshot.domCounters)")
  assert.ok(orderWarmUpLoop > 0, "the warm-up cycle loop exists")
  assert.ok(
    orderReadinessWait > orderWarmUpLoop,
    "the warm-up precedes the deferred-overlay readiness wait"
  )
  assert.ok(orderWarmSnapshot > orderReadinessWait, "the warm snapshot follows the readiness wait")
  assert.ok(orderMeasuredLoop > orderWarmSnapshot, "the measured cycles follow the warm snapshot")
  assert.ok(
    orderPerCycleEquality > orderMeasuredLoop,
    "every measured cycle asserts equality with the warm snapshot"
  )
  assert.match(spec, /deferred global overlays/u)
  assert.match(spec, /const MEASURED_CYCLES = 20/u)
  assert.match(spec, /const MEASURED_CYCLES = 20/u)
  assert.ok(spec.includes("const STORY_MEMORY_DIAGNOSTIC_SCHEMA = 2"))
  assert.ok(spec.includes('const STORY_MEMORY_DIAGNOSTIC_PREFIX = "STORY_MEMORY_DIAG "'))
  assert.ok(
    spec.includes('const STORY_DEFERRED_OVERLAYS_READY_EVENT = "ue:deferred-global-overlays-ready"')
  )
  assert.ok(spec.includes('phase: "cycle0-after-settle-before-assertion"'))
  assert.match(
    spec,
    /STORY_MEMORY_LISTENER_EVENTS = \[[\s\S]*?"appinstalled"[\s\S]*?"beforeinstallprompt"[\s\S]*?"ecosystem:push-education-requested"[\s\S]*?"pwa:need-refresh"/u
  )
  assert.match(
    deferredOverlays,
    /DEFERRED_GLOBAL_OVERLAYS_READY_EVENT = "ue:deferred-global-overlays-ready"/u
  )
  assert.match(
    deferredOverlays,
    /useEffect\([\s\S]*?window\.dispatchEvent\(new Event\(DEFERRED_GLOBAL_OVERLAYS_READY_EVENT\)\)/u
  )
  assert.match(
    deferredOverlays,
    /<Suspense fallback=\{null\}>[\s\S]*?<InstallPrompt \/>[\s\S]*?<DeferredOverlayReadinessSignal \/>[\s\S]*?<\/Suspense>/u
  )
  assert.match(
    spec,
    /__ueDeferredGlobalOverlaysReady = false[\s\S]*?STORY_DEFERRED_OVERLAYS_READY_EVENT/u
  )
  assert.match(
    spec,
    /__ueDeferredGlobalOverlaysReady === true[\s\S]*?await settleStableBaseline\(/u
  )
  assert.match(installPrompt, /window\.addEventListener\(PWA_REFRESH_EVENT/u)
  assert.match(pwaEvents, /PWA_REFRESH_EVENT = "pwa:need-refresh"/u)
  assert.match(installPrompt, /window\.addEventListener\(PUSH_EDUCATION_REQUEST_EVENT/u)
  assert.match(pwaEvents, /PUSH_EDUCATION_REQUEST_EVENT = "ecosystem:push-education-requested"/u)
  assert.match(installPrompt, /window\.addEventListener\("beforeinstallprompt"/u)
  assert.match(installPrompt, /window\.addEventListener\("appinstalled"/u)
  assert.match(spec, /DOMDebugger\.getEventListeners[\s\S]*?pierce:\s*false/u)
  assert.match(spec, /Runtime\.releaseObject[\s\S]*?Runtime\.releaseObjectGroup/u)
  const measuredCycleLoop = spec.indexOf("for (let cycle = 0; cycle < MEASURED_CYCLES; cycle += 1)")
  const diagnosticCall = spec.indexOf("emitStoryMemoryDiagnosticRecord(", orderMeasuredLoop)
  const strictCounterAssertion = spec.indexOf(".toEqual(warmSnapshot.domCounters)")
  assert.match(spec, /if \(cycle === 0\) \{[\s\S]*?emitStoryMemoryDiagnosticRecord\(/u)
  assert.ok(measuredCycleLoop >= 0 && measuredCycleLoop < strictCounterAssertion)
  assert.ok(diagnosticCall >= 0 && diagnosticCall < strictCounterAssertion)
  assert.match(spec, /await loginAs\(page,\s*["']student["']\)/u)
  assert.match(
    spec,
    /await page\.goto\(new URL\(["']\/dashboard["'],\s*ownedSessionOrigin\(\)\)\.toString\(\)\)/u
  )
  assert.match(
    spec,
    /await page\.addInitScript\([\s\S]*?SERVICE_WORKER_BOOTSTRAP_EVENT[\s\S]*?await loginAs\(page,[\s\S]*?await page\.goto\(new URL\(["']\/dashboard["'],[\s\S]*?await page\.waitForFunction\([\s\S]*?__ueServiceWorkerBootstrapStatus[\s\S]*?expect\(serviceWorkerBootstrapStatus\)\.toBe\(["']ready["']\)[\s\S]*?const trigger =/u
  )
  assert.doesNotMatch(spec, /page\.route\(|routeWebSocket\(/u)
  // No route is fulfilled: the measured cycles use the stand's own responses.
  assert.doesNotMatch(spec, /\.fulfill\(/u)
  assert.match(spec, /newCDPSession\(page\)/u)
  // Track API traffic from before navigation; behavior during snapshots is tested below.
  assert.match(spec, /pathname\.startsWith\("\/api\/"\)\)/u)
  assert.match(spec, /page\.on\("requestfinished", settle\)\s*page\.on\("requestfailed", settle\)/u)
  assert.match(
    spec,
    /try \{\s*trackInFlightApiRequests\(page\)\s*markStorySetupStage\(page, "bootstrap-listener"\)/u
  )
  assert.match(spec, /HeapProfiler\.collectGarbage/u)
  assert.match(spec, /Memory\.getDOMCounters/u)
  // Nothing reads the used JS heap: the plateau rule uses retained-heap snapshots.
  assert.doesNotMatch(spec, /Runtime\.getHeapUsage|jsHeapUsedBytes/u)
  assert.match(spec, /const HEAP_PLATEAU_TOLERANCE_BYTES = 512 \* 1024/u)
  // The plateau compares retained heap without V8 compiled code (shared heap-plateau rule).
  assert.match(spec, /retainedHeap\.push\(await settleHeapSummary\(page, cdp\)\)/u)
  assert.match(
    spec,
    /retainedHeapPlateau\(retainedHeap\)\s*expect\(lateRetainedBytes\)\.toBeLessThanOrEqual\(\s*earlyRetainedBytes \+ HEAP_PLATEAU_TOLERANCE_BYTES\s*\)/u
  )
  assert.match(spec, /jsEventListeners/u)
  assert.match(spec, /await expect\.poll\(readProgress\)\.toBeGreaterThan\(0\)/u)
  assert.match(spec, /await expect\(dialog\)\.toHaveCount\(1\)/u)
  assert.match(spec, /openStoryBackgroundTab\(page\)/u)
  assert.match(spec, /backgroundPage\.waitForTimeout\(1_000\)/u)
  assert.match(spec, /await backgroundPage\.bringToFront\(\)/u)
  assert.match(spec, /document\.visibilityState/u)
  assert.match(spec, /toBe\(["']hidden["']\)/u)
  assert.match(spec, /backgroundPage\.waitForTimeout\(/u)
  assert.match(spec, /toBe\(hiddenProgress\)/u)
  assert.match(spec, /page\.bringToFront\(\)/u)
  assert.match(spec, /toBe\(["']visible["']\)/u)
  assert.match(spec, /storyWriteRequests[\s\S]*?pathname\.startsWith\(["']\/api\/v1\/stories["']/u)
  assert.match(spec, /expect\(storyWriteRequests\)\.toEqual\(\[\]\)/u)
  assert.match(spec, /await backgroundPage\.close\(\)/u)
  assert.match(visibilityFixture, /connectOverCDP[\s\S]*?noDefaults:\s*true/u)
  assert.match(visibilityFixture, /noDefaults:\s*true,\s*isLocal:\s*true,\s*timeout:\s*3_000/u)
  assert.match(
    visibilityFixture,
    /const contexts = attached\.contexts\(\)\s*if \(contexts\.length !== 1\)/u
  )
  assert.match(visibilityFixture, /if \(context\.pages\(\)\.length !== 0\)/u)
  assert.match(
    visibilityFixture,
    /url:\s*["']about:blank["'],\s*newWindow:\s*true,\s*background:\s*false/u
  )
  assert.match(
    visibilityFixture,
    /browserCdp\.send\(["']Target\.createTarget["'][\s\S]*?newWindow:\s*true,[\s\S]*?background:\s*false/u
  )
  assert.match(
    visibilityFixture,
    /state\.browserCdp\.send\(["']Target\.createTarget["'][\s\S]*?newWindow:\s*false,[\s\S]*?background:\s*true/u
  )
  assert.match(
    visibilityFixture,
    /newWindow:\s*false,\s*\/\/ Create an actual background tab[\s\S]*?background:\s*true/u
  )
  assert.match(
    visibilityFixture,
    /context\.pages\(\)\.length !== 1 \|\| context\.pages\(\)\[0\] !== page/u
  )
  assert.match(visibilityFixture, /state\.context\.pages\(\)\.length !== 2/u)
  assert.match(
    visibilityFixture,
    /Emulation\.setFocusEmulationEnabled[\s\S]*?\{ enabled: false \}/u
  )
  assert.match(
    visibilityFixture,
    /attached\.close\(\)[\s\S]*?attached\.isConnected\(\)[\s\S]*?storyBrowser\.isConnected\(\)/u
  )
  assert.match(visibilityFixture, /owner\.close\(\)[\s\S]*?owner\.isConnected\(\)/u)
  assert.match(
    visibilityFixture,
    /const unsupportedOptions = \[[\s\S]*?"bypassCSP"[\s\S]*?"storageState"[\s\S]*?"javaScriptEnabled"/u
  )
  assert.match(
    visibilityFixture,
    /use\.serviceWorkers !== undefined && use\.serviceWorkers !== "allow"/u
  )
  assert.match(
    visibilityFixture,
    /use\.acceptDownloads !== undefined && use\.acceptDownloads !== true/u
  )
  assert.match(visibilityFixture, /use\.colorScheme \?\? "light"/u)
  assert.match(visibilityFixture, /use\.reducedMotion \?\? "no-preference"/u)
  assert.match(visibilityFixture, /use\.forcedColors \?\? "none"/u)
  assert.match(visibilityFixture, /use\.contrast \?\? "no-preference"/u)
  assert.match(visibilityFixture, /use\.media \?\? ""/u)
  assert.match(
    visibilityFixture,
    /Emulation\.setTouchEmulationEnabled[\s\S]*?\{\s*enabled: use\.hasTouch as boolean,?\s*\}/u
  )
  assert.match(visibilityFixture, /liveTest\.extend<\{ storyBrowser: Browser; page: Page \}>/u)
  assert.match(visibilityFixture, /storyBrowser:\s*async\s*\(/u)
  assert.doesNotMatch(visibilityFixture, /storyBrowser:\s*\[\s*async/u)
  assert.doesNotMatch(visibilityFixture, /^\s+browser:\s*\[/mu)
  assert.match(visibilityFixture, /channel:\s*["']chromium["']/u)
  assert.match(visibilityFixture, /headless:\s*true/u)
  assert.match(visibilityFixture, /Browser\.getWindowForTarget/u)
  assert.match(visibilityFixture, /mainWindowId !== backgroundWindowId/u)
  assert.match(visibilityFixture, /testInfo\.project\.use/u)
  assert.match(
    visibilityFixture,
    /use\.screen === undefined \? viewport : requiredSize\(use\.screen,\s*["']screen["']\)/u
  )
  assert.match(
    visibilityFixture,
    /Emulation\.setDeviceMetricsOverride[\s\S]*?deviceScaleFactor,[\s\S]*?mobile,[\s\S]*?screenWidth: screen\.width,[\s\S]*?screenHeight: screen\.height/u
  )
  assert.match(visibilityFixture, /Emulation\.setTouchEmulationEnabled[\s\S]*?use\.hasTouch/u)
  assert.match(
    visibilityFixture,
    /Emulation\.setUserAgentOverride[\s\S]*?userAgent,[\s\S]*?acceptLanguage: locale,[\s\S]*?userAgentMetadata/u
  )
  assert.match(visibilityFixture, /Emulation\.setLocaleOverride[\s\S]*?locale/u)
  assert.match(visibilityFixture, /page\.setDefaultTimeout\(actionTimeout\)/u)
  assert.match(visibilityFixture, /page\.setDefaultNavigationTimeout\(navigationTimeout\)/u)
  assert.doesNotMatch(visibilityFixture, /document\.visibilityState\s*=|dispatchEvent\(/u)
  assert.match(spec, /page\.keyboard\.press\(["']Escape["']\)/u)
  assert.match(spec, /await expect\(dialog\)\.toHaveCount\(0\)/u)
  assert.match(spec, /await expect\(trigger\)\.toBeFocused\(\)/u)
  assert.match(
    spec,
    /\.poll\(async \(\) => \{\s*actualDOM = \(await settleViewerCleanup\(page, cdp\)\)\.domCounters\s*return actualDOM\s*\}\)\s*\.toEqual\(warmSnapshot\.domCounters\)/u
  )
  assert.match(spec, /for \(let cycle = 0; cycle < MEASURED_CYCLES; cycle \+= 1\)/u)
  assert.doesNotMatch(spec, /randomUUID|freshPassword|request\.(?:post|put|patch|delete)|\.fill\(/u)

  assert.match(
    visibilityFixture,
    /export type StorySetupDiagnosticStage =([\s\S]*?\| "browser-launch"[\s\S]*?\| "cleanup")/u
  )
  assert.match(visibilityFixture, /const record = \{ schema: 1, project, stage, exceptionKind \}/u)
  assert.match(visibilityFixture, /if \(project !== "desktop" && project !== "mobile"\) return/u)
  assert.ok(
    visibilityFixture.includes(
      "process.stdout.write(`STORY_SETUP_DIAG ${JSON.stringify(record)}\\n`)"
    )
  )
  assert.match(
    visibilityFixture,
    /const testFailed = testInfo\.status !== testInfo\.expectedStatus/u
  )
  assert.match(visibilityFixture, /if \(fixtureFailed \|\| testFailed \|\| cleanupFailed\)/u)
  assert.match(
    visibilityFixture,
    /state\?\.setupFailureStage[\s\S]*?emitStorySetupDiagnostic\([\s\S]*?throwFixtureOutcome\(/u
  )
  assert.match(
    spec,
    /let bodyFailed = false[\s\S]*?catch \(error\) \{\s*recordStorySetupFailure\(page, error\)[\s\S]*?bodyFailed = true[\s\S]*?bodyError = error[\s\S]*?await cdp\.detach\(\)[\s\S]*?if \(bodyFailed\) throw bodyError/u
  )
  assert.match(
    spec,
    /recordStorySetupCleanupFailure\(page\)\s*cleanupFailed = true\s*cleanupError = error[\s\S]*?if \(cleanupFailed\) throw cleanupError/u
  )
  assert.doesNotMatch(spec, /finally \{\s*markStorySetupStage\(page, ["']cleanup["']\)/u)
  assert.doesNotMatch(visibilityFixture, /error\.stack|JSON\.stringify\(error|error\.message/u)
  for (const marker of [
    'markStorySetupStage(page, "bootstrap-listener")',
    'markStorySetupStage(page, "login")',
    'markStorySetupStage(page, "dashboard")',
    'markStorySetupStage(page, "bootstrap")',
    'markStorySetupStage(page, "story-trigger")',
    'markStorySetupStage(page, "baseline")',
    'markStorySetupStage(page, "warm-up")',
    'cycle === 0 ? "cycle0" : "measured-cycle"',
    'markStorySetupStage(page, "acceptance")',
  ]) {
    assert.ok(spec.includes(marker), `missing Story setup diagnostic stage marker: ${marker}`)
  }

  // The seeded cover is served by the owned stand, so no image host is stubbed.
  assert.doesNotMatch(spec, /picsum|\.route\(/u)
})

function storyMemoryEmitter(spec, lines) {
  const domStart = spec.indexOf("function safeStoryMemoryDOM(")
  const domEnd = spec.indexOf("\nasync function readStoryDOMCounters(", domStart)
  const emitStart = spec.indexOf("function emitStoryMemoryCycleTraceDiagnostic(")
  const emitEnd = spec.indexOf("\nfunction safeStoryMemoryListeners(", emitStart)
  assert.ok(domStart >= 0 && domEnd > domStart && emitStart > domEnd && emitEnd > emitStart)
  const safeDom = spec
    .slice(domStart, domEnd)
    .replace("counters: DOMCounters", "counters")
    .replace("): StoryMemoryDiagnosticDOM | null {", ") {")
  const emitter = spec
    .slice(emitStart, emitEnd)
    .replace("projectName: string,", "projectName,")
    .replace("trace: StoryMemoryCycle0Trace", "trace")
    .replace("): void {", ") {")
  return runInNewContext(
    `${safeDom}\n${emitter}\n({ emitStoryMemoryCycleTraceDiagnostic, safeStoryMemoryDOM })`,
    {
      STORY_MEMORY_CYCLE_TRACE_PREFIX: "STORY_MEMORY_CYCLE_TRACE_DIAG ",
      MEASURED_CYCLES: 20,
      process: { stdout: { write: (line) => lines.push(line) } },
      ...storyRegionHelpers(spec),
    }
  )
}

test("the full DOM assertion retains its original error and records only a mismatch", async () => {
  const spec = await readFile(specUrl, "utf8")
  const loop = spec.indexOf("for (let cycle = 0; cycle < MEASURED_CYCLES; cycle += 1)")
  const assertion = spec.indexOf(".toEqual(warmSnapshot.domCounters)", loop)
  const start = spec.lastIndexOf("          let actualDOM =", assertion)
  const end = spec.indexOf(
    "\n          if (RETAINED_HEAP_SNAPSHOT_CYCLES.includes(cycle))",
    assertion
  )
  assert.ok(loop >= 0 && start > loop && end > assertion)
  const assertionBlock = `(async () => {${spec.slice(start, end)}})()`
  const warm = { documents: 2, nodes: 788, jsEventListeners: 458 }
  const failure = new Error("original assertion failure")

  for (const [readings, shouldFail] of [
    [[{ ...warm }], false],
    [[{ ...warm, jsEventListeners: 470 }, { ...warm }], false],
    [[{ ...warm, nodes: 789 }], true],
    [[{ ...warm, extra: "PRIVATE_MARKER" }], true],
  ]) {
    const actual = readings.at(-1)
    const trace = {
      baseline: warm,
      dialogOpen: null,
      hiddenResumed: null,
      afterCloseSettled: actual,
    }
    const pending = [...readings]
    const context = {
      page: null,
      cdp: null,
      settleViewerCleanup: async () => ({ domCounters: pending.shift() }),
      cycle: 17,
      cycle0Trace: trace,
      warmSnapshot: { domCounters: warm },
      snapshot: { domCounters: readings[0] },
      expect: {
        poll: (read) => ({
          async toEqual(expected) {
            while (pending.length > 0) {
              if (isDeepStrictEqual(await read(), expected)) return
            }
            throw failure
          },
        }),
      },
    }
    if (shouldFail) {
      await assert.rejects(runInNewContext(assertionBlock, context), (error) => error === failure)
      assert.deepEqual(JSON.parse(JSON.stringify(trace.mismatch)), {
        cycle: 17,
        warmDOM: warm,
        actualDOM: actual,
      })
      if (actual.extra === "PRIVATE_MARKER") {
        const lines = []
        storyMemoryEmitter(spec, lines).emitStoryMemoryCycleTraceDiagnostic("desktop", trace)
        const record = JSON.parse(lines[0].slice("STORY_MEMORY_CYCLE_TRACE_DIAG ".length))
        assert.deepEqual(record.mismatch, { cycle: 17, warmDOM: warm, actualDOM: warm })
        assert.ok(!lines[0].includes("PRIVATE_MARKER"))
      }
    } else {
      await runInNewContext(assertionBlock, context)
      assert.equal("mismatch" in trace, false)
    }
    assert.deepEqual(pending, [])
  }
  await assert.rejects(
    runInNewContext(assertionBlock, {
      cycle: 2,
      cycle0Trace: undefined,
      warmSnapshot: { domCounters: warm },
      snapshot: { domCounters: { ...warm, nodes: 789 } },
      expect: {
        poll: () => ({
          async toEqual() {
            throw failure
          },
        }),
      },
    }),
    (error) => error === failure
  )
})

test("cycle trace emits bounded counters only for a captured mismatch", async () => {
  const spec = await readFile(specUrl, "utf8")
  const lines = []
  const { emitStoryMemoryCycleTraceDiagnostic: emit, safeStoryMemoryDOM } = storyMemoryEmitter(
    spec,
    lines
  )
  for (const invalid of [null, undefined]) {
    assert.throws(() => safeStoryMemoryDOM(invalid), { name: "TypeError" })
  }
  const warm = { documents: 2, nodes: 788, jsEventListeners: 458 }
  const actual = { ...warm, nodes: 789 }
  const trace = { baseline: warm, dialogOpen: null, hiddenResumed: null, afterCloseSettled: warm }
  emit("desktop", trace)
  emit("mobile", { ...trace, mismatch: { cycle: 19, warmDOM: warm, actualDOM: actual } })
  const invalidMismatches = [
    { cycle: 20, warmDOM: warm, actualDOM: actual },
    { cycle: 0.5, warmDOM: warm, actualDOM: actual },
    { cycle: 1, warmDOM: warm, actualDOM: null },
    { cycle: 1, warmDOM: warm, actualDOM: undefined },
    { cycle: 1, warmDOM: null, actualDOM: actual },
    { cycle: 1, warmDOM: warm, actualDOM: { ...actual, nodes: -1 } },
  ]
  for (const mismatch of invalidMismatches) emit("mobile", { ...trace, mismatch })
  emit("unknown", { ...trace, mismatch: { cycle: 1, warmDOM: warm, actualDOM: actual } })
  const records = lines.map((line) =>
    JSON.parse(line.slice("STORY_MEMORY_CYCLE_TRACE_DIAG ".length))
  )
  assert.equal(records.length, 2 + invalidMismatches.length)
  assert.equal("mismatch" in records[0], false)
  assert.deepEqual(records[1].mismatch, { cycle: 19, warmDOM: warm, actualDOM: actual })
  for (const record of records.slice(2)) assert.equal("mismatch" in record, false)
})

test("a mismatch trace emits only projected numeric regions in schema 2", async () => {
  const spec = await readFile(specUrl, "utf8")
  const lines = []
  const { emitStoryMemoryCycleTraceDiagnostic: emit } = storyMemoryEmitter(spec, lines)
  const warm = { documents: 2, nodes: 788, jsEventListeners: 458 }
  const actual = { ...warm, nodes: 852 }
  const regionCounts = {
    connectedDocumentNodes: 100,
    mainNodes: 80,
    scheduleNodes: 10,
    newsNodes: 11,
    eventsNodes: 12,
    navNodes: 13,
    dialogNodes: 0,
    statusNodes: 2,
  }
  const trace = {
    baseline: warm,
    dialogOpen: null,
    hiddenResumed: null,
    afterCloseSettled: warm,
    mismatch: {
      cycle: 17,
      warmDOM: warm,
      actualDOM: actual,
      regions: {
        baseline: { ...regionCounts, private: "PRIVATE" },
        afterMismatch: null,
        private: "PRIVATE",
      },
    },
  }
  emit("mobile", trace)
  const record = JSON.parse(lines[0].slice("STORY_MEMORY_CYCLE_TRACE_DIAG ".length))
  assert.equal(record.schema, 2)
  assert.deepEqual(record.mismatch.regions, { baseline: regionCounts, afterMismatch: null })
  assert.ok(!lines[0].includes("PRIVATE"))

  trace.mismatch.regions.baseline.mainNodes = "PRIVATE"
  emit("mobile", trace)
  const rejected = JSON.parse(lines[1].slice("STORY_MEMORY_CYCLE_TRACE_DIAG ".length))
  assert.equal(rejected.schema, 1)
  assert.equal("regions" in rejected.mismatch, false)
  assert.ok(!lines[1].includes("PRIVATE"))
})

test("a trace failure cannot replace the original acceptance error", async () => {
  const spec = await readFile(specUrl, "utf8")
  const heapAssertion = spec.indexOf("expect(lateRetainedBytes)")
  const start = spec.indexOf("recordStorySetupFailure(page, error)", heapAssertion)
  const end = spec.indexOf("\n      }\n\n      let cleanupFailed", start)
  assert.ok(heapAssertion >= 0 && start > heapAssertion && end > start)
  const original = new Error("original acceptance error")
  const context = {
    error: original,
    page: {},
    cycle0Trace: {},
    testInfo: { project: { name: "desktop" } },
    bodyFailed: false,
    bodyError: undefined,
    recordStorySetupFailure() {},
    emitStoryMemoryCycleTraceDiagnostic() {
      throw new Error("diagnostic failure")
    },
  }
  await runInNewContext(`(async () => {${spec.slice(start, end)}})()`, context)
  assert.equal(context.bodyFailed, true)
  assert.equal(context.bodyError, original)

  const failedCapture = {
    ...context,
    cycle0Trace: { mismatch: {} },
    warmRegions: null,
    bodyFailed: false,
    bodyError: undefined,
    async captureStoryMemoryRegions() {
      throw new Error("diagnostic failure")
    },
  }
  await runInNewContext(`(async () => {${spec.slice(start, end)}})()`, failedCapture)
  assert.equal(failedCapture.bodyFailed, true)
  assert.equal(failedCapture.bodyError, original)
})

function storyRegionHelpers(spec, extraContext = {}) {
  const start = spec.indexOf("function projectStoryMemoryRegionCounts(")
  assert.ok(start >= 0)
  const javascript = ts.transpile(spec.slice(start), { target: ts.ScriptTarget.ES2022 })
  return runInNewContext(
    `${javascript}\n({ projectStoryMemoryRegionCounts, projectStoryMemoryRegionComparison, projectStoryMemoryMismatch, captureStoryMemoryRegions })`,
    { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout, ...extraContext }
  )
}

test("story memory regions count fixed connected DOM surfaces without exposing page content", async () => {
  const spec = await readFile(specUrl, "utf8")
  const dom = new JSDOM(
    '<!doctype html><html><head></head><body><main><section class="vt-dash-schedule"><p>PRIVATE</p></section><section class="vt-dash-news">PRIVATE</section><section class="vt-dash-events"><span>PRIVATE</span></section></main><nav><a>PRIVATE</a></nav><div role="dialog"><button>PRIVATE</button></div><div role="status"><span>PRIVATE</span></div></body></html>'
  )
  try {
    const { captureStoryMemoryRegions } = storyRegionHelpers(spec, {
      document: dom.window.document,
      NodeFilter: dom.window.NodeFilter,
    })
    const actual = await captureStoryMemoryRegions({ evaluate: async (callback) => callback() })
    assert.deepEqual(JSON.parse(JSON.stringify(actual)), {
      connectedDocumentNodes: 23,
      mainNodes: 9,
      scheduleNodes: 3,
      newsNodes: 2,
      eventsNodes: 3,
      navNodes: 3,
      dialogNodes: 3,
      statusNodes: 3,
    })
    assert.ok(!JSON.stringify(actual).includes("PRIVATE"))
  } finally {
    dom.window.close()
  }
})

test("story memory region projections reject invalid counts and discard extra fields", async () => {
  const spec = await readFile(specUrl, "utf8")
  const { projectStoryMemoryRegionCounts, projectStoryMemoryRegionComparison } =
    storyRegionHelpers(spec)
  const valid = {
    connectedDocumentNodes: 23,
    mainNodes: 9,
    scheduleNodes: 3,
    newsNodes: 2,
    eventsNodes: 3,
    navNodes: 3,
    dialogNodes: 3,
    statusNodes: 3,
  }
  const projected = projectStoryMemoryRegionCounts({ ...valid, private: "PRIVATE" })
  assert.deepEqual(JSON.parse(JSON.stringify(projected)), valid)
  for (const invalid of [
    null,
    {},
    { ...valid, mainNodes: -1 },
    { ...valid, navNodes: "PRIVATE" },
  ]) {
    assert.equal(projectStoryMemoryRegionCounts(invalid), null)
  }
  assert.equal(projectStoryMemoryRegionComparison({ baseline: valid }), null)
  assert.deepEqual(
    JSON.parse(
      JSON.stringify(
        projectStoryMemoryRegionComparison({
          baseline: valid,
          afterMismatch: null,
          private: "PRIVATE",
        })
      )
    ),
    { baseline: valid, afterMismatch: null }
  )
})

test("story memory region capture fails closed on errors and its bounded deadline", async () => {
  const spec = await readFile(specUrl, "utf8")
  const { captureStoryMemoryRegions } = storyRegionHelpers(spec, {
    setTimeout: (callback) => {
      callback()
      return 1
    },
    clearTimeout: () => {},
  })
  assert.equal(await captureStoryMemoryRegions({ evaluate: () => new Promise(() => {}) }), null)
  assert.equal(
    await captureStoryMemoryRegions({
      evaluate: () => {
        throw new Error("PRIVATE")
      },
    }),
    null
  )
})

test("story memory region class selectors exist in Dashboard and avoid removed dash-panel classes", async () => {
  const [spec, dashboardSource] = await Promise.all([
    readFile(specUrl, "utf8"),
    readFile(dashboardPageUrl, "utf8"),
  ])
  const start = spec.indexOf("async function captureStoryMemoryRegions(")
  assert.ok(start >= 0, "captureStoryMemoryRegions function is present")
  const regionFunction = spec.slice(start)
  const classNames = Array.from(
    regionFunction.matchAll(/countMatches\("\.([a-zA-Z0-9_-]+)"\)/g),
    (match) => match[1]
  )

  assert.ok(classNames.length > 0, "at least one class selector is checked")
  for (const className of classNames) {
    assert.doesNotMatch(
      className,
      /dash-panel-/u,
      `removed dash-panel selector in captureStoryMemoryRegions: .${className}`
    )
    assert.ok(
      dashboardSource.includes(className),
      `Dashboard.tsx does not contain selector class: .${className}`
    )
  }
})

function storySnapshotHelpers(spec, afterPollMiss) {
  const source = ts.createSourceFile("story.ts", spec, ts.ScriptTarget.Latest, true)
  const selected = source.statements.filter(
    (statement) =>
      (ts.isVariableStatement(statement) &&
        statement.declarationList.declarations.some(
          (declaration) => declaration.name.getText(source) === "inFlightApiRequests"
        )) ||
      (ts.isFunctionDeclaration(statement) &&
        ["trackInFlightApiRequests", "settleViewerCleanup"].includes(statement.name?.text))
  )
  assert.equal(selected.length, 3)
  const javascript = ts.transpileModule(
    selected.map((statement) => statement.getText(source)).join("\n"),
    {
      compilerOptions: { target: ts.ScriptTarget.ES2022 },
    }
  ).outputText
  const expect = {
    poll(callback) {
      return {
        async toBe(expected) {
          for (let attempt = 0; attempt < 5; attempt += 1) {
            if ((await callback()) === expected) return
            await afterPollMiss()
          }
          throw new Error("snapshot did not settle")
        },
      }
    },
  }
  return runInNewContext(`${javascript}\n({ trackInFlightApiRequests, settleViewerCleanup })`, {
    expect,
    URL,
  })
}

test("story memory snapshots discard API traffic during frames and CDP capture", async (t) => {
  const spec = await readFile(specUrl, "utf8")
  for (const phase of ["before", "frames", "cdp"]) {
    await t.test(phase, async () => {
      const listeners = new Map()
      const request = { url: () => "https://stand.invalid/api/v1/events" }
      let active = false
      let frameCount = 0
      let domCaptures = 0
      const page = {
        on(event, callback) {
          listeners.set(event, callback)
        },
        emit(event) {
          listeners.get(event)(request)
        },
        async evaluate() {
          frameCount += 1
          if (phase === "frames" && frameCount === 1) {
            active = true
            this.emit("request")
          }
        },
      }
      const cdp = {
        async send(method) {
          if (method === "HeapProfiler.collectGarbage") return
          if (method === "Memory.getDOMCounters") {
            domCaptures += 1
            if (phase === "cdp" && domCaptures === 1) {
              page.emit("request")
              page.emit("requestfinished")
              return { documents: 1, nodes: 1, jsEventListeners: 99 }
            }
            return { documents: 1, nodes: 1, jsEventListeners: active ? 99 : 42 }
          }
          throw new Error(`unexpected CDP method: ${method}`)
        },
      }
      const helpers = storySnapshotHelpers(spec, () => {
        if (active) {
          active = false
          page.emit(phase === "before" ? "requestfailed" : "requestfinished")
        }
      })
      helpers.trackInFlightApiRequests(page)
      if (phase === "before") {
        active = true
        page.emit("request")
      }
      const snapshot = await helpers.settleViewerCleanup(page, cdp)
      assert.deepEqual(Object.keys(snapshot), ["domCounters"])
      assert.equal(snapshot.domCounters.jsEventListeners, 42)
      if (phase === "cdp") assert.equal(domCaptures, 2)
    })
  }
})
