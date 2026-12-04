import { expect, type CDPSession, type Page, type Request } from "@playwright/test"

// Shared by the messenger, map and story-viewer open-close memory acceptance. The cycle
// counts, the tolerance and the page-bound snapshot helpers are copied verbatim in
// story-viewer-memory.live.spec.ts, which imports the retained-heap rule below;
// messenger-map-memory.contract.test.mjs fails on drift.
export const WARM_UP_CYCLES = 1
export const MEASURED_CYCLES = 20
export const HEAP_PLATEAU_TOLERANCE_BYTES = 512 * 1024
// The heap plateau and the counter growth compare the first and the last five measured cycles.
export const HEAP_PLATEAU_WINDOW = 5
// One retained-heap snapshot closes each window: after measured cycles 5 and 20.
export const RETAINED_HEAP_SNAPSHOT_CYCLES: readonly number[] = [
  HEAP_PLATEAU_WINDOW - 1,
  MEASURED_CYCLES - 1,
]

export type DOMCounters = {
  documents: number
  nodes: number
  jsEventListeners: number
}

export type MemorySnapshot = {
  domCounters: DOMCounters
  jsHeapUsedBytes: number
}

/** Self sizes of one V8 heap snapshot, summed per snapshot node type. */
export type HeapSnapshotSummary = {
  nodeCount: number
  selfSizeByNodeType: Readonly<Record<string, number>>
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

// Like the counters, a retained-heap snapshot counts only if no API request was in flight
// or started while V8 wrote it.
export async function settleHeapSummary(page: Page, cdp: CDPSession): Promise<HeapSnapshotSummary> {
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

/**
 * Snapshot node types left out of the retained heap. V8's heap snapshot generator gives
 * the type "code" to compiled code and to the data that exists only to run or tier up
 * code. In this app that is machine code (InstructionStream, Code, CodeWrapper),
 * bytecode (BytecodeArray, BytecodeWrapper, "(constant pool)"), the trusted arrays
 * attached to code (source positions, deoptimization data), SharedFunctionInfo,
 * ScopeInfo and "(context local names)", feedback (FeedbackVector, FeedbackCell,
 * FeedbackMetadata, ClosureFeedbackCellArray, AllocationSite), inline-cache load and
 * store handlers, literal boilerplates ("(constant elements)" included), uncompiled and
 * preparse data, compiled RegExp data, and Script with its line ends. DevTools reports
 * the same set as "Code". Repeating one navigation keeps optimizing more of the app's
 * functions, so this set grows for many cycles while the page retains nothing new.
 *
 * Every other type stays in the sum: JS objects and DOM wrappers ("object"), closures,
 * arrays, strings, numbers, symbols, bigints, regexps, hidden classes ("object shape"),
 * engine internals ("hidden") and Blink objects, detached DOM nodes included ("native").
 */
export const COMPILED_CODE_NODE_TYPES: ReadonlySet<string> = new Set(["code"])

/** Bytes the page retains, without V8 compiled code (see COMPILED_CODE_NODE_TYPES). */
export function retainedBytesWithoutCompiledCode(summary: HeapSnapshotSummary): number {
  let retainedBytes = 0
  for (const [nodeType, bytes] of Object.entries(summary.selfSizeByNodeType)) {
    if (!COMPILED_CODE_NODE_TYPES.has(nodeType)) retainedBytes += bytes
  }
  return retainedBytes
}

/** The plateau rule: the snapshot closing the last window against the one closing the first. */
export function retainedHeapPlateau(summaries: readonly HeapSnapshotSummary[]): {
  earlyRetainedBytes: number
  lateRetainedBytes: number
} {
  const [early, late] = summaries
  if (
    summaries.length !== RETAINED_HEAP_SNAPSHOT_CYCLES.length ||
    early === undefined ||
    late === undefined
  ) {
    throw new Error("a retained-heap plateau needs one snapshot closing each window")
  }
  return {
    earlyRetainedBytes: retainedBytesWithoutCompiledCode(early),
    lateRetainedBytes: retainedBytesWithoutCompiledCode(late),
  }
}

/** Take a V8 heap snapshot over CDP and summarize it while its chunks stream in. */
export async function takeHeapSnapshotSummary(cdp: CDPSession): Promise<HeapSnapshotSummary> {
  const summarizer = createHeapSnapshotSummarizer()
  let chunkError: unknown
  const onChunk = ({ chunk }: { chunk: string }) => {
    if (chunkError !== undefined) return
    try {
      summarizer.write(chunk)
    } catch (error) {
      chunkError = error
    }
  }
  cdp.on("HeapProfiler.addHeapSnapshotChunk", onChunk)
  try {
    await cdp.send("HeapProfiler.takeHeapSnapshot", {
      reportProgress: false,
      captureNumericValue: false,
    })
  } finally {
    cdp.off("HeapProfiler.addHeapSnapshotChunk", onChunk)
  }
  if (chunkError !== undefined) throw chunkError
  return summarizer.finish()
}

const NODES_ARRAY_OPENING = '"nodes":['
// The header before the nodes array holds only the snapshot meta and counts (about 2 KiB).
const MAX_SNAPSHOT_HEADER_CHARS = 64 * 1024
const MALFORMED_NODES = "the heap snapshot nodes array is malformed"

type SnapshotLayout = {
  nodeFieldCount: number
  typeField: number
  selfSizeField: number
  nodeTypes: readonly string[]
  nodeCount: number | undefined
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string")
}

function parseSnapshotLayout(header: string): SnapshotLayout {
  // The serializer writes `{"snapshot":{...},` and then the nodes array.
  const parsed = JSON.parse(header.replace(/,\s*$/u, "") + "}") as {
    snapshot?: {
      meta?: { node_fields?: unknown; node_types?: unknown }
      node_count?: unknown
    }
  }
  const fields = parsed.snapshot?.meta?.node_fields
  const types = parsed.snapshot?.meta?.node_types
  const nodeTypes = Array.isArray(types) ? (types[0] as unknown) : undefined
  if (!isStringArray(fields) || !isStringArray(nodeTypes)) {
    throw new Error("the heap snapshot header has no node layout")
  }
  const typeField = fields.indexOf("type")
  const selfSizeField = fields.indexOf("self_size")
  if (typeField < 0 || selfSizeField < 0) {
    throw new Error("the heap snapshot nodes have no type or self size")
  }
  const nodeCount = parsed.snapshot?.node_count
  return {
    nodeFieldCount: fields.length,
    typeField,
    selfSizeField,
    nodeTypes,
    nodeCount: typeof nodeCount === "number" ? nodeCount : undefined,
  }
}

/**
 * Streams the JSON of a V8 heap snapshot into per-type self sizes. Only the short header
 * and the number being read are buffered, so memory stays bounded whatever the heap size;
 * edges, strings and everything after the nodes array are skipped.
 */
export function createHeapSnapshotSummarizer(): {
  write(chunk: string): void
  finish(): HeapSnapshotSummary
} {
  let phase: "header" | "nodes" | "done" = "header"
  let header = ""
  let layout: SnapshotLayout | undefined
  let value = 0
  let hasDigits = false
  let awaitingSeparator = false
  let field = 0
  let nodeType = 0
  let nodeSelfSize = 0
  let nodeCount = 0
  const sizeByTypeIndex = new Map<number, number>()

  const completeValue = (nodeLayout: SnapshotLayout) => {
    if (field === nodeLayout.typeField) nodeType = value
    if (field === nodeLayout.selfSizeField) nodeSelfSize = value
    value = 0
    hasDigits = false
    awaitingSeparator = true
    field += 1
    if (field === nodeLayout.nodeFieldCount) {
      if (nodeType >= nodeLayout.nodeTypes.length) {
        throw new Error("a heap snapshot node has an unknown type")
      }
      sizeByTypeIndex.set(nodeType, (sizeByTypeIndex.get(nodeType) ?? 0) + nodeSelfSize)
      nodeCount += 1
      field = 0
    }
  }

  const readNodes = (nodeLayout: SnapshotLayout, text: string) => {
    for (let index = 0; index < text.length; index += 1) {
      const code = text.charCodeAt(index)
      if (code >= 0x30 && code <= 0x39) {
        if (awaitingSeparator) throw new Error(MALFORMED_NODES)
        value = value * 10 + (code - 0x30)
        hasDigits = true
      } else if (code === 0x2c) {
        if (hasDigits) completeValue(nodeLayout)
        if (!awaitingSeparator) throw new Error(MALFORMED_NODES)
        awaitingSeparator = false
      } else if (code === 0x5d) {
        if (hasDigits) completeValue(nodeLayout)
        if ((nodeCount > 0 || field > 0) && !awaitingSeparator) throw new Error(MALFORMED_NODES)
        if (field !== 0) throw new Error("the heap snapshot ends inside a node")
        phase = "done"
        return
      } else if (code === 0x20 || code === 0x0a || code === 0x0d || code === 0x09) {
        if (hasDigits) completeValue(nodeLayout)
      } else {
        throw new Error(MALFORMED_NODES)
      }
    }
  }

  return {
    write(chunk: string) {
      if (phase === "done") return
      if (phase === "header") {
        header += chunk
        const opening = header.indexOf(NODES_ARRAY_OPENING)
        if (opening < 0) {
          if (header.length > MAX_SNAPSHOT_HEADER_CHARS) {
            throw new Error("the heap snapshot header is too long")
          }
          return
        }
        layout = parseSnapshotLayout(header.slice(0, opening))
        const rest = header.slice(opening + NODES_ARRAY_OPENING.length)
        header = ""
        phase = "nodes"
        readNodes(layout, rest)
        return
      }
      // The nodes phase always has a layout: the header phase sets it before switching.
      readNodes(layout as SnapshotLayout, chunk)
    },
    finish() {
      if (phase !== "done" || layout === undefined) {
        throw new Error("the heap snapshot ended before its nodes array closed")
      }
      if (layout.nodeCount !== undefined && layout.nodeCount !== nodeCount) {
        throw new Error("the heap snapshot node count does not match its header")
      }
      const selfSizeByNodeType: Record<string, number> = {}
      for (const [typeIndex, bytes] of sizeByTypeIndex) {
        const nodeTypeName = layout.nodeTypes[typeIndex] as string
        selfSizeByNodeType[nodeTypeName] = (selfSizeByNodeType[nodeTypeName] ?? 0) + bytes
      }
      return { nodeCount, selfSizeByNodeType }
    },
  }
}

function requireMeasuredWindow(samples: readonly number[]): void {
  if (samples.length < 2 * HEAP_PLATEAU_WINDOW || !samples.every(Number.isFinite)) {
    throw new Error("a plateau needs two disjoint windows of finite measured samples")
  }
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
