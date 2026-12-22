// (TypeScript part): unit tests for the census classification and the whole-repo
// census assertion. The logic lives in src/test/testAssertionCensus.ts.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import ts from "typescript"
import { beforeAll, describe, expect, it } from "vitest"
import {
  ASSERTION_ROOTS,
  collectFunctionBodies,
  containsAssertion,
  createAssertionCensus,
  isFunctionLike,
  isTestCallee,
  parseTypeScript,
  repoRelative,
  resolveModule,
  rootIdentifier,
  testCallback,
  testFiles,
  zoneWriteDetector,
} from "../testAssertionCensus"

// npm runs vitest from the frontend package root; the census walks its test sources.
const FRONTEND_ROOT = resolve(process.cwd())
const FIXTURE_PATH = join(FRONTEND_ROOT, "src", "test", "__tests__", "census-fixture.test.ts")

function callsOf(source: ts.SourceFile): ts.CallExpression[] {
  const calls: ts.CallExpression[] = []
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node)) calls.push(node)
    ts.forEachChild(node, visit)
  }
  visit(source)
  return calls
}

function expressionOf(code: string): ts.Expression {
  const statement = parseTypeScript("expr.ts", code).statements[0]
  if (!statement || !ts.isExpressionStatement(statement)) throw new Error("expected expression")
  return statement.expression
}

function callOf(code: string): ts.CallExpression {
  const expression = expressionOf(code)
  if (!ts.isCallExpression(expression)) throw new Error("expected call")
  return expression
}

describe("census classification", () => {
  it("resolves the root identifier through member, element and call chains", () => {
    expect(rootIdentifier(expressionOf("expect(1).resolves.toBe"))).toBe("expect")
    expect(rootIdentifier(expressionOf("a['b'].c"))).toBe("a")
    expect(rootIdentifier(expressionOf("1 + 1"))).toBeUndefined()
  })

  it("recognises function-like nodes and rejects other values", () => {
    const source = parseTypeScript("f.ts", "const a = () => 1; const b = function () {}; 2")
    const initializers = callsOf(source)
    expect(initializers).toHaveLength(0)
    const arrow = source.statements[0]
    if (!arrow || !ts.isVariableStatement(arrow)) throw new Error("expected declaration")
    const declaration = arrow.declarationList.declarations[0]
    expect(isFunctionLike(declaration?.initializer)).toBe(true)
    expect(isFunctionLike(undefined)).toBe(false)
    expect(isFunctionLike(expressionOf("2"))).toBe(false)
  })

  it.each([
    ["it('n', () => {})", true],
    ["test('n', () => {})", true],
    ["test.concurrent('n', () => {})", true],
    ["test.sequential.each([1])('n', () => {})", true],
    // Built at runtime: the repository's focus-marker scan matches the literal suffix.
    [`it.${["o", "nly"].join("")}('n', () => {})`, true],
    ["it.each([1])('n', () => {})", true],
    ["test.each([1])('n', () => {})", true],
    ["test.beforeEach(() => {})", false],
    ["test.use({ serviceWorkers: 'block' })", false],
    ["test.extend({ fixture: async ({}, use) => use(1) })", false],
    ["test.describe('g', () => {})", false],
    ["it.skip('n', () => {})", false],
    ["other('n', () => {})", false],
    ["other.each([1])('n', () => {})", false],
    ["it.each([1])", false],
  ])("classifies %s as a test block: %s", (code, expected) => {
    const call = callOf(code)
    expect(isTestCallee(call.expression)).toBe(expected)
  })

  it("returns the callback only for a test block with a trailing function", () => {
    expect(testCallback(callOf("it('n', () => {})"))).toBeDefined()
    expect(testCallback(callOf("it('n', 'not a function')"))).toBeUndefined()
    expect(testCallback(callOf("test.beforeEach(() => {})"))).toBeUndefined()
  })

  it("collects function declarations and function-valued variables by name", () => {
    const source = parseTypeScript(
      "bodies.ts",
      [
        "function named() { return 1 }",
        "const arrow = () => 2",
        "const value = 3",
        "const notFn = 4",
        "let pending",
        "const [first] = [1]",
        "export default function () { return 5 }",
        "declare function declared(): void",
      ].join("\n")
    )
    expect([...collectFunctionBodies(source).keys()].sort()).toStrictEqual(["arrow", "named"])
  })

  it("finds direct assertion roots and a known helper", () => {
    const body = (code: string) => {
      const source = parseTypeScript("c.ts", `const f = () => { ${code} }`)
      return collectFunctionBodies(source).get("f")!
    }
    expect(containsAssertion(body("expect(1).toBe(1)"), new Set())).toBe(true)
    expect(containsAssertion(body("assertType<number>(1)"), new Set())).toBe(true)
    expect(containsAssertion(body("assert.ok(true)"), new Set())).toBe(true)
    expect(containsAssertion(body("checkThing(1)"), new Set(["checkThing"]))).toBe(true)
    expect(containsAssertion(body("checkThing(1)"), new Set())).toBe(false)
    expect(containsAssertion(body("expect(1).toBe(1); expect(2).toBe(2)"), new Set())).toBe(true)
    expect(containsAssertion(body("const value = 1"), new Set())).toBe(false)
    expect(ASSERTION_ROOTS.has("withExpectedConsole")).toBe(true)
  })

  it("resolves relative, alias and index module specifiers and rejects package names", () => {
    const fromPath = FIXTURE_PATH
    expect(resolveModule(FRONTEND_ROOT, fromPath, "../testAssertionCensus")).toBe(
      join(FRONTEND_ROOT, "src", "test", "testAssertionCensus.ts")
    )
    expect(resolveModule(FRONTEND_ROOT, fromPath, "@/test/testAssertionCensus")).toBe(
      join(FRONTEND_ROOT, "src", "test", "testAssertionCensus.ts")
    )
    expect(resolveModule(FRONTEND_ROOT, fromPath, "@/tests/helpers/expectInlineBackground")).toBe(
      join(FRONTEND_ROOT, "src", "tests", "helpers", "expectInlineBackground.ts")
    )
    expect(resolveModule(FRONTEND_ROOT, fromPath, "@/tests/helpers")).toBeUndefined()
    expect(resolveModule(FRONTEND_ROOT, fromPath, "./does-not-exist")).toBeUndefined()
    expect(resolveModule(FRONTEND_ROOT, fromPath, "typescript")).toBeUndefined()
  })

  it("lists test sources and renders repository-relative locations with forward slashes", () => {
    const files = testFiles(join(FRONTEND_ROOT, "src", "test"))
    expect(files).toContain(
      join(FRONTEND_ROOT, "src", "test", "__tests__", "testAssertionCensus.test.ts")
    )
    expect(testFiles(join(FRONTEND_ROOT, "scripts"))).toContain(
      join(FRONTEND_ROOT, "scripts", "lhci-windows-fallback.test.mjs")
    )
    expect(repoRelative(FRONTEND_ROOT, join(FRONTEND_ROOT, "src", "a", "b.ts"))).toBe("src/a/b.ts")
    expect(callsOf(parseTypeScript("x.ts", "f()"))).toHaveLength(1)
  })
})

describe("census helper resolution across modules", () => {
  it("counts a named import of an asserting helper from another module", () => {
    const census = createAssertionCensus(FRONTEND_ROOT)
    const source = parseTypeScript(
      FIXTURE_PATH,
      [
        'import { expectInlineBackground } from "@/tests/helpers/expectInlineBackground"',
        "it('uses the imported assertion', () => { expectInlineBackground(el, 'x') })",
      ].join("\n")
    )
    const helpers = census.fileHelpers(source, FIXTURE_PATH)
    expect(helpers.has("expectInlineBackground")).toBe(true)
    // Import shapes that bind no named helper must be ignored, not mistaken for one.
    const shapes = parseTypeScript(
      FIXTURE_PATH,
      [
        'import "@/tests/helpers/expectInlineBackground"',
        'import * as everything from "@/tests/helpers/expectInlineBackground"',
        'import fallback from "@/tests/helpers/expectInlineBackground"',
        'import { expectInlineBackground as bound } from "@/tests/helpers/expectInlineBackground"',
        "it('uses the aliased import', () => { bound(el, 'x') })",
      ].join("\n")
    )
    expect(census.fileHelpers(shapes, FIXTURE_PATH).has("bound")).toBe(true)
    expect(census.fileHelpers(shapes, FIXTURE_PATH).has("everything")).toBe(false)
    const [block] = callsOf(source).filter((call) => testCallback(call) !== undefined)
    expect(containsAssertion(testCallback(block!)!, helpers)).toBe(true)
  })

  it("flags a test block whose callback performs no result check and ignores hooks and skips", () => {
    const census = createAssertionCensus(FRONTEND_ROOT)
    const source = parseTypeScript(
      FIXTURE_PATH,
      [
        "const check = (value: number) => { expect(value).toBe(1) }",
        "it('asserts directly', () => { expect(1).toBe(1) })",
        "it('asserts through a helper', () => { check(1) })",
        "it('asserts nothing', () => { const value = 1 + 1; void value })",
        "it.skip('is not executed', () => { void 0 })",
        "test.beforeEach(() => { void 0 })",
      ].join("\n")
    )
    const helpers = census.fileHelpers(source, FIXTURE_PATH)
    const names: string[] = []
    for (const call of callsOf(source)) {
      const callback = testCallback(call)
      if (callback && !containsAssertion(callback, helpers)) {
        const label = call.arguments[0]
        if (label && ts.isStringLiteral(label)) names.push(label.text)
      }
    }
    expect(names).toStrictEqual(["asserts nothing"])
  })

  it("rejects assertion-shaped no-ops and non-matcher calls", () => {
    const body = (code: string) => {
      const source = parseTypeScript("c.ts", `const f = () => { ${code} }`)
      return collectFunctionBodies(source).get("f")!
    }

    const nonAssertions = [
      "expect(1)",
      "expect.assertions(1)",
      "expect(1).toString()",
      "expect(1).toBe",
      "assertWidget(1)",
    ]
    expect(nonAssertions.map((code) => containsAssertion(body(code), new Set()))).toStrictEqual([
      false,
      false,
      false,
      false,
      false,
    ])

    expect(containsAssertion(body("expect(1).toBe(1)"), new Set())).toBe(true)
    expect(containsAssertion(body("assert.ok(1)"), new Set())).toBe(true)
  })

  it("rejects expect calls without a matcher as result checks", () => {
    const body = (code: string) => {
      const source = parseTypeScript("c.ts", `const f = () => { ${code} }`)
      return collectFunctionBodies(source).get("f")!
    }
    const withoutMatcher = [
      "expect(value)",
      "const pending = expect(value); void pending",
      "expect(value).not",
      "expect(value).resolves",
      "expect(value).rejects",
      "expect(value).toBe",
      "expect(value).toBe.call(null, 1)",
      "expect.hasAssertions()",
      "expectTypeOf(value)",
    ]
    expect(withoutMatcher.map((code) => containsAssertion(body(code), new Set()))).toStrictEqual(
      withoutMatcher.map(() => false)
    )
  })

  it("rejects tautological expectations on a constant subject", () => {
    const body = (code: string) => {
      const source = parseTypeScript("c.ts", `const f = () => { ${code} }`)
      return collectFunctionBodies(source).get("f")!
    }
    const tautologies = [
      "expect(true).toBe(true)",
      "expect(false).toBe(false)",
      "expect(true).toBeTruthy()",
      "expect(false).not.toBe(true)",
      "expect(null).toBeNull()",
      "expect(true).toStrictEqual(true)",
    ]
    expect(tautologies.map((code) => containsAssertion(body(code), new Set()))).toStrictEqual(
      tautologies.map(() => false)
    )
    // A constant subject checked against a value that is computed at run time is a result check.
    expect(containsAssertion(body("expect(true).toBe(computed)"), new Set())).toBe(true)
    expect(containsAssertion(body("expect(computed).toBe(true)"), new Set())).toBe(true)
  })

  it("does not count assertions inside an uncalled local helper", () => {
    const source = parseTypeScript(
      FIXTURE_PATH,
      "it('target', () => { const unused = () => { expect(1).toBe(1) } })"
    )
    const census = createAssertionCensus(FRONTEND_ROOT)
    const callback = testCallback(
      callsOf(source).find((call) => testCallback(call) !== undefined)!
    )!
    const helpers = census.fileHelpers(source, FIXTURE_PATH)

    expect(helpers.has("unused")).toBe(true)
    expect(containsAssertion(callback, helpers)).toBe(false)
  })

  it.each([
    ["function makeCheck() { return () => expect(value).toBe(1) }", "makeCheck()", false],
    ["function makeCheck() { return (() => expect(value).toBe(1)) }", "makeCheck()", false],
    ["const makeCheck = () => (() => expect(value).toBe(1))", "makeCheck()", false],
    [
      "function makeCheck() { if (value) return () => expect(value).toBe(1); return () => expect(value).toBe(2) }",
      "makeCheck()()",
      true,
    ],
    ["function makeCheck() { return function () { expect(value).toBe(1) } }", "makeCheck()", false],
    ["const makeCheck = () => () => expect(value).toBe(1)", "makeCheck()", false],
    ["function makeCheck() { return () => expect(value).toBe(1) }", "makeCheck()()", true],
    ["const makeCheck = () => () => expect(value).toBe(1)", "makeCheck()()", true],
    ["function check() { expect(value).toBe(1) }", "check()", true],
    ["function check() { return (() => expect(value).toBe(1))() }", "check()", true],
    [
      "function makeCheck() { return () => other() } function other() { return () => makeCheck() }",
      "makeCheck()()",
      false,
    ],
    [
      "function makeCheck() { return () => check() } function check() { expect(value).toBe(1) }",
      "makeCheck()()",
      true,
    ],

    ["async function makeCheck() { return () => expect(value).toBe(1) }", "makeCheck()()", false],
    ["const makeCheck = async () => () => expect(value).toBe(1)", "makeCheck()()", false],
    ["function* makeCheck() { return () => expect(value).toBe(1) }", "makeCheck()()", false],

    [
      "function makeCheck() { return function* () { expect(value).toBe(1) } }",
      "makeCheck()()",
      false,
    ],

    [
      "function makeCheck() { return async function* () { expect(value).toBe(1) } }",
      "makeCheck()()",
      false,
    ],
  ])("only counts executed returned checks: %s; %s", (declaration, call, checked) => {
    const source = parseTypeScript(FIXTURE_PATH, `${declaration}; it('target', () => { ${call} })`)
    const census = createAssertionCensus(FRONTEND_ROOT)
    const callback = testCallback(
      callsOf(source).find((node) => testCallback(node) !== undefined)!
    )!
    expect(containsAssertion(callback, census.fileHelpers(source, FIXTURE_PATH))).toBe(checked)
  })

  it("preserves returned-check provenance across a named import alias", () => {
    const root = mkdtempSync(join(tmpdir(), "census-returned-"))
    try {
      const helperPath = join(root, "helper.ts")
      const callerPath = join(root, "caller.test.ts")
      writeFileSync(
        helperPath,
        "export function makeCheck() { return () => expect(value).toBe(1) }"
      )
      const source = parseTypeScript(
        callerPath,
        [
          "import { makeCheck as buildCheck } from './helper'",
          "it('factory only', () => { buildCheck() })",
          "it('returned check invoked', () => { buildCheck()() })",
        ].join("\n")
      )
      const helpers = createAssertionCensus(root).fileHelpers(source, callerPath)
      const callbacks = callsOf(source)
        .map(testCallback)
        .filter((node) => node !== undefined)
      expect(helpers.has("buildCheck")).toBe(false)
      expect(callbacks.map((callback) => containsAssertion(callback, helpers))).toStrictEqual([
        false,
        true,
      ])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("distinguishes constructing a check from executing it at runtime", () => {
    let checks = 0
    const makeCheck = () => () => {
      checks += 1
      expect(checks).toBeGreaterThan(0)
    }
    makeCheck()
    expect(checks).toBe(0)
    makeCheck()()
    expect(checks).toBe(1)
  })

  it("does not execute returned generator checks until iteration", async () => {
    let checks = 0
    const makeCheck = () =>
      function* () {
        checks += 1
        yield checks
      }
    const makeAsyncCheck = () =>
      async function* () {
        checks += 1
        yield checks
      }
    const pending = makeCheck()()
    const asyncPending = makeAsyncCheck()()
    expect(checks).toBe(0)
    expect(pending.next()).toStrictEqual({ value: 1, done: false })
    expect(await asyncPending.next()).toStrictEqual({ value: 2, done: false })
    expect(checks).toBe(2)
  })

  it("recognises fail-fast guards and assertion helpers unpacked from a table", () => {
    const source = parseTypeScript(
      FIXTURE_PATH,
      [
        "const verifyOne = () => { expect(1).toBe(1) }",
        'const contracts = [["one", verifyOne]]',
        "for (const [, verify] of contracts) { it('table helper', () => verify()) }",
        "const requireCondition = (condition: boolean) => { if (!condition) throw new Error('failed') }",
        "it('guard helper', () => requireCondition(false))",
      ].join("\n")
    )
    const helpers = createAssertionCensus(FRONTEND_ROOT).fileHelpers(source, FIXTURE_PATH)
    const callbacks = callsOf(source)
      .map((call) => testCallback(call))
      .filter((callback): callback is ts.FunctionLikeDeclaration => callback !== undefined)

    expect(helpers.has("verify")).toBe(true)
    expect(callbacks).toHaveLength(2)
    expect(callbacks.every((callback) => containsAssertion(callback, helpers))).toBe(true)
  })

  it("memoises module helper sets and reuses the same answer on a second query", () => {
    const census = createAssertionCensus(FRONTEND_ROOT)
    const helpersPath = join(FRONTEND_ROOT, "src", "tests", "helpers", "expectInlineBackground.ts")
    const first = census.moduleHelpers(helpersPath)
    expect(census.moduleHelpers(helpersPath)).toBe(first)
    expect(first.has("expectInlineBackground")).toBe(true)
  })
})

describe("census on temporary repositories", () => {
  it("collects test sources recursively and skips dependency and build output folders", () => {
    const root = mkdtempSync(join(tmpdir(), "census-walk-"))
    try {
      for (const folder of ["nested", "node_modules", "dist", "coverage"]) {
        mkdirSync(join(root, folder), { recursive: true })
      }
      writeFileSync(join(root, "nested", "deep.spec.ts"), "")
      writeFileSync(join(root, "nested", "module.mjs"), "")
      writeFileSync(join(root, "nested", "plain.ts"), "")
      writeFileSync(join(root, "node_modules", "skip.test.ts"), "")
      writeFileSync(join(root, "dist", "skip.test.ts"), "")
      writeFileSync(join(root, "coverage", "skip.test.ts"), "")
      const names = testFiles(root).map((path) => path.slice(root.length + 1).replaceAll("\\", "/"))
      expect(names.sort()).toStrictEqual(["nested/deep.spec.ts"])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("reports the file and line of a test block with no result check", () => {
    const root = mkdtempSync(join(tmpdir(), "census-"))
    try {
      mkdirSync(join(root, "src"))
      const path = join(root, "src", "unchecked.test.ts")
      writeFileSync(path, "it('does nothing', () => {\n  const value = 1\n  void value\n})\n")
      const census = createAssertionCensus(root)
      expect(census.unassertedTests(path)).toStrictEqual(["src/unchecked.test.ts:1"])
      expect(census.run(["src"])).toStrictEqual({
        files: 1,
        blocks: 1,
        flagged: ["src/unchecked.test.ts:1"],
        unsupported: [],
        zoneWrites: [],
      })
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("treats a missing census root as an empty source tree", () => {
    const root = mkdtempSync(join(tmpdir(), "census-empty-"))
    try {
      expect(createAssertionCensus(root).run([])).toStrictEqual({
        files: 0,
        blocks: 0,
        flagged: [],
        unsupported: [],
        zoneWrites: [],
      })
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("fails closed on parser errors and unknown test-call modifiers", () => {
    const root = mkdtempSync(join(tmpdir(), "census-unsupported-"))
    try {
      mkdirSync(join(root, "src"))
      writeFileSync(join(root, "src", "unknown.test.ts"), "it.retry('unmodeled', () => {})\n")
      writeFileSync(join(root, "src", "broken.test.ts"), "it('broken', () => {\n")

      const result = createAssertionCensus(root).run(["src"])
      expect(result.blocks).toBe(0)
      expect(result.flagged).toStrictEqual([])
      expect(result.unsupported).toHaveLength(2)
      expect(result.unsupported).toContain("src/unknown.test.ts:1: unsupported test-call form")
      expect(
        result.unsupported.some(
          (entry) => entry.includes("src/broken.test.ts:") && entry.endsWith("parse diagnostic")
        )
      ).toBe(true)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe("census of time-zone writes", () => {
  const writes = (code: string): boolean => {
    const source = parseTypeScript("zone.test.ts", code)
    const writesZone = zoneWriteDetector(source)
    let found = false
    const visit = (node: ts.Node) => {
      found ||= writesZone(node)
      ts.forEachChild(node, visit)
    }
    visit(source)
    return found
  }

  it.each([
    'process.env.TZ = "UTC"',
    'process.env["TZ"] = "UTC"',
    'process["env"].TZ = zone',
    'process.env.TZ ??= "UTC"',
    '(process.env as Record<string, string>).TZ = "UTC"',
    "delete process.env.TZ",
    'delete process.env["TZ"]',
    'Object.assign(process.env, { TZ: "UTC" })',
    'Object.assign(process.env, { LANG: "C" }, { "TZ": zone })',
    "Object.assign(process.env, { TZ })",
    'Object.assign(process.env, { ["TZ"]: zone })',
    'vi.stubEnv("TZ", "UTC")',
    'process.env = { ...process.env, TZ: "UTC" }',
    "process.env = { ...saved, TZ }",
    'const env = process.env; env.TZ = "UTC"',
    'const env = process.env; delete env["TZ"]',
    'const env = process.env; Object.assign(env, { TZ: "UTC" })',
  ])("rejects %s", (code) => {
    expect(writes(code)).toBe(true)
  })

  it.each([
    "const zone = process.env.TZ",
    'if (process.env["TZ"] === "UTC") run()',
    'spawnSync(node, args, { env: { ...process.env, TZ: "UTC" } })',
    'process.env.LANG = "C"',
    "delete process.env.JWT_ISSUER",
    'Object.assign(process.env, { LANG: "C" })',
    'Object.assign(childEnv, { TZ: "UTC" })',
    'vi.stubEnv("NODE_ENV", "production")',
    "const note = 'process.env.TZ = 1'",
    "process.env = savedEnv",
    'process.env = { ...process.env, LANG: "C" }',
    'const env = { ...process.env }; env.TZ = "UTC"',
    'const env = process.env; env.LANG = "C"',
  ])("allows %s", (code) => {
    expect(writes(code)).toBe(false)
  })

  it("reports the file, the line and the helper to use instead", () => {
    const root = mkdtempSync(join(tmpdir(), "census-zone-"))
    try {
      mkdirSync(join(root, "src"))
      writeFileSync(
        join(root, "src", "zone.test.ts"),
        "it('moves the clock', () => {\n  process.env.TZ = 'UTC'\n  expect(run()).toBe(1)\n})\n"
      )

      expect(createAssertionCensus(root).run(["src"]).zoneWrites).toStrictEqual([
        "src/zone.test.ts:2: writes process.env.TZ, which leaves Date unchanged in a worker thread; " +
          "use mockBrowserTimeZone from src/tests/helpers/browserTimeZone.ts",
      ])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe("TypeScript test result census", () => {
  // One whole-repository parse is shared by both assertions. It takes about
  // 30 s on a coverage-instrumented CI shard, so the hook gets its own budget
  // instead of re-parsing every source inside each 20 s test.
  const WHOLE_REPO_CENSUS_TIMEOUT_MS = 180_000
  let result: ReturnType<ReturnType<typeof createAssertionCensus>["run"]>

  beforeAll(() => {
    result = createAssertionCensus(FRONTEND_ROOT).run()
  }, WHOLE_REPO_CENSUS_TIMEOUT_MS)

  it("finds the frontend test sources", () => {
    expect(result.files).toBeGreaterThan(500)
    expect(result.blocks).toBeGreaterThan(10_000)
  })

  it("has no unasserted test block in frontend test sources", () => {
    expect(result.flagged).toStrictEqual([])
    expect(result.unsupported).toStrictEqual([])
  })

  it("has no time-zone write in frontend test sources", () => {
    expect(result.zoneWrites).toStrictEqual([])
  })
})
