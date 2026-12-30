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
    "settleHeapSummary",
  ]) {
    assert.ok(story.has(name), name + " exists in the story-viewer memory spec")
    assert.equal(shared.get(name), story.get(name), name + " is copied verbatim")
  }
  // The snapshots carry only the DOM counters; the plateau rule reads retained heap.
  assert.doesNotMatch(heapPlateau, /Runtime\.getHeapUsage|jsHeapUsedBytes/u)
  assert.ok(heapPlateau.includes("export const HEAP_PLATEAU_WINDOW = 5"))
  assert.match(
    storySpec,
    /import \{\s*RETAINED_HEAP_SNAPSHOT_CYCLES,\s*retainedHeapPlateau,\s*takeHeapSnapshotSummary,\s*type HeapSnapshotSummary,\s*\} from "\.\/heap-plateau"/u
  )
  assert.match(
    storySpec,
    /if \(RETAINED_HEAP_SNAPSHOT_CYCLES\.includes\(cycle\)\) \{\s*retainedHeap\.push\(await settleHeapSummary\(page, cdp\)\)\s*\}/u
  )
  assert.match(
    storySpec,
    /const \{ earlyRetainedBytes, lateRetainedBytes \} = retainedHeapPlateau\(retainedHeap\)\s*expect\(lateRetainedBytes\)\.toBeLessThanOrEqual\(\s*earlyRetainedBytes \+ HEAP_PLATEAU_TOLERANCE_BYTES\s*\)/u
  )
  assert.doesNotMatch(storySpec, /HeapMean|measuredHeapSamples/u)
})

// The node layout V8 writes into heap snapshot meta (HeapSnapshotJSONSerializer).
const SNAPSHOT_NODE_FIELDS = [
  "type",
  "name",
  "id",
  "self_size",
  "edge_count",
  "trace_node_id",
  "detachedness",
]
const SNAPSHOT_NODE_TYPES = [
  "hidden",
  "array",
  "string",
  "object",
  "code",
  "closure",
  "regexp",
  "number",
  "native",
  "synthetic",
  "concatenated string",
  "sliced string",
  "symbol",
  "bigint",
  "object shape",
]

/** A V8-format heap snapshot whose nodes have the given [type, self size] pairs. */
function heapSnapshotJson(nodes, { nodeCount = nodes.length, typeIndex } = {}) {
  const meta = {
    node_fields: SNAPSHOT_NODE_FIELDS,
    node_types: [SNAPSHOT_NODE_TYPES, "string", "number", "number", "number", "number", "number"],
    edge_fields: ["type", "name_or_index", "to_node"],
    edge_types: [["context", "element", "property", "internal", "hidden", "shortcut", "weak"]],
  }
  const header = { meta, edge_count: 0, trace_function_count: 0 }
  if (nodeCount !== null) header.node_count = nodeCount
  const rows = nodes.map(([type, selfSize], index) =>
    [typeIndex ?? SNAPSHOT_NODE_TYPES.indexOf(type), index, 2 * index + 1, selfSize, 0, 0, 0].join(
      ","
    )
  )
  // Strings after the nodes array may contain the array's own delimiters.
  return (
    `{"snapshot":${JSON.stringify(header)},\n"nodes":[${rows.join("\n,")}],\n"edges":[],\n` +
    `"trace_function_infos":[],\n"trace_tree":[],\n"samples":[],\n"locations":[],\n` +
    `"strings":["<dummy>","]\\"nodes\\":[1,2,x"]}`
  )
}

function summarizeInChunks(createHeapSnapshotSummarizer, json, chunkSize) {
  const summarizer = createHeapSnapshotSummarizer()
  for (let offset = 0; offset < json.length; offset += chunkSize) {
    summarizer.write(json.slice(offset, offset + chunkSize))
  }
  return summarizer.finish()
}

const MIXED_HEAP = [
  ["object", 100],
  ["code", 4000],
  ["closure", 32],
  ["string", 24],
  ["native", 64],
  ["code", 96],
  ["array", 16],
  ["object shape", 40],
  ["hidden", 8],
]

test("a streamed heap snapshot sums self sizes per node type at any chunk boundary", async () => {
  const { createHeapSnapshotSummarizer } = await import(heapPlateauUrl.href)
  const json = heapSnapshotJson(MIXED_HEAP)
  for (const chunkSize of [1, 2, 3, 7, 64, json.length]) {
    assert.deepEqual(summarizeInChunks(createHeapSnapshotSummarizer, json, chunkSize), {
      nodeCount: 9,
      selfSizeByNodeType: {
        object: 100,
        code: 4096,
        closure: 32,
        string: 24,
        native: 64,
        array: 16,
        "object shape": 40,
        hidden: 8,
      },
    })
  }
  assert.deepEqual(summarizeInChunks(createHeapSnapshotSummarizer, heapSnapshotJson([]), 5), {
    nodeCount: 0,
    selfSizeByNodeType: {},
  })
  assert.deepEqual(
    summarizeInChunks(
      createHeapSnapshotSummarizer,
      heapSnapshotJson([["object", 12]], { nodeCount: null }),
      4
    ),
    { nodeCount: 1, selfSizeByNodeType: { object: 12 } }
  )
})

test("only V8 compiled code is left out of the retained heap", async () => {
  const {
    COMPILED_CODE_NODE_TYPES,
    HEAP_PLATEAU_TOLERANCE_BYTES,
    RETAINED_HEAP_SNAPSHOT_CYCLES,
    retainedBytesWithoutCompiledCode,
    retainedHeapPlateau,
  } = await import(heapPlateauUrl.href)
  assert.deepEqual([...COMPILED_CODE_NODE_TYPES], ["code"])
  assert.deepEqual(RETAINED_HEAP_SNAPSHOT_CYCLES, [4, 19])

  const summary = (selfSizeByNodeType) => ({ nodeCount: 1, selfSizeByNodeType })
  assert.equal(
    retainedBytesWithoutCompiledCode(
      summary({ object: 100, code: 4096, closure: 32, native: 64, "object shape": 40 })
    ),
    236
  )
  const early = { object: 4_000_000, code: 3_000_000, native: 1_000_000, string: 500_000 }
  const within = (late) => {
    const { earlyRetainedBytes, lateRetainedBytes } = retainedHeapPlateau([
      summary(early),
      summary(late),
    ])
    return lateRetainedBytes <= earlyRetainedBytes + HEAP_PLATEAU_TOLERANCE_BYTES
  }
  // Tier-up adds megabytes of code while the page retains nothing new.
  assert.equal(within({ ...early, code: early.code + 2 * 1024 * 1024 }), true)
  // Retained objects, closures, strings or detached DOM beyond 512 KiB are a leak.
  assert.equal(within({ ...early, object: early.object + 600 * 1024 }), false)
  assert.equal(within({ ...early, native: early.native + 600 * 1024 }), false)
  assert.equal(within({ ...early, closure: 300 * 1024, string: early.string + 300 * 1024 }), false)
  assert.equal(within({ ...early, object: early.object + 512 * 1024 }), true)

  assert.throws(() => retainedHeapPlateau([summary(early)]), /one snapshot closing each window/u)
  assert.throws(
    () => retainedHeapPlateau([summary(early), summary(early), summary(early)]),
    /one snapshot closing each window/u
  )
  assert.throws(
    () => retainedHeapPlateau([undefined, summary(early)]),
    /one snapshot closing each window/u
  )
})

test("a malformed or truncated heap snapshot is rejected", async () => {
  const { createHeapSnapshotSummarizer } = await import(heapPlateauUrl.href)
  const json = heapSnapshotJson(MIXED_HEAP)
  const nodesStart = json.indexOf('"nodes":[') + '"nodes":['.length
  const nodesEnd = json.indexOf("],\n")
  const withNodes = (nodes) => json.slice(0, nodesStart) + nodes + json.slice(nodesEnd)
  const rejects = (text, pattern, chunkSize = 3) =>
    assert.throws(
      () => summarizeInChunks(createHeapSnapshotSummarizer, text, chunkSize),
      pattern,
      text.slice(nodesStart, nodesStart + 40)
    )

  rejects(json.slice(0, nodesEnd), /ended before its nodes array closed/u)
  rejects(json.slice(0, 20), /ended before its nodes array closed/u)
  rejects(heapSnapshotJson(MIXED_HEAP, { nodeCount: 8 }), /node count does not match/u)
  rejects(heapSnapshotJson([["object", 1]], { typeIndex: 99 }), /unknown type/u)
  rejects(withNodes("3,0,1,8,0,0"), /ends inside a node/u)
  rejects(withNodes("3,0,1,8,0,0,0,"), /malformed/u)
  rejects(withNodes("3,,0,1,8,0,0,0"), /malformed/u)
  rejects(withNodes("3,0,1,8 9,0,0,0"), /malformed/u)
  rejects(withNodes("3,0,1,-8,0,0,0"), /malformed/u)
  rejects(withNodes(",3,0,1,8,0,0,0"), /malformed/u)
  rejects('{"snapshot":{"meta":{}},"nodes":[]}', /no node layout/u)
  rejects(
    '{"snapshot":{"meta":{"node_fields":["type","name"],"node_types":[["object"]]}},"nodes":[]}',
    /no type or self size/u
  )
  rejects("{" + " ".repeat(70 * 1024), /header is too long/u, 4096)
})

test("a CDP heap snapshot is summarized from its chunks and the listener is removed", async () => {
  const { takeHeapSnapshotSummary } = await import(heapPlateauUrl.href)
  const fakeHeapProfiler = (chunks, sendError) => {
    const listeners = new Set()
    const calls = []
    return {
      listeners,
      calls,
      on(event, listener) {
        assert.equal(event, "HeapProfiler.addHeapSnapshotChunk")
        listeners.add(listener)
      },
      off(event, listener) {
        assert.equal(event, "HeapProfiler.addHeapSnapshotChunk")
        listeners.delete(listener)
      },
      async send(method, params) {
        calls.push([method, params])
        for (const chunk of chunks) {
          for (const listener of [...listeners]) listener({ chunk })
        }
        if (sendError) throw sendError
      },
    }
  }
  const json = heapSnapshotJson(MIXED_HEAP)
  const cdp = fakeHeapProfiler([json.slice(0, 50), json.slice(50, 333), json.slice(333)])
  const summary = await takeHeapSnapshotSummary(cdp)
  assert.equal(summary.selfSizeByNodeType.code, 4096)
  assert.deepEqual(cdp.calls, [
    ["HeapProfiler.takeHeapSnapshot", { reportProgress: false, captureNumericValue: false }],
  ])
  assert.equal(cdp.listeners.size, 0)

  const broken = fakeHeapProfiler([json.slice(0, json.indexOf("],\n")) + "x", "]"])
  await assert.rejects(takeHeapSnapshotSummary(broken), /malformed/u)
  assert.equal(broken.listeners.size, 0)

  const failed = fakeHeapProfiler([json.slice(0, 40)], new Error("target closed"))
  await assert.rejects(takeHeapSnapshotSummary(failed), /target closed/u)
  assert.equal(failed.listeners.size, 0)

  await assert.rejects(
    takeHeapSnapshotSummary(fakeHeapProfiler([json.slice(0, 40)])),
    /ended before its nodes array closed/u
  )
})

test("a retained-heap snapshot is retaken when API traffic overlaps it", async (t) => {
  const statements = topLevelStatements(heapPlateau, "heap-plateau.ts")
  const javascript = ts.transpileModule(
    ["inFlightApiRequests", "trackInFlightApiRequests", "settleHeapSummary"]
      .map((name) => statements.get(name))
      .join("\n"),
    { compilerOptions: { target: ts.ScriptTarget.ES2022 } }
  ).outputText
  for (const phase of ["before", "during"]) {
    await t.test(phase, async () => {
      const listeners = new Map()
      const request = { url: () => "https://stand.invalid/api/v1/chats" }
      const page = {
        on(event, callback) {
          listeners.set(event, callback)
        },
        emit(event) {
          listeners.get(event)(request)
        },
      }
      let snapshots = 0
      const takeHeapSnapshotSummary = async () => {
        snapshots += 1
        if (phase === "during" && snapshots === 1) page.emit("request")
        return { nodeCount: snapshots, selfSizeByNodeType: { object: snapshots } }
      }
      let misses = 0
      const expect = {
        poll(callback) {
          return {
            async toBe(expected) {
              for (let attempt = 0; attempt < 5; attempt += 1) {
                if ((await callback()) === expected) return
                misses += 1
                page.emit("requestfinished")
              }
              throw new Error("snapshot did not settle")
            },
          }
        },
      }
      const helpers = runInNewContext(
        `${javascript}\n({ trackInFlightApiRequests, settleHeapSummary })`,
        { expect, takeHeapSnapshotSummary, URL }
      )
      await assert.rejects(helpers.settleHeapSummary(page, {}), /tracking must start/u)
      helpers.trackInFlightApiRequests(page)
      if (phase === "before") page.emit("request")
      const summary = await helpers.settleHeapSummary(page, {})
      assert.equal(misses, 1)
      assert.equal(snapshots, phase === "before" ? 1 : 2)
      assert.deepEqual({ ...summary.selfSizeByNodeType }, { object: snapshots })
    })
  }
})

test("the counter growth windows accept noise and reject per-cycle growth", async () => {
  const { counterGrowthWindows } = await import(heapPlateauUrl.href)
  const flat = Array.from({ length: 20 }, (_, cycle) => 10_000_000 + (cycle % 2) * 4096)
  const noisyListeners = [120, 121, 120, 122, 120, 121, 120, 121, 122, 120]
  const noisy = counterGrowthWindows([...noisyListeners, ...noisyListeners])
  assert.ok(noisy.lateMin <= noisy.earlyMax)
  const leakingListeners = counterGrowthWindows(
    Array.from({ length: 20 }, (_, cycle) => 120 + cycle)
  )
  assert.deepEqual(leakingListeners, { earlyMax: 124, lateMin: 135 })
  assert.ok(leakingListeners.lateMin > leakingListeners.earlyMax)

  assert.throws(() => counterGrowthWindows([1, 2, 3]), /two disjoint windows/u)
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
  // Every visit loads the map with the page; its placeholder is only a loading state.
  assert.match(mapFeature, /data-testid="map-loading-placeholder"/u)
  assert.doesNotMatch(mapFeature, /map-activation-placeholder|setMapReady/u)
  assert.match(mapResources, /export function waitForMapResources\(page: Page\)/u)
  assert.match(
    mapResources,
    /await mapResources\s+const canvas = page\.locator\("\.maplibregl-canvas"\)/u
  )
})

test("messenger and map cycles use real SPA navigation and the shared heap helper", async () => {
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
    /const mapResources = waitForMapResources\(page\)\s+await page\.goBack\(\)[\s\S]*?await waitForLiveMap\(page, pendingMapRequests, mapResources\)[\s\S]*?await page\.goForward\(\)/u
  )
  assert.match(spec, /await expect\(canvas\)\.toHaveCount\(0\)/u)
  assert.match(
    spec,
    /for \(let cycle = 0; cycle < MEASURED_CYCLES; cycle \+= 1\) \{\s*await openAndClose\(\)\s*snapshots\.push\(await settleStableCounters\(page, cdp\)\)\s*if \(RETAINED_HEAP_SNAPSHOT_CYCLES\.includes\(cycle\)\) \{\s*retainedHeap\.push\(await settleHeapSummary\(page, cdp\)\)\s*\}\s*\}/u
  )
  assert.match(
    spec,
    /__ueDeferredGlobalOverlaysReady === true\s*\)\s*await settleStableCounters\(page, cdp\)/u
  )
  const specStatements = topLevelStatements(spec, "messenger-map-memory.live.spec.ts")
  const settleStableSource = specStatements.get("settleStableCounters")
  assert.ok(settleStableSource, "settleStableCounters is declared at the top level")
  const settleStableFile = ts.createSourceFile(
    "settle-stable-counters.ts",
    settleStableSource,
    ts.ScriptTarget.Latest,
    true
  )
  const pollCalls = []
  const visitPollCalls = (node) => {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === "toBe" &&
      node.arguments.length === 1 &&
      node.arguments[0].kind === ts.SyntaxKind.TrueKeyword &&
      ts.isCallExpression(node.expression.expression) &&
      ts.isPropertyAccessExpression(node.expression.expression.expression) &&
      node.expression.expression.expression.name.text === "poll" &&
      ts.isIdentifier(node.expression.expression.expression.expression) &&
      node.expression.expression.expression.expression.text === "expect"
    ) {
      pollCalls.push(node.expression.expression)
    }
    ts.forEachChild(node, visitPollCalls)
  }
  visitPollCalls(settleStableFile)
  assert.equal(pollCalls.length, 1, "settleStableCounters uses expect.poll(...).toBe(true)")
  assert.equal(
    pollCalls[0].arguments.length,
    1,
    "settleStableCounters calls expect.poll without a custom timeout option"
  )
  assert.match(
    pollCalls[0].arguments[0].getText(settleStableFile),
    /await settleViewerCleanup\(page, cdp\)/u
  )
  const {
    HEAP_PLATEAU_TOLERANCE_BYTES,
    MEASURED_CYCLES,
    RETAINED_HEAP_SNAPSHOT_CYCLES,
    WARM_UP_CYCLES,
  } = await import(heapPlateauUrl.href)
  assert.equal(WARM_UP_CYCLES, 1)
  assert.equal(MEASURED_CYCLES, 20)
  assert.deepEqual(RETAINED_HEAP_SNAPSHOT_CYCLES, [4, 19])
  assert.equal(HEAP_PLATEAU_TOLERANCE_BYTES, 512 * 1024)
  assert.equal(
    initializer(spec, "messenger-map-memory.live.spec.ts", "MEMORY_CYCLE_TEST_TIMEOUT_MS"),
    "180_000"
  )
  assert.match(
    spec,
    /const \{ earlyRetainedBytes, lateRetainedBytes \} = retainedHeapPlateau\(retainedHeap\)\s*expect\(lateRetainedBytes, surface \+ " retained heap plateau"\)\.toBeLessThanOrEqual\(\s*earlyRetainedBytes \+ HEAP_PLATEAU_TOLERANCE_BYTES\s*\)/u
  )
  assert.doesNotMatch(spec, /HeapMean|jsHeapUsedBytes/u)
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

test("memory counters are re-read after warm-up and each cycle until two consecutive readings agree", async (t) => {
  const { MEASURED_CYCLES, RETAINED_HEAP_SNAPSHOT_CYCLES, WARM_UP_CYCLES } = await import(
    heapPlateauUrl.href
  )
  const statements = topLevelStatements(spec, "messenger-map-memory.live.spec.ts")
  assert.ok(statements.has("settleStableCounters"), "settleStableCounters exists in the spec")
  assert.ok(statements.has("measureOpenCloseCycles"), "measureOpenCloseCycles exists in the spec")
  const javascript = ts.transpileModule(
    [statements.get("settleStableCounters"), statements.get("measureOpenCloseCycles")].join("\n"),
    { compilerOptions: { target: ts.ScriptTarget.ES2022 } }
  ).outputText

  const counterSnapshot = (documents, nodes, jsEventListeners) => ({
    domCounters: { documents, nodes, jsEventListeners },
  })
  const loadHelpers = ({
    readings,
    maxPollAttempts = 10,
    invokePoll = true,
    pollError = new Error("counters did not settle"),
    onHeap,
    events,
  }) => {
    let readingIndex = 0
    let cleanupCalls = 0
    const expect = {
      poll(callback, ...rest) {
        assert.equal(rest.length, 0, "expect.poll is called without a custom timeout option")
        return {
          async toBe(expected) {
            assert.equal(expected, true)
            if (!invokePoll) return
            for (let attempt = 0; attempt < maxPollAttempts; attempt += 1) {
              if ((await callback()) === expected) return
            }
            throw pollError
          },
        }
      },
    }
    const settleViewerCleanup = async () => {
      cleanupCalls += 1
      const index = Math.min(readingIndex, readings.length - 1)
      readingIndex += 1
      const reading = readings[index]
      if (events) {
        const { documents, nodes, jsEventListeners } = reading.domCounters
        events.push(`cleanup:${documents}/${nodes}/${jsEventListeners}`)
      }
      return reading
    }
    const settleHeapSummary = async () => {
      if (onHeap) return onHeap()
      return { nodeCount: 1, selfSizeByNodeType: { object: 1 } }
    }
    const windowState = { __ueDeferredGlobalOverlaysReady: false }
    const helpers = runInNewContext(
      `${javascript}\n({ settleStableCounters, measureOpenCloseCycles })`,
      {
        expect,
        settleViewerCleanup,
        settleHeapSummary,
        WARM_UP_CYCLES,
        MEASURED_CYCLES,
        RETAINED_HEAP_SNAPSHOT_CYCLES,
        window: windowState,
      }
    )
    return {
      ...helpers,
      windowState,
      getCleanupCalls: () => cleanupCalls,
    }
  }

  await t.test("returns immediately when two consecutive readings agree", async () => {
    const settledReading = counterSnapshot(2, 788, 458)
    const helpers = loadHelpers({ readings: [settledReading, settledReading] })
    const result = await helpers.settleStableCounters({}, {})
    assert.equal(helpers.getCleanupCalls(), 2)
    assert.deepEqual({ ...result.domCounters }, { documents: 2, nodes: 788, jsEventListeners: 458 })
  })

  for (const [label, spike] of [
    ["jsEventListeners", counterSnapshot(2, 788, 470)],
    ["documents", counterSnapshot(3, 788, 458)],
    ["nodes", counterSnapshot(2, 800, 458)],
  ]) {
    await t.test(
      `re-reads after transient ${label} drift until consecutive readings agree`,
      async () => {
        const settledReading = counterSnapshot(2, 788, 458)
        const helpers = loadHelpers({ readings: [spike, settledReading, settledReading] })
        const result = await helpers.settleStableCounters({}, {})
        assert.equal(helpers.getCleanupCalls(), 3)
        assert.deepEqual(
          { ...result.domCounters },
          { documents: 2, nodes: 788, jsEventListeners: 458 }
        )
      }
    )
  }

  await t.test("propagates poll failure when counters keep changing", async () => {
    const drifting = Array.from({ length: 5 }, (_, index) => counterSnapshot(2, 788, 458 + index))
    const helpers = loadHelpers({
      readings: drifting,
      maxPollAttempts: 4,
      pollError: new Error("poll timed out"),
    })
    await assert.rejects(() => helpers.settleStableCounters({}, {}), /poll timed out/u)
    assert.ok(helpers.getCleanupCalls() >= 4)
  })

  await t.test("throws when expect.poll resolves without invoking its callback", async () => {
    const settledReading = counterSnapshot(2, 788, 458)
    const helpers = loadHelpers({ readings: [settledReading], invokePoll: false })
    await assert.rejects(() => helpers.settleStableCounters({}, {}), /No stable memory counters/u)
  })

  await t.test(
    "measureOpenCloseCycles settles warm-up and each cycle before recording",
    async () => {
      const warmUpReadings = [
        counterSnapshot(2, 800, 470),
        counterSnapshot(2, 788, 458),
        counterSnapshot(2, 788, 458),
      ]
      const spikedCycles = new Set([0, 4, 19])
      const expectedListeners = Array.from({ length: MEASURED_CYCLES }, (_, cycle) => 450 + cycle)
      const measuredReadings = expectedListeners.flatMap((listeners, cycle) => {
        const settled = counterSnapshot(2, 788, listeners)
        return spikedCycles.has(cycle)
          ? [counterSnapshot(2, 788, listeners + 20), settled, settled]
          : [settled, settled]
      })
      const events = []
      const heapCycles = []
      let openCloseCount = 0
      const helpers = loadHelpers({
        readings: [...warmUpReadings, ...measuredReadings],
        events,
        onHeap: () => {
          const cycle = openCloseCount - WARM_UP_CYCLES - 1
          heapCycles.push(cycle)
          events.push(`heap:${cycle}`)
          return { nodeCount: cycle + 1, selfSizeByNodeType: { object: cycle + 1 } }
        },
      })
      const page = {
        async waitForFunction(predicate) {
          assert.equal(predicate(), false)
          helpers.windowState.__ueDeferredGlobalOverlaysReady = true
          assert.equal(predicate(), true)
          events.push("overlays-ready")
        },
      }
      const measured = await helpers.measureOpenCloseCycles(page, {}, async () => {
        openCloseCount += 1
        events.push(`cycle:${openCloseCount}`)
      })
      assert.equal(openCloseCount, WARM_UP_CYCLES + MEASURED_CYCLES)
      assert.equal(helpers.getCleanupCalls(), warmUpReadings.length + measuredReadings.length)
      assert.deepEqual(events.slice(0, 6), [
        "cycle:1",
        "overlays-ready",
        "cleanup:2/800/470",
        "cleanup:2/788/458",
        "cleanup:2/788/458",
        "cycle:2",
      ])
      assert.equal(measured.snapshots.length, MEASURED_CYCLES)
      assert.deepEqual(
        [...measured.snapshots.map((snapshot) => snapshot.domCounters.jsEventListeners)],
        expectedListeners
      )
      assert.deepEqual(heapCycles, [4, 19])
      assert.deepEqual([...measured.retainedHeap.map((entry) => entry.nodeCount)], [5, 20])
      const heap4Index = events.indexOf("heap:4")
      assert.equal(events[heap4Index - 1], "cleanup:2/788/454")
      assert.equal(events[heap4Index + 1], "cycle:7")
      assert.equal(events.at(-2), "cleanup:2/788/469")
      assert.equal(events.at(-1), "heap:19")
    }
  )
})
