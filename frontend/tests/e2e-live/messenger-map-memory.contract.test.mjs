import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import test from "node:test"
import { URL } from "node:url"
import { runInNewContext } from "node:vm"
import ts from "typescript"

const specUrl = new URL("./messenger-map-memory.live.spec.ts", import.meta.url)
const heapPlateauUrl = new URL("./heap-plateau.ts", import.meta.url)
const storySpecUrl = new URL("./story-viewer-memory.live.spec.ts", import.meta.url)
const mapResourcesUrl = new URL("./map-live-resources.ts", import.meta.url)
const zoomSpecUrl = new URL("./map-zoom-longtask.live.spec.ts", import.meta.url)
const deferredOverlaysUrl = new URL(
  "../../src/components/layout/DeferredGlobalOverlays.tsx",
  import.meta.url
)
const messengerButtonUrl = new URL(
  "../../src/components/layout/MessengerButton.tsx",
  import.meta.url
)
const navbarLogoUrl = new URL("../../src/components/navbar/NavbarLogo.tsx", import.meta.url)
const mapFeatureUrl = new URL("../../src/features/map/MapFeature.tsx", import.meta.url)
const ruMessengerUrl = new URL("../../src/i18n/locales/ru/messenger.json", import.meta.url)
const packageUrl = new URL("../../package.json", import.meta.url)

const [
  spec,
  heapPlateau,
  storySpec,
  mapResources,
  zoomSpec,
  deferredOverlays,
  messengerButton,
  navbarLogo,
  mapFeature,
  ruMessenger,
  packageJson,
] = await Promise.all(
  [
    specUrl,
    heapPlateauUrl,
    storySpecUrl,
    mapResourcesUrl,
    zoomSpecUrl,
    deferredOverlaysUrl,
    messengerButtonUrl,
    navbarLogoUrl,
    mapFeatureUrl,
    ruMessengerUrl,
    packageUrl,
  ].map((url) => readFile(url, "utf8"))
)

/** Top-level statements by declared name, without an `export` modifier. */
function topLevelStatements(sourceText, fileName) {
  const source = ts.createSourceFile(fileName, sourceText, ts.ScriptTarget.Latest, true)
  const statements = new Map()
  for (const statement of source.statements) {
    const names = ts.isVariableStatement(statement)
      ? statement.declarationList.declarations.map((declaration) =>
          declaration.name.getText(source)
        )
      : statement.name
        ? [statement.name.getText(source)]
        : []
    for (const name of names) {
      statements.set(name, statement.getText(source).replace(/^export /u, ""))
    }
  }
  return statements
}

function initializer(sourceText, fileName, name) {
  const source = ts.createSourceFile(fileName, sourceText, ts.ScriptTarget.Latest, true)
  for (const statement of source.statements) {
    if (!ts.isVariableStatement(statement)) continue
    for (const declaration of statement.declarationList.declarations) {
      if (declaration.name.getText(source) === name && declaration.initializer) {
        return declaration.initializer.getText(source)
      }
    }
  }
  assert.fail(name + " is not declared at the top level of " + fileName)
}

test("the shared heap helper is the story-viewer memory helper", () => {
  const shared = topLevelStatements(heapPlateau, "heap-plateau.ts")
  const story = topLevelStatements(storySpec, "story-viewer-memory.live.spec.ts")
  for (const name of [
    "WARM_UP_CYCLES",
    "MEASURED_CYCLES",
    "HEAP_PLATEAU_TOLERANCE_BYTES",
    "DOMCounters",
    "MemorySnapshot",
    "inFlightApiRequests",
    "trackInFlightApiRequests",
    "settleViewerCleanup",
  ]) {
    assert.ok(story.has(name), name + " exists in the story-viewer memory spec")
    assert.equal(shared.get(name), story.get(name), name + " is copied verbatim")
  }
  assert.ok(heapPlateau.includes("export const HEAP_PLATEAU_WINDOW = 5"))
  assert.ok(storySpec.includes("measuredHeapSamples.slice(0, 5)"))
  assert.ok(storySpec.includes("measuredHeapSamples.slice(-5)"))
  assert.match(
    storySpec,
    /expect\(lateHeapMean\)\.toBeLessThanOrEqual\(earlyHeapMean \+ HEAP_PLATEAU_TOLERANCE_BYTES\)/u
  )
})

test("the plateau and growth windows accept a plateau and reject per-cycle growth", async () => {
  const { counterGrowthWindows, heapPlateauMeans, HEAP_PLATEAU_TOLERANCE_BYTES } = await import(
    heapPlateauUrl.href
  )
  const flat = Array.from({ length: 20 }, (_, cycle) => 10_000_000 + (cycle % 2) * 4096)
  const flatMeans = heapPlateauMeans(flat)
  assert.ok(flatMeans.lateHeapMean <= flatMeans.earlyHeapMean + HEAP_PLATEAU_TOLERANCE_BYTES)
  const leaking = Array.from({ length: 20 }, (_, cycle) => 10_000_000 + cycle * 64 * 1024)
  const leakingMeans = heapPlateauMeans(leaking)
  assert.ok(leakingMeans.lateHeapMean > leakingMeans.earlyHeapMean + HEAP_PLATEAU_TOLERANCE_BYTES)

  const noisyListeners = [120, 121, 120, 122, 120, 121, 120, 121, 122, 120]
  const noisy = counterGrowthWindows([...noisyListeners, ...noisyListeners])
  assert.ok(noisy.lateMin <= noisy.earlyMax)
  const leakingListeners = counterGrowthWindows(
    Array.from({ length: 20 }, (_, cycle) => 120 + cycle)
  )
  assert.deepEqual(leakingListeners, { earlyMax: 124, lateMin: 135 })
  assert.ok(leakingListeners.lateMin > leakingListeners.earlyMax)

  assert.throws(() => heapPlateauMeans([1, 2, 3]), /two disjoint windows/u)
  assert.throws(
    () => counterGrowthWindows([...flat.slice(0, 19), Number.NaN]),
    /two disjoint windows/u
  )
})

test("the map fixture is the pinned style and URL of the map long-task acceptance", async () => {
  const { MAP_LIVE_DETERMINISTIC_STYLE, MAP_LIVE_RESOURCE_HOST, MAP_LIVE_URL } = await import(
    mapResourcesUrl.href
  )
  const host = JSON.parse(initializer(zoomSpec, "map-zoom.ts", "MAP_RESOURCE_HOST"))
  assert.equal(MAP_LIVE_RESOURCE_HOST, host)
  assert.equal(MAP_LIVE_URL, JSON.parse(initializer(zoomSpec, "map-zoom.ts", "MAP_URL")))
  // The literal holds plain JSON-like data and one template string, so it evaluates as is.
  const zoomStyle = runInNewContext(
    "(" + initializer(zoomSpec, "map-zoom.ts", "deterministicStyle") + ")",
    { MAP_RESOURCE_HOST: host }
  )
  assert.deepEqual(
    JSON.parse(JSON.stringify(MAP_LIVE_DETERMINISTIC_STYLE)),
    JSON.parse(JSON.stringify(zoomStyle))
  )
  assert.match(mapResources, /page\.route\(`https:\/\/\$\{MAP_LIVE_RESOURCE_HOST\}\/styles\/\*\*`/u)
  assert.match(
    mapResources,
    /page\.route\(`https:\/\/\$\{MAP_LIVE_RESOURCE_HOST\}\/data\/v3\/\*\*`/u
  )
  assert.equal([...mapResources.matchAll(/page\.route\(/gu)].length, 2)
  assert.match(mapFeature, /data-testid="map-activation-placeholder"/u)
  assert.match(mapFeature, /const \[mapReady, setMapReady\] = useState\(false\)/u)
})

test("messenger and map cycles use real SPA navigation and the shared heap helper", () => {
  const overlayEvent = deferredOverlays.match(
    /DEFERRED_GLOBAL_OVERLAYS_READY_EVENT = "([^"]+)"/u
  )?.[1]
  assert.ok(overlayEvent)
  assert.ok(spec.includes(`const DEFERRED_OVERLAYS_READY_EVENT = "${overlayEvent}"`))
  assert.match(
    messengerButton,
    /id="global-messenger-btn"[\s\S]*?navigate\(\{ to: "\/messenger" \}\)/u
  )
  assert.match(navbarLogo, /id="navbar-logo-link"/u)
  assert.equal(JSON.parse(ruMessenger).newChat, "Новый чат")

  assert.match(spec, /from "\.\/heap-plateau"/u)
  assert.match(spec, /from "\.\/map-live-resources"/u)
  assert.equal([...spec.matchAll(/test\.setTimeout\(MEMORY_CYCLE_TEST_TIMEOUT_MS\)/gu)].length, 2)
  assert.match(spec, /width: 390, height: 844/u)
  assert.match(spec, /width: 1440, height: 900/u)
  assert.match(spec, /toHaveAttribute\("lang", "ru"\)/u)
  assert.match(spec, /toHaveAttribute\("data-color-scheme", "light"\)/u)
  assert.match(spec, /await trigger\.click\(\)[\s\S]*?await page\.goBack\(\)/u)
  assert.match(
    spec,
    /await page\.goBack\(\)[\s\S]*?await activateLiveMap\(page, pendingMapRequests\)[\s\S]*?await page\.goForward\(\)/u
  )
  assert.match(spec, /await expect\(canvas\)\.toHaveCount\(0\)/u)
  assert.match(
    spec,
    /for \(let cycle = 0; cycle < MEASURED_CYCLES; cycle \+= 1\) \{\s*await openAndClose\(\)\s*snapshots\.push\(await settleViewerCleanup\(page, cdp\)\)/u
  )
  assert.match(
    spec,
    /__ueDeferredGlobalOverlaysReady === true\s*\)\s*await settleViewerCleanup\(page, cdp\)/u
  )
  assert.match(
    spec,
    /expect\(lateHeapMean, surface \+ " heap plateau"\)\.toBeLessThanOrEqual\(\s*earlyHeapMean \+ HEAP_PLATEAU_TOLERANCE_BYTES\s*\)/u
  )
  assert.ok(spec.includes('for (const counter of ["jsEventListeners", "documents"] as const)'))
  assert.doesNotMatch(
    spec,
    /page\.route\(|routeWebSocket|useMockApi|waitForTimeout|page\.request\.(?:post|put|patch|delete)\(/u
  )
  assert.doesNotMatch(spec, /test\.(?:skip|only|fixme)\(/u)
  assert.ok(
    JSON.parse(packageJson)
      .scripts["test:e2e:live:contract"].split(/\s+/u)
      .includes("tests/e2e-live/messenger-map-memory.contract.test.mjs")
  )
})
