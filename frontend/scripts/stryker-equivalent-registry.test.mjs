import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

import { Instrumenter } from "@stryker-mutator/instrumenter"

import {
  PRESENTATION_IGNORE_REASON,
  PRESENTATION_IGNORER,
  resolveInstrumenterOptions,
} from "./stryker-presentation-ignorer.mjs"
import {
  EQUIVALENT_REGISTRY_FILE,
  MAX_REGISTRY_RECORDS,
  createEquivalentLedger,
  frontendCandidate,
  frontendContext,
  frontendFingerprint,
  frontendPayload,
  loadEquivalentRegistry,
  parseEquivalentRegistryText,
  parseIsoDate,
  parseMutantName,
  utcDay,
  validateEquivalentRegistry,
} from "./stryker-equivalent-registry.mjs"

const inventoryModuleUrl = new URL("./validate-stryker-inventory.mjs", import.meta.url)
const casesUrl = new URL("../../tests/fixtures/mutation_equivalents/cases.json", import.meta.url)
const cases = JSON.parse(await readFile(casesUrl, "utf8"))

// "@x" is a 64-digit fingerprint, {"$repeat": [text, count]} a long string and
// {"$base": name, "set": {...}, "drop": [...]} a record built on a base record.
function expand(value) {
  if (typeof value === "string" && /^@[0-9a-f]$/u.test(value)) return value[1].repeat(64)
  if (Array.isArray(value)) return value.map(expand)
  if (typeof value !== "object" || value === null) return value
  if ("$repeat" in value) return value.$repeat[0].repeat(value.$repeat[1])
  if ("$base" in value) {
    const record = { ...structuredClone(cases.bases[value.$base]), ...expand(value.set ?? {}) }
    for (const key of value.drop ?? []) delete record[key]
    return expand(record)
  }
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, expand(item)]))
}

function frontendRecord(overrides = {}) {
  return { ...expand({ $base: "frontend" }), ...overrides }
}

function registryOf(...records) {
  return { version: 2, equivalent_mutants: records }
}

test("the JavaScript validator returns the shared conformance errors for every case", () => {
  assert.ok(cases.cases.length >= 80)
  const names = new Set(cases.cases.map((item) => item.name))
  assert.equal(names.size, cases.cases.length)
  for (const item of cases.cases) {
    assert.deepEqual(
      validateEquivalentRegistry(expand(item.registry), { today: cases.today }),
      item.errors,
      item.name
    )
  }
})

test("parses mutmut names exactly like the Python validator", () => {
  assert.ok(cases.mutant_names.length >= 20)
  for (const vector of cases.mutant_names) {
    const expected =
      vector.parsed === null
        ? null
        : { module: vector.parsed[0], className: vector.parsed[1], functionName: vector.parsed[2] }
    assert.deepEqual(parseMutantName(vector.name), expected, vector.name)
  }
  assert.equal(parseMutantName(7), null)
})

test("caps the registry at 1000 records, with headroom over the expected candidates", () => {
  // ADR-061: about 570 strong frontend candidates are expected before tests kill
  // some, so the cap leaves room for those and for the backend lane.
  assert.equal(MAX_REGISTRY_RECORDS, 1000)
  assert.ok(MAX_REGISTRY_RECORDS >= 570 * 1.5)
  const records = Array.from({ length: 1001 }, (_, index) =>
    frontendRecord({
      start: { line: index, column: 0 },
      end: { line: index, column: 4 },
      fingerprint: index.toString(16).padStart(64, "0"),
    })
  )
  assert.deepEqual(validateEquivalentRegistry(registryOf(...records), { today: cases.today }), [
    "equivalent_mutants must contain at most 1000 records",
  ])
  assert.deepEqual(
    validateEquivalentRegistry(registryOf(...records.slice(0, 1000)), { today: cases.today }),
    []
  )
})

test("counts real calendar days for the 90 day validity across leap years", () => {
  const tooLong = ["equivalent_mutants[0].expires_on must be at most 90 days after approved_on"]
  for (const [today, approved, expires, expected] of [
    ["2028-03-01", "2028-02-28", "2028-05-28", []],
    ["2028-03-01", "2028-02-28", "2028-05-29", tooLong],
    ["2027-03-01", "2027-02-28", "2027-05-29", []],
    ["2027-03-01", "2027-02-28", "2027-05-30", tooLong],
  ]) {
    const registry = registryOf(frontendRecord({ approved_on: approved, expires_on: expires }))
    assert.deepEqual(validateEquivalentRegistry(registry, { today }), expected, expires)
  }
})

test("parses only real calendar dates", () => {
  assert.equal(parseIsoDate("1970-01-01"), 0)
  assert.equal(parseIsoDate("1970-01-02"), 1)
  assert.equal(parseIsoDate("2028-02-29") - parseIsoDate("2028-02-28"), 1)
  for (const value of [
    "2027-02-29",
    "2026-13-01",
    "2026-00-10",
    "2026-04-31",
    "0000-01-01",
    "26-01-01",
    "2026-1-01",
    "2026-01-01T00:00:00Z",
    20260101,
    null,
  ]) {
    assert.equal(parseIsoDate(value), null, String(value))
  }
  assert.throws(
    () => validateEquivalentRegistry(registryOf(), { today: "yesterday" }),
    /today must be an ISO date/u
  )
})

test("derives the validation day from a UTC timestamp", () => {
  assert.equal(utcDay("2026-12-20T23:59:59.999Z"), "2026-12-20")
  assert.equal(utcDay(new Date("2026-12-21T00:00:00.000Z")), "2026-12-21")
  assert.throws(() => utcDay("not a date"), /not a valid date/u)
  assert.throws(() => utcDay(undefined), /ISO string or a Date/u)
})

test("the committed registry is valid for today and has the supported shape", async () => {
  const registry = await loadEquivalentRegistry()
  assert.deepEqual(validateEquivalentRegistry(registry, { today: utcDay(new Date()) }), [])
  assert.deepEqual(Object.keys(registry), ["version", "equivalent_mutants"])
  assert.equal(registry.version, 2)
})

test("fingerprints match the shared vectors and hash a domain tag plus the payload", () => {
  assert.ok(cases.frontend_vectors.length >= 2)
  for (const vector of cases.frontend_vectors) {
    const fields = { ...vector.identity, source: vector.source }
    assert.equal(frontendPayload(fields), vector.payload, vector.name)
    assert.equal(
      frontendFingerprint(fields),
      createHash("sha256")
        .update(`ue-mutation-equivalent/frontend/v2\n${vector.payload}`, "utf8")
        .digest("hex"),
      vector.name
    )
  }
})

test("a fingerprint changes with every identity field and the mutated lines only", () => {
  const [{ identity, source }] = cases.frontend_vectors
  const base = frontendFingerprint({ ...identity, source })
  for (const changes of [
    { path: "frontend/src/utils/other.ts" },
    { mutator: "BooleanLiteral" },
    { replacement: "false" },
    { start: { line: 2, column: 10 } },
    { end: { line: 2, column: 14 } },
  ]) {
    assert.notEqual(frontendFingerprint({ ...identity, ...changes, source }), base)
  }
  assert.notEqual(
    frontendFingerprint({ ...identity, source: source.replace("1 : 2", "1 : 3") }),
    base
  )
  assert.equal(
    frontendFingerprint({ ...identity, source: source.replace("pick(flag", "pick(other") }),
    base
  )
  assert.equal(frontendFingerprint({ ...identity, source: source.replaceAll("\n", "\r\n") }), base)
  assert.throws(
    () => frontendFingerprint({ ...identity, end: { line: 99, column: 0 }, source }),
    /outside the source file/u
  )
})

test("reads registry texts exactly like the Python loader", () => {
  assert.ok(cases.registry_texts.length >= 40)
  for (const vector of cases.registry_texts) {
    if ("error" in vector) {
      assert.throws(
        () => parseEquivalentRegistryText(vector.text),
        (error) => error instanceof Error && error.message.includes(vector.error),
        vector.name
      )
    } else {
      assert.deepEqual(parseEquivalentRegistryText(vector.text), vector.parsed, vector.name)
    }
  }
})

test("a parsed registry keeps a __proto__ key as an own key and normalises -0", () => {
  const parsed = parseEquivalentRegistryText('{"__proto__": {"x": 1}, "line": -0}')
  assert.deepEqual(Object.keys(parsed), ["__proto__", "line"])
  assert.equal(Object.getPrototypeOf(parsed), Object.prototype)
  assert.ok(Object.is(parsed.line, 0))
})

test("reports a nested duplicate key before an outer one, like Python", () => {
  assert.throws(
    () => parseEquivalentRegistryText('{"a": 1, "a": {"b": 1, "b": 2}}'),
    /duplicate JSON key: b/u
  )
  assert.throws(() => parseEquivalentRegistryText("[".repeat(500)), /nesting exceeds/u)
})

test("the loader of the committed file is the strict one", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "equivalent-registry-"))
  try {
    await mkdir(path.join(root, "quality"))
    const file = path.join(root, EQUIVALENT_REGISTRY_FILE)
    await writeFile(file, '{"version": 2, "version": 2, "equivalent_mutants": []}')
    await assert.rejects(loadEquivalentRegistry(root), /duplicate JSON key: version/u)
    await writeFile(file, '{"version": 2.0, "equivalent_mutants": []}')
    await assert.rejects(loadEquivalentRegistry(root), /numbers must be integers: 2\.0/u)
    await writeFile(file, '{"version": 2, "equivalent_mutants": []}')
    assert.deepEqual(await loadEquivalentRegistry(root), { version: 2, equivalent_mutants: [] })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("reads the lines of a mutated node exactly like the Python validator", () => {
  assert.ok(cases.frontend_contexts.length >= 15)
  for (const vector of cases.frontend_contexts) {
    if ("error" in vector) {
      assert.throws(
        () => frontendContext(vector.source, vector.start_line, vector.end_line),
        new RegExp(vector.error, "u"),
        vector.name
      )
    } else {
      assert.equal(
        frontendContext(vector.source, vector.start_line, vector.end_line),
        vector.context,
        vector.name
      )
    }
  }
})

test("a lone CR or a separator in the lines changes the fingerprint, CRLF does not", () => {
  const identity = {
    ...cases.frontend_vectors[0].identity,
    start: { line: 0, column: 0 },
    end: { line: 1, column: 3 },
  }
  const plain = frontendFingerprint({ ...identity, source: "a\nb\nc" })
  assert.notEqual(frontendFingerprint({ ...identity, source: "a\rb\nc" }), plain)
  assert.notEqual(frontendFingerprint({ ...identity, source: "a\u2028b\nc" }), plain)
  assert.equal(frontendFingerprint({ ...identity, source: "a\r\nb\nc" }), plain)
})

const quietLogger = {
  debug() {},
  info() {},
  isDebugEnabled() {
    return false
  },
}

// The very parser behind the inventory decides which line a mutant is on. Four
// statements, each with a mutable binary expression, joined by every terminator
// Babel knows (and by characters it does not treat as one).
const lineModelStatements = [
  "export const a = 1 + 1",
  "export const b = a * 2",
  "export const c = b - 3",
  "export const d = c / 4",
]
const lineModelSeparators = [
  ["LF", ["\n", "\n", "\n"]],
  ["CRLF", ["\r\n", "\r\n", "\r\n"]],
  ["lone CR", ["\r", "\r", "\r"]],
  ["U+2028", ["\u2028", "\u2028", "\u2028"]],
  ["U+2029", ["\u2029", "\u2029", "\u2029"]],
  ["every kind at once", ["\r\n", "\r", "\u2028"]],
  ["CR then CRLF are two breaks", ["\r", "\r\n", "\n"]],
]

async function strykerLines(source) {
  const result = await new Instrumenter(quietLogger).instrument(
    [{ name: "src/sample.ts", content: source, mutate: true }],
    resolveInstrumenterOptions()
  )
  return result.mutants.map((mutant) => ({
    startLine: mutant.location.start.line,
    endLine: mutant.location.end.line,
    text: frontendContext(source, mutant.location.start.line, mutant.location.end.line).slice(
      mutant.location.start.column,
      mutant.location.start.column + (mutant.location.end.column - mutant.location.start.column)
    ),
    mutator: mutant.mutatorName,
  }))
}

test("counts lines the way Stryker's own parser does, whatever the terminator", async () => {
  const expected = ["1 + 1", "a * 2", "b - 3", "c / 4"]
  for (const [name, separators] of lineModelSeparators) {
    const source = lineModelStatements
      .map((statement, index) => statement + (separators[index] ?? ""))
      .join("")
    const mutants = await strykerLines(source)
    const binary = mutants.filter((mutant) => mutant.mutator === "ArithmeticOperator")
    assert.equal(binary.length, expected.length, name)
    for (const [index, mutant] of binary.entries()) {
      // Statement `index` is the `index`-th line for Stryker, so the mutated
      // expression is found on exactly that line of the model.
      assert.equal(mutant.startLine, index, `${name}: line of mutant ${index}`)
      assert.equal(mutant.endLine, index, `${name}: end line of mutant ${index}`)
      assert.equal(
        mutant.text,
        expected[index],
        `${name}: the text at the Stryker location of mutant ${index}`
      )
    }
  }
})

test("characters that are not line terminators stay on their line for Stryker too", async () => {
  const source =
    "export const a = 1 + 1;\u000bexport const b = a * 2;\u000cexport const c = b - 3\n" +
    "export const d = c / 4"
  const binary = (await strykerLines(source)).filter(
    (mutant) => mutant.mutator === "ArithmeticOperator"
  )
  assert.deepEqual(
    binary.map((mutant) => [mutant.startLine, mutant.text]),
    [
      [0, "1 + 1"],
      [0, "a * 2"],
      [0, "b - 3"],
      [1, "c / 4"],
    ]
  )
})

test("a multi-line mutated node spans the lines Stryker reports for every terminator", async () => {
  for (const terminator of ["\n", "\r\n", "\r", "\u2028", "\u2029"]) {
    const source = [
      "export const f = (flag: boolean) => {",
      "  return flag",
      "    ? 1",
      "    : 2",
      "}",
    ].join(terminator)
    const mutants = await new Instrumenter(quietLogger).instrument(
      [{ name: "src/sample.ts", content: source, mutate: true }],
      resolveInstrumenterOptions()
    )
    const spans = mutants.mutants
      .filter((mutant) => mutant.location.end.line > mutant.location.start.line)
      .map((mutant) =>
        frontendContext(source, mutant.location.start.line, mutant.location.end.line)
      )
    assert.ok(spans.length > 0, JSON.stringify(terminator))
    for (const context of spans) {
      assert.ok(context.includes("flag"), JSON.stringify(terminator))
    }
  }
})

// ---------------------------------------------------------------------------
// The inventory gate
// ---------------------------------------------------------------------------

const expectedPatterns = ["src/**/*.{ts,tsx}", "!src/**/__tests__/**/*", "!src/**/*.d.ts"]
const checkerConfig = {
  checkers: ["typescript"],
  tsconfigFile: "tsconfig.json",
  typescriptChecker: {
    prioritizePerformanceOverAccuracy: false,
    experimentalNativePreview: false,
  },
}
const toolchain = {
  typescriptChecker: {
    packageName: "@stryker-mutator/typescript-checker",
    pluginName: "typescript",
    dependencySpec: "10.1.1",
    packageVersion: "10.1.1",
    lockVersion: "10.1.1",
    lockIntegrity: `sha512-${createHash("sha512").update("typescript-checker").digest("base64").slice(0, 86)}==`,
  },
  typescript: {
    dependencySpec: "npm:@typescript/typescript6@^6.0.2",
    packageName: "@typescript/typescript6",
    packageVersion: "6.0.2",
    lockVersion: "6.0.2",
    runtimeVersion: "6.0.3",
  },
}
const sources = {
  "src/a.ts": "export const a = true\nexport const b = a === true\n",
  "src/b.ts": "export const c = 1\n",
}
const killed = {
  id: "1",
  mutatorName: "BooleanLiteral",
  replacement: "false",
  location: { start: { line: 0, column: 17 }, end: { line: 0, column: 21 } },
  status: "Killed",
}
const survivor = {
  id: "2",
  mutatorName: "EqualityOperator",
  replacement: "!==",
  location: { start: { line: 1, column: 17 }, end: { line: 1, column: 25 } },
  status: "Survived",
}
const today = "2026-12-20"

function inventoryArguments({ mutants, files = ["src/a.ts"], registry, overrides = {} }) {
  const byFile = new Map(
    files.map((file) => [
      file,
      file === "src/a.ts" ? (mutants ?? [killed, survivor]) : [{ ...killed, id: "10" }],
    ])
  )
  return {
    sourceFiles: files,
    sourceByFile: new Map(files.map((file) => [file, sources[file]])),
    expectedPatterns,
    toolchain,
    preflightByFile: new Map(
      files.map((file) => [
        file,
        {
          sourceSha256: createHash("sha256").update(sources[file]).digest("hex"),
          mutants: byFile.get(file),
        },
      ])
    ),
    report: {
      schemaVersion: "1.0",
      config: {
        mutate: expectedPatterns,
        ...checkerConfig,
        coverageAnalysis: "perTest",
        incremental: false,
        mutator: { plugins: null, excludedMutations: [] },
        ignorers: [PRESENTATION_IGNORER],
      },
      files: Object.fromEntries(
        files.map((file) => [file, { source: sources[file], mutants: byFile.get(file) }])
      ),
    },
    equivalentRegistry: registry,
    today,
    ...overrides,
  }
}

function recordFor(mutant, overrides = {}, file = "src/a.ts") {
  const candidate = frontendCandidate({ file, mutant, source: sources[file] })
  return {
    ...candidate,
    reason: "The comparison is overwritten before it is read, so both operators behave alike.",
    evidence: "docs/adr/ADR-061-per-mutant-equivalent-registry.md",
    approved_by: "claude-orchestrator",
    approved_on: "2026-12-19",
    expires_on: "2027-03-01",
    ...overrides,
  }
}

async function buildInventory(options) {
  const { buildMutationInventory } = await import(inventoryModuleUrl)
  return buildMutationInventory(inventoryArguments(options))
}

test("rejects a surviving mutant when the registry is empty or absent", async () => {
  for (const registry of [undefined, registryOf()]) {
    await assert.rejects(
      buildInventory({ registry }),
      /Stryker mutant 2 has unacceptable status Survived: no unexpired equivalent-registry record matches it/u
    )
  }
})

test("tells the approver what a record for the surviving mutant would name", async () => {
  await assert.rejects(buildInventory({ registry: undefined }), (error) => {
    const candidate = frontendCandidate({
      file: "src/a.ts",
      mutant: survivor,
      source: sources["src/a.ts"],
    })
    assert.ok(error.message.endsWith(JSON.stringify(candidate)))
    assert.match(candidate.fingerprint, /^[0-9a-f]{64}$/u)
    return true
  })
})

test("accepts a surviving mutant through an exactly matching record and excludes it from the score", async () => {
  const inventory = await buildInventory({ registry: registryOf(recordFor(survivor)) })
  assert.deepEqual(inventory.summary, {
    denominatorFiles: 1,
    mutatedFiles: 1,
    zeroMutantFiles: 0,
    totalMutants: 2,
    killedMutants: 1,
    nonViableMutants: 0,
    ignoredMutants: 0,
    equivalentMutants: 1,
    viableMutantScore: 100,
  })
})

test("accepts a NoCoverage mutant only through a NoCoverage record", async () => {
  const uncovered = { ...survivor, status: "NoCoverage" }
  const accepted = await buildInventory({
    mutants: [killed, uncovered],
    registry: registryOf(recordFor(uncovered)),
  })
  assert.equal(accepted.summary.equivalentMutants, 1)
  await assert.rejects(
    buildInventory({
      mutants: [killed, uncovered],
      registry: registryOf(recordFor(survivor)),
    }),
    /Stryker mutant 2 has unacceptable status NoCoverage: its equivalent-registry record is for status Survived/u
  )
})

test("rejects a record whose mutant moved or changed", async () => {
  const record = recordFor(survivor)
  for (const [name, changes] of [
    ["mutator", { mutatorName: "ConditionalExpression" }],
    ["replacement", { replacement: "===" }],
    ["start column", { location: { ...survivor.location, start: { line: 1, column: 18 } } }],
    ["end column", { location: { ...survivor.location, end: { line: 1, column: 24 } } }],
    ["start line", { location: { start: { line: 0, column: 17 }, end: { line: 1, column: 25 } } }],
  ]) {
    const moved = { ...survivor, ...changes }
    await assert.rejects(
      buildInventory({ mutants: [killed, moved], registry: registryOf(record) }),
      /Stryker mutant 2 has unacceptable status Survived: no unexpired equivalent-registry record matches it/u,
      name
    )
  }
})

test("rejects a record whose surrounding code changed (fingerprint mismatch)", async () => {
  const stale = recordFor(survivor, { fingerprint: "c".repeat(64) })
  await assert.rejects(
    buildInventory({ registry: registryOf(stale) }),
    /Stryker mutant 2 has unacceptable status Survived: the fingerprint of its equivalent-registry record differs/u
  )
})

test("an expired record fails the whole gate", async () => {
  const expired = recordFor(survivor, { approved_on: "2026-10-01", expires_on: "2026-12-20" })
  await assert.rejects(
    buildInventory({ registry: registryOf(expired) }),
    /Equivalent-mutant registry is invalid:\nequivalent_mutants\[0\]\.expires_on must be after validation day/u
  )
  const valid = await buildInventory({
    registry: registryOf(expired),
    overrides: { today: "2026-12-19" },
  })
  assert.equal(valid.summary.equivalentMutants, 1)
})

test("an invalid registry fails before any mutant is matched", async () => {
  const duplicate = registryOf(recordFor(survivor), recordFor(survivor))
  await assert.rejects(
    buildInventory({ registry: duplicate }),
    /Equivalent-mutant registry is invalid:[\s\S]*duplicates the mutant of equivalent_mutants\[0\]/u
  )
  await assert.rejects(
    buildInventory({ registry: { version: 1, exclusions: [] } }),
    /Equivalent-mutant registry is invalid:\nmutation registry is missing required key: equivalent_mutants/u
  )
})

test("a record for a mutant that is not in the run is stale", async () => {
  const absent = {
    ...survivor,
    id: "9",
    location: { start: { line: 1, column: 26 }, end: { line: 1, column: 30 } },
  }
  const registry = registryOf(recordFor(survivor), recordFor(absent))
  await assert.rejects(
    buildInventory({ registry }),
    /Equivalent-mutant registry has 1 stale record\(s\):\nfrontend\/src\/a\.ts:1:26 EqualityOperator -> !== \(no such mutant in this run\)/u
  )
})

test("a record for a mutant that is now killed is stale", async () => {
  const registry = registryOf(recordFor(survivor))
  await assert.rejects(
    buildInventory({ mutants: [killed, { ...survivor, status: "Killed" }], registry }),
    /1 stale record\(s\):\nfrontend\/src\/a\.ts:1:17 EqualityOperator -> !== \(the mutant is now Killed\)/u
  )
})

test("a record naming a CompileError or governed Ignored mutant is stale", async () => {
  const compileError = {
    ...survivor,
    status: "CompileError",
    statusReason: "TypeScript compiler rejected this mutant",
  }
  await assert.rejects(
    buildInventory({
      mutants: [killed, compileError],
      registry: registryOf(recordFor(survivor)),
    }),
    /\(the mutant is now CompileError\)/u
  )
  const ignored = {
    ...survivor,
    status: "Ignored",
    statusReason: PRESENTATION_IGNORE_REASON,
  }
  await assert.rejects(
    buildInventory({ mutants: [killed, ignored], registry: registryOf(recordFor(survivor)) }),
    /\(the mutant is now Ignored\)/u
  )
})

test("Timeout and RuntimeError mutants can never be registered", async () => {
  for (const status of ["Timeout", "RuntimeError"]) {
    const mutant = { ...survivor, status }
    for (const registry of [undefined, registryOf(recordFor(survivor))]) {
      await assert.rejects(
        buildInventory({ mutants: [killed, mutant], registry }),
        new RegExp(
          `Stryker mutant 2 has unacceptable status ${status}: ${status} can never be registered`,
          "u"
        )
      )
    }
  }
})

test("a surviving mutant stays rejected when only another mutant has a record", async () => {
  const other = {
    ...survivor,
    id: "3",
    mutatorName: "ConditionalExpression",
    replacement: "true",
    location: { start: { line: 1, column: 17 }, end: { line: 1, column: 25 } },
  }
  await assert.rejects(
    buildInventory({
      mutants: [killed, survivor, other],
      registry: registryOf(recordFor(survivor)),
    }),
    /Stryker mutant 3 has unacceptable status Survived/u
  )
  const both = [recordFor(other), recordFor(survivor)].sort((left, right) =>
    left.mutator.localeCompare(right.mutator)
  )
  const inventory = await buildInventory({
    mutants: [killed, survivor, other],
    registry: registryOf(...both),
  })
  assert.equal(inventory.summary.equivalentMutants, 2)
  assert.equal(inventory.summary.totalMutants, 3)
})

test("a record only counts for the file it names", async () => {
  const sameShape = recordFor(survivor, {}, "src/a.ts")
  const inventory = await buildInventory({
    files: ["src/a.ts", "src/b.ts"],
    registry: registryOf(sameShape),
  })
  assert.equal(inventory.summary.equivalentMutants, 1)
  assert.equal(inventory.summary.killedMutants, 2)
})

test("a record outside the denominator is stale unless the run is focused", async () => {
  const outside = recordFor(
    {
      ...survivor,
      id: "1",
      location: { start: { line: 0, column: 13 }, end: { line: 0, column: 18 } },
    },
    {},
    "src/b.ts"
  )
  const registry = registryOf(recordFor(survivor), outside)
  await assert.rejects(
    buildInventory({ registry }),
    /1 stale record\(s\):\nfrontend\/src\/b\.ts:0:13/u
  )
  const focused = await buildInventory({ registry, overrides: { partialDenominator: true } })
  assert.equal(focused.summary.equivalentMutants, 1)
})

test("backend records never apply to the frontend gate", async () => {
  const backend = expand({ $base: "backend" })
  const inventory = await buildInventory({ registry: registryOf(backend, recordFor(survivor)) })
  assert.equal(inventory.summary.equivalentMutants, 1)
})

test("a registry without records leaves the summary free of equivalents", async () => {
  const inventory = await buildInventory({ mutants: [killed], registry: registryOf() })
  assert.equal(inventory.summary.equivalentMutants, 0)
  assert.equal(inventory.summary.totalMutants, 1)
})

test("an empty ledger accepts nothing and reports no stale records", () => {
  const ledger = createEquivalentLedger({ registry: undefined, sourceFiles: ["src/a.ts"] })
  assert.equal(
    ledger.accept({ file: "src/a.ts", mutant: survivor, source: sources["src/a.ts"] }),
    false
  )
  assert.equal(ledger.acceptedCount, 0)
  assert.equal(ledger.assertNoStaleRecords(), undefined)
})

test("the aggregate gate and the verifier both read the committed registry", async () => {
  const { equivalentRegistryContext } = await import(inventoryModuleUrl)
  const context = await equivalentRegistryContext({
    partialDenominator: true,
    now: new Date("2026-12-20T23:59:59.000Z"),
  })
  assert.deepEqual(context, {
    equivalentRegistry: await loadEquivalentRegistry(),
    today: "2026-12-20",
    partialDenominator: true,
  })
  assert.equal((await equivalentRegistryContext()).partialDenominator, false)

  const aggregate = await readFile(
    fileURLToPath(new URL("./run-stryker.mjs", import.meta.url)),
    "utf8"
  )
  assert.match(
    aggregate,
    /\.\.\.\(await equivalentRegistryContext\(\{ partialDenominator: focusedMutationRun \}\)\)/u
  )
  const verifier = await readFile(
    fileURLToPath(new URL("./verify-stryker-evidence.mjs", import.meta.url)),
    "utf8"
  )
  assert.match(verifier, /equivalentRegistry: await loadEquivalentRegistry\(\)/u)
  assert.match(verifier, /evidenceValidationDay\(\{\s+generatedAt: inventory\.generatedAt/u)
})
