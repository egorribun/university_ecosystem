import assert from "node:assert/strict"
import childProcess from "node:child_process"
import { EventEmitter } from "node:events"
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs"
import { readFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { syncBuiltinESMExports } from "node:module"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { test } from "node:test"
import { loadConfigFromFile } from "vite"
import {
  advanceArtifactStability,
  captureViteArtifactSnapshot,
  step1_wasm,
  step3_viteBuild,
} from "./build-orchestrated.mjs"
import {
  enforcePrecacheBudget,
  enforcePrecacheBudgetForEnv,
  getPrecacheBudget,
  MAX_DIAGNOSTIC_PRECACHE_BYTES,
  MAX_PRECACHE_BYTES,
  PWA_INJECT_CONFIG,
} from "./workbox-config.mjs"

const scriptPath = path.join(path.dirname(fileURLToPath(import.meta.url)), "build-orchestrated.mjs")
const scriptSource = await readFile(scriptPath, "utf8")
const viteConfigPath = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "vite.config.mts"
)
const viteConfigSource = await readFile(viteConfigPath, "utf8")
const loadedViteConfig = await loadConfigFromFile(
  { command: "build", mode: "production" },
  viteConfigPath,
  undefined,
  "silent"
)
const resolveModulePreloadDependencies =
  loadedViteConfig?.config?.build?.modulePreload?.resolveDependencies

function fakeViteBoundary(t, rawMaxWaitMs) {
  const previousMaxWaitMs = process.env.BUILD_MAX_WAIT_MS
  const previousTrace = process.env.BUILD_HANG_TRACE
  if (rawMaxWaitMs === undefined) delete process.env.BUILD_MAX_WAIT_MS
  else process.env.BUILD_MAX_WAIT_MS = rawMaxWaitMs
  process.env.BUILD_HANG_TRACE = ""

  const child = new EventEmitter()
  child.pid = 123456789
  const spawned = []
  const spawnOptions = []
  const killed = []
  const intervals = new Set()
  let now = 4_102_444_800_000 // Keep any real build artifacts stale.
  const startTime = now

  t.mock.method(Date, "now", () => now)
  t.mock.method(globalThis, "setInterval", (callback, delay) => {
    const interval = { callback, delay }
    intervals.add(interval)
    return interval
  })
  t.mock.method(globalThis, "clearInterval", (interval) => intervals.delete(interval))
  t.mock.method(process, "kill", (pid, signal) => killed.push({ pid, signal }))
  t.mock.method(childProcess, "spawn", (command, args, options) => {
    spawned.push({ command, args })
    spawnOptions.push({ command, options })
    return command === "taskkill.exe" ? { unref() {} } : child
  })
  t.mock.method(childProcess, "execFile", (...args) => {
    args.at(-1)(new Error("RSS unavailable in the fake boundary"), "")
  })
  syncBuiltinESMExports()

  t.after(() => {
    t.mock.restoreAll()
    syncBuiltinESMExports()
    if (previousMaxWaitMs === undefined) delete process.env.BUILD_MAX_WAIT_MS
    else process.env.BUILD_MAX_WAIT_MS = previousMaxWaitMs
    if (previousTrace === undefined) delete process.env.BUILD_HANG_TRACE
    else process.env.BUILD_HANG_TRACE = previousTrace
  })

  return {
    child,
    spawned,
    spawnOptions,
    killed,
    intervals,
    startTime,
    setNow(value) {
      now = value
    },
  }
}

for (const rawMaxWaitMs of [
  "-1",
  "0",
  "NaN",
  "Infinity",
  "-Infinity",
  "1e309",
  "1.5",
  "2147483648",
  " ",
]) {
  test(`invalid BUILD_MAX_WAIT_MS=${JSON.stringify(rawMaxWaitMs)} fails before Vite starts`, async (t) => {
    const boundary = fakeViteBoundary(t, rawMaxWaitMs)
    const outcome = step3_viteBuild().then(
      () => null,
      (error) => error
    )
    const viteWasStarted = boundary.spawned.some(({ command }) => command === "node")
    if (viteWasStarted) boundary.child.emit("close", 1, null)
    const error = await outcome

    assert.equal(viteWasStarted, false, "invalid configuration must not start Vite")
    assert.match(error?.message ?? "", /BUILD_MAX_WAIT_MS/)
    assert.equal(boundary.intervals.size, 0)
  })
}

for (const [rawMaxWaitMs, expectedWaitMs] of [
  [undefined, 360_000],
  ["", 360_000],
  ["1", 1],
  ["1250", 1250],
  ["1e3", 1000],
  ["2147483647", 2_147_483_647],
]) {
  test(`BUILD_MAX_WAIT_MS=${JSON.stringify(rawMaxWaitMs)} bounds Vite and cleans up`, async (t) => {
    const boundary = fakeViteBoundary(t, rawMaxWaitMs)
    const outcome = step3_viteBuild().then(
      () => null,
      (error) => error
    )
    assert.equal(boundary.spawned.filter(({ command }) => command === "node").length, 1)
    const poll = [...boundary.intervals].find(({ delay }) => delay === 500)
    assert.ok(poll, "the artifact poll must be scheduled")
    assert.equal(boundary.intervals.size, 2)

    boundary.setNow(boundary.startTime + expectedWaitMs)
    poll.callback()
    assert.equal(boundary.killed.length, 0)
    assert.equal(boundary.spawned.filter(({ command }) => command === "taskkill.exe").length, 0)

    boundary.setNow(boundary.startTime + expectedWaitMs + 1)
    poll.callback()
    const error = await outcome
    assert.match(error?.message ?? "", /vite build did not produce artifacts within/)
    assert.equal(boundary.intervals.size, 0)
    if (process.platform === "win32") {
      assert.deepEqual(
        boundary.spawned.filter(({ command }) => command === "taskkill.exe"),
        [{ command: "taskkill.exe", args: ["/PID", "123456789", "/T", "/F"] }]
      )
    } else {
      assert.deepEqual(boundary.killed, [{ pid: 123456789, signal: "SIGKILL" }])
    }
    boundary.child.emit("close", null, "SIGKILL")
    assert.equal(boundary.intervals.size, 0)
  })
}

test("invalid build timeout fails before build preparation", (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "ue-invalid-build-timeout-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const result = childProcess.spawnSync(process.execPath, [scriptPath], {
    cwd: root,
    env: { ...process.env, BUILD_MAX_WAIT_MS: "NaN", SKIP_WASM_BUILD: "1" },
    encoding: "utf8",
    timeout: 5000,
    windowsHide: true,
  })

  assert.equal(result.error, undefined)
  assert.equal(result.status, 1)
  assert.match(result.stderr, /BUILD_MAX_WAIT_MS/)
  assert.doesNotMatch(result.stdout, /Step 1: wasm-pack/)
})

test("build orchestrator exposes bounded memory controls", () => {
  assert.match(scriptSource, /FRONTEND_BUILD_MAX_RSS_MB/)
  assert.match(scriptSource, /FRONTEND_BUILD_MAX_OLD_SPACE_MB/)
  assert.match(scriptSource, /--max-old-space-size=\$\{maxOldSpaceMb\}/)
  assert.match(scriptSource, /readProcessRssBytes\(child\.pid\)/)
})

test("production Vite build keeps Rolldown lazy barrel optimization enabled", () => {
  assert.equal(loadedViteConfig?.config?.build?.rolldownOptions?.experimental?.lazyBarrel, true)
})

for (const [label, inheritedThreads, expectedThreads] of [
  ["unset", undefined, "2"],
  ["operator value", " 3 ", "3"],
  ["blank value", "   ", "2"],
]) {
  test(`build orchestrator bounds Rayon workers independently of host CPUs: ${label}`, async (t) => {
    const previousRayonThreads = process.env.RAYON_NUM_THREADS
    t.after(() => {
      if (previousRayonThreads === undefined) delete process.env.RAYON_NUM_THREADS
      else process.env.RAYON_NUM_THREADS = previousRayonThreads
    })
    if (inheritedThreads === undefined) delete process.env.RAYON_NUM_THREADS
    else process.env.RAYON_NUM_THREADS = inheritedThreads
    const boundary = fakeViteBoundary(t)
    const outcome = step3_viteBuild().then(
      () => null,
      (error) => error
    )
    const viteSpawn = boundary.spawnOptions.find(({ command }) => command === "node")
    boundary.child.emit("close", 1, null)
    await outcome

    assert.equal(viteSpawn.options.env.RAYON_NUM_THREADS, expectedThreads)
  })
}

test("build orchestrator bounds the Vite young generation unless NODE_OPTIONS already sets one", async (t) => {
  const previousNodeOptions = process.env.NODE_OPTIONS
  t.after(() => {
    if (previousNodeOptions === undefined) delete process.env.NODE_OPTIONS
    else process.env.NODE_OPTIONS = previousNodeOptions
  })
  delete process.env.NODE_OPTIONS
  const boundary = fakeViteBoundary(t)
  const outcome = step3_viteBuild().then(
    () => null,
    (error) => error
  )
  const viteSpawn = boundary.spawnOptions.find(({ command }) => command === "node")
  boundary.child.emit("close", 1, null)
  await outcome

  assert.match(viteSpawn.options.env.NODE_OPTIONS, /(?:^|\s)--max-semi-space-size=1(?=\s|$)/u)
})

test("build orchestrator keeps an operator-provided young generation limit", async (t) => {
  const previousNodeOptions = process.env.NODE_OPTIONS
  t.after(() => {
    if (previousNodeOptions === undefined) delete process.env.NODE_OPTIONS
    else process.env.NODE_OPTIONS = previousNodeOptions
  })
  process.env.NODE_OPTIONS = "--max-semi-space-size=8"
  const boundary = fakeViteBoundary(t)
  const outcome = step3_viteBuild().then(
    () => null,
    (error) => error
  )
  const viteSpawn = boundary.spawnOptions.find(({ command }) => command === "node")
  boundary.child.emit("close", 1, null)
  await outcome

  const nodeOptions = viteSpawn.options.env.NODE_OPTIONS
  assert.equal(nodeOptions.match(/--max-semi-space-size/gu)?.length, 1)
  assert.match(nodeOptions, /(?:^|\s)--max-semi-space-size=8(?=\s|$)/u)
})

for (const [label, inheritedOptions, expectedOptions] of [
  [
    "underscore equals",
    "--max-old-space-size=768 --max_semi_space_size=8",
    "--max-old-space-size=768 --max_semi_space_size=8",
  ],
  [
    "underscore separated value",
    "--max-old-space-size=768 --max_semi_space_size 8",
    "--max-old-space-size=768 --max_semi_space_size 8",
  ],
  [
    "mixed separators",
    "--max-old-space-size=768 --max-semi_space-size=8",
    "--max-old-space-size=768 --max-semi_space-size=8",
  ],
  [
    "underscore override last",
    "--max-old-space-size=768 --max-semi-space-size=4 --max_semi_space_size=8",
    "--max-old-space-size=768 --max-semi-space-size=4 --max_semi_space_size=8",
  ],
  [
    "hyphen override last",
    "--max-old-space-size=768 --max_semi_space_size=8 --max-semi-space-size=4",
    "--max-old-space-size=768 --max_semi_space_size=8 --max-semi-space-size=4",
  ],
  [
    "underscore lookalike inside the title value",
    "--max-old-space-size=768 --title=--max_semi_space_size=8",
    "--max-old-space-size=768 --title=--max_semi_space_size=8 --max-semi-space-size=1",
  ],
  [
    "hyphen lookalike inside the title value",
    "--max-old-space-size=768 --title=--max-semi-space-size=8",
    "--max-old-space-size=768 --title=--max-semi-space-size=8 --max-semi-space-size=1",
  ],
  [
    "fully quoted young-generation option",
    '--max-old-space-size=768 "--max-semi-space-size=8"',
    '--max-old-space-size=768 "--max-semi-space-size=8"',
  ],
  [
    "quoted title value with a spaced option lookalike",
    '--max-old-space-size=768 --title="worker --max-semi-space-size=8"',
    '--max-old-space-size=768 --title="worker --max-semi-space-size=8" --max-semi-space-size=1',
  ],
]) {
  test(`build orchestrator respects young-generation option boundaries: ${label}`, async (t) => {
    const previousNodeOptions = process.env.NODE_OPTIONS
    t.after(() => {
      if (previousNodeOptions === undefined) delete process.env.NODE_OPTIONS
      else process.env.NODE_OPTIONS = previousNodeOptions
    })
    process.env.NODE_OPTIONS = inheritedOptions
    const boundary = fakeViteBoundary(t)
    const outcome = step3_viteBuild().then(
      () => null,
      (error) => error
    )
    const viteSpawns = boundary.spawnOptions.filter(({ command }) => command === "node")
    boundary.child.emit("close", 1, null)
    await outcome

    assert.equal(viteSpawns.length, 1, "the real orchestrator must spawn exactly one Vite child")
    assert.equal(viteSpawns[0].options.env.NODE_OPTIONS, expectedOptions)
    assert.equal(boundary.intervals.size, 0)
  })
}

for (const [label, inheritedOptions, expectedOptions] of [
  [
    "old-generation underscore equals",
    "--max_old_space_size=768 --max-semi-space-size=8",
    "--max_old_space_size=768 --max-semi-space-size=8",
  ],
  [
    "old-generation underscore separated value",
    "--max_old_space_size 768 --max-semi-space-size=8",
    "--max_old_space_size 768 --max-semi-space-size=8",
  ],
  [
    "old-generation mixed separators",
    "--max-old_space-size=768 --max-semi-space-size=8",
    "--max-old_space-size=768 --max-semi-space-size=8",
  ],
  [
    "old-generation fully quoted option",
    '"--max-old-space-size=768" --max-semi-space-size=8',
    '"--max-old-space-size=768" --max-semi-space-size=8',
  ],
  [
    "old-generation quoted title lookalike",
    '--title="worker --max-old-space-size=768" --max-semi-space-size=8',
    '--title="worker --max-old-space-size=768" --max-semi-space-size=8 --max-old-space-size=1536',
  ],
  [
    "escaped quote keeps a title lookalike inside its value",
    '--max-old-space-size=768 --title="worker \\"--max-semi-space-size=8"',
    '--max-old-space-size=768 --title="worker \\"--max-semi-space-size=8" --max-semi-space-size=1',
  ],
  [
    "unquoted tab remains inside a title value",
    "--max-old-space-size=768 --title=worker\t--max-semi-space-size=8",
    "--max-old-space-size=768 --title=worker\t--max-semi-space-size=8 --max-semi-space-size=1",
  ],
  [
    "quoted underscore option",
    '--max-old-space-size=768 "--max_semi_space_size=8"',
    '--max-old-space-size=768 "--max_semi_space_size=8"',
  ],
  [
    "partially quoted flag name",
    '--max-old-space-size=768 --max-"semi_space"-size=8',
    '--max-old-space-size=768 --max-"semi_space"-size=8',
  ],
  [
    "empty quotes retain the following argument boundary",
    '--max-old-space-size=768 "" --max-semi-space-size=8',
    '--max-old-space-size=768 "" --max-semi-space-size=8',
  ],
  [
    "leading and trailing spaces are preserved",
    "  --max_old_space_size=768 --max_semi_space_size=8  ",
    "  --max_old_space_size=768 --max_semi_space_size=8  ",
  ],
  [
    "underscores in values are not normalized",
    "--max-old-space-size=768 --title=worker_name",
    "--max-old-space-size=768 --title=worker_name --max-semi-space-size=1",
  ],
]) {
  test("build orchestrator preserves Node memory-option grammar: " + label, async (t) => {
    const previousNodeOptions = process.env.NODE_OPTIONS
    const previousOldSpaceLimit = process.env.FRONTEND_BUILD_MAX_OLD_SPACE_MB
    t.after(() => {
      if (previousNodeOptions === undefined) delete process.env.NODE_OPTIONS
      else process.env.NODE_OPTIONS = previousNodeOptions
      if (previousOldSpaceLimit === undefined) delete process.env.FRONTEND_BUILD_MAX_OLD_SPACE_MB
      else process.env.FRONTEND_BUILD_MAX_OLD_SPACE_MB = previousOldSpaceLimit
    })
    process.env.NODE_OPTIONS = inheritedOptions
    process.env.FRONTEND_BUILD_MAX_OLD_SPACE_MB = "1536"
    const boundary = fakeViteBoundary(t)
    const outcome = step3_viteBuild().then(
      () => null,
      (error) => error
    )
    const viteSpawns = boundary.spawnOptions.filter(({ command }) => command === "node")
    boundary.child.emit("close", 1, null)
    const error = await outcome

    assert.equal(viteSpawns.length, 1)
    assert.equal(viteSpawns[0].options.env.NODE_OPTIONS, expectedOptions)
    assert.match(error?.message ?? "", /vite build exited with code=1/u)
    assert.equal(boundary.intervals.size, 0)
  })
}

for (const [label, inheritedOptions] of [
  ["unterminated double quote", '--max-old-space-size=768 --title="worker'],
  ["trailing escape in a double quote", '--max-old-space-size=768 --title="worker\\'],
]) {
  for (const traceEnabled of [false, true]) {
    test(
      "build orchestrator leaves invalid NODE_OPTIONS for Node: " +
        label +
        ", trace=" +
        traceEnabled,
      async (t) => {
        const previousNodeOptions = process.env.NODE_OPTIONS
        t.after(() => {
          if (previousNodeOptions === undefined) delete process.env.NODE_OPTIONS
          else process.env.NODE_OPTIONS = previousNodeOptions
        })
        process.env.NODE_OPTIONS = inheritedOptions
        const boundary = fakeViteBoundary(t)
        process.env.BUILD_HANG_TRACE = traceEnabled ? "1" : ""
        const outcome = step3_viteBuild().then(
          () => null,
          (error) => error
        )
        const viteSpawns = boundary.spawnOptions.filter(({ command }) => command === "node")
        boundary.child.emit("close", 1, null)
        const error = await outcome

        assert.equal(viteSpawns.length, 1)
        const forwardedOptions = viteSpawns[0].options.env.NODE_OPTIONS
        assert.equal(forwardedOptions, inheritedOptions)
        assert.match(error?.message ?? "", /vite build exited with code=1/u)
        assert.equal(boundary.intervals.size, 0)

        const nativeResult = childProcess.spawnSync(process.execPath, ["-e", "process.exit(0)"], {
          env: { ...process.env, NODE_OPTIONS: forwardedOptions },
          encoding: "utf8",
          timeout: 5000,
          windowsHide: true,
        })
        assert.equal(nativeResult.error, undefined)
        assert.equal(nativeResult.signal, null)
        assert.notEqual(nativeResult.status, 0)
        assert.equal(nativeResult.stdout, "")
        assert.match(nativeResult.stderr, /invalid value for NODE_OPTIONS/u)
      }
    )
  }
}

test("build orchestrator terminates the exact Vite process tree on overflow", () => {
  assert.match(scriptSource, /taskkill\.exe/)
  assert.match(scriptSource, /terminateProcessTree\(child\.pid\)/)
  assert.match(scriptSource, /vite child exceeded RSS watchdog/)
  assert.match(scriptSource, /clearInterval\(memoryPoll\)/)
})

test("build orchestrator prevents overlapping RSS probes", () => {
  assert.match(scriptSource, /memoryProbeInFlight/)
  assert.match(scriptSource, /memoryPoll = setInterval\(\(\) => \{/)
  assert.match(scriptSource, /\}, 2000\)/)
})

test("build orchestrator fingerprints both artifacts during the stability debounce", () => {
  assert.match(scriptSource, /captureViteArtifactSnapshot/)
  assert.match(scriptSource, /advanceArtifactStability/)
  assert.match(scriptSource, /createHash\(["']sha256["']\)/)
  assert.match(scriptSource, /startedAt: startTime/)
  assert.match(scriptSource, /STABLE_DEBOUNCE_TICKS = 4/)
  assert.match(scriptSource, /POLL_INTERVAL_MS = 500/)
})

test("build orchestrator accepts only complete, non-empty Vite artifacts", () => {
  assert.match(scriptSource, /hasUsableViteArtifacts/)
  assert.match(scriptSource, /<html\\b/i)
  assert.match(scriptSource, /hasClientAsset/)
})

test("Workbox inject stages into a distinct file before replacing the service worker", () => {
  assert.match(scriptSource, /workboxTempPath/)
  assert.match(scriptSource, /swDest: workboxTempPath/)
  assert.match(scriptSource, /rename\(workboxTempPath, swPath\)/)
  assert.doesNotMatch(scriptSource, /swSrc: swPath,\s*swDest: swPath/u)
})

test("PWA precache config excludes optional map chunks", () => {
  const ignores = PWA_INJECT_CONFIG.globIgnores ?? []

  for (const pattern of [
    "**/vendor-map-*.js",
    "**/vendor-map-*.css",
    "**/Map-*.js",
    "**/MapFeature-*.js",
    "**/MapLibreMap-*.js",
    "**/map-*.js",
  ]) {
    assert.ok(ignores.includes(pattern), `missing Workbox ignore: ${pattern}`)
  }

  assert.ok(!ignores.some((pattern) => pattern.includes("offline.html")))
})

test("optional password-strength dictionaries have stable lazy chunk names and stay out of precache", () => {
  const ignores = PWA_INJECT_CONFIG.globIgnores ?? []

  for (const [dependency, chunkName] of [
    ["@zxcvbn-ts/core", "vendor-password-strength-core"],
    ["@zxcvbn-ts/language-common", "vendor-password-strength-common"],
    ["@zxcvbn-ts/language-en", "vendor-password-strength-en"],
    ["@zxcvbn-ts/language-ru", "vendor-password-strength-ru"],
  ]) {
    assert.ok(
      viteConfigSource.includes(dependency),
      `missing manual chunk dependency: ${dependency}`
    )
    assert.ok(viteConfigSource.includes(chunkName), `missing deterministic chunk: ${chunkName}`)
  }

  assert.ok(ignores.includes("**/vendor-password-strength-*.js"))
  assert.equal(MAX_PRECACHE_BYTES, 4_800_000)
})

test("English and Russian password analyzers do not preload the opposite locale", () => {
  assert.equal(typeof resolveModulePreloadDependencies, "function")

  const sharedRuntimeDependency = "assets/rolldown-runtime-hash.js"
  const commonDictionaryDependency = "assets/vendor-password-strength-common-hash.js"
  const context = {
    hostId: "assets/passwordStrength-hash.js",
    hostType: "js",
  }

  assert.deepEqual(
    resolveModulePreloadDependencies(
      "assets/vendor-password-strength-en-hash.js",
      [
        "assets/vendor-password-strength-ru-hash.js",
        commonDictionaryDependency,
        sharedRuntimeDependency,
      ],
      context
    ),
    [sharedRuntimeDependency]
  )
  assert.deepEqual(
    resolveModulePreloadDependencies(
      "assets/vendor-password-strength-ru-hash.js",
      [
        "assets/vendor-password-strength-en-hash.js",
        commonDictionaryDependency,
        sharedRuntimeDependency,
      ],
      context
    ),
    [sharedRuntimeDependency]
  )
})

test("PWA precache fails closed when the aggregate browser budget is exceeded", () => {
  assert.ok(MAX_DIAGNOSTIC_PRECACHE_BYTES > MAX_PRECACHE_BYTES)
  assert.deepEqual(getPrecacheBudget({}), {
    bytes: MAX_PRECACHE_BYTES,
    label: "browser budget",
  })
  assert.deepEqual(getPrecacheBudget({ E2E_COVERAGE: "true", FRONTEND_BUILD_UNMINIFIED: "true" }), {
    bytes: MAX_DIAGNOSTIC_PRECACHE_BYTES,
    label: "E2E diagnostic browser budget",
  })
  assert.equal(
    enforcePrecacheBudget([{ url: "offline.html", revision: null, size: 1 }]).manifest.length,
    1
  )
  const oversizedManifest = [
    { url: "oversized.js", revision: null, size: MAX_DIAGNOSTIC_PRECACHE_BYTES + 1 },
  ]
  assert.throws(
    () => enforcePrecacheBudgetForEnv(oversizedManifest, {}),
    /above the \d+-byte browser budget/
  )
  assert.throws(
    () =>
      enforcePrecacheBudgetForEnv(oversizedManifest, {
        E2E_COVERAGE: "true",
        FRONTEND_BUILD_UNMINIFIED: "true",
      }),
    /above the \d+-byte E2E diagnostic browser budget/
  )
})

function createArtifactFixture(t) {
  const root = mkdtempSync(path.join(tmpdir(), "ue-vite-artifact-stability-"))
  const assetsDir = path.join(root, "dist", "client", "assets")
  const shellPath = path.join(root, "dist", "client", "_shell.html")
  const serverPath = path.join(root, "dist", "server", "server.js")
  const assetPath = path.join(assetsDir, "app.js")
  mkdirSync(assetsDir, { recursive: true })
  mkdirSync(path.dirname(serverPath), { recursive: true })
  writeFileSync(shellPath, "<!doctype html><html><body>Shell!</body></html>\n")
  writeFileSync(serverPath, 'export const serverValue = "1"; // stable payload\n')
  writeFileSync(assetPath, "client asset\n")
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return { root, assetsDir, shellPath, serverPath, assetPath, startedAt: Date.now() }
}

function sampleArtifacts(fixture, startedAt = fixture.startedAt) {
  return captureViteArtifactSnapshot({
    shellPath: fixture.shellPath,
    serverPath: fixture.serverPath,
    assetsDir: fixture.assetsDir,
    startedAt,
    freshnessGraceMs: 1500,
  })
}

function advanceFixture(state, fixture, startedAt = fixture.startedAt) {
  return advanceArtifactStability(state, sampleArtifacts(fixture, startedAt), 4)
}

test("paired Vite artifacts need four unchanged fresh samples before stabilization", (t) => {
  const fixture = createArtifactFixture(t)
  let state = { fingerprint: null, count: 0, stable: false }

  for (let tick = 1; tick <= 4; tick += 1) {
    state = advanceFixture(state, fixture)
    assert.equal(state.count, tick)
    assert.equal(state.stable, tick === 4)
  }
})

test("same-metadata content changes reset the paired stability period", () => {
  const shellPath = "synthetic/_shell.html"
  const serverPath = "synthetic/server.js"
  const assetsDir = "synthetic/assets"
  const shell = Buffer.from("<!doctype html><html>same shell</html>\n")
  let server = Buffer.from('export const serverValue = "1"; // stable payload\n')
  const statFor = (contents) => ({
    dev: 1n,
    ino: 2n,
    mode: 0o100644n,
    size: BigInt(contents.byteLength),
    mtimeNs: 3n,
    ctimeNs: 4n,
    birthtimeNs: 5n,
    isFile: () => true,
  })
  const io = {
    statSync(filePath) {
      return statFor(filePath === shellPath ? shell : server)
    },
    readFileSync(filePath) {
      return filePath === shellPath ? shell : server
    },
    readdirSync() {
      return ["app.js"]
    },
  }
  const options = { shellPath, serverPath, assetsDir }
  const first = captureViteArtifactSnapshot(options, io)
  let state = advanceArtifactStability({ fingerprint: null, count: 0 }, first, 4)
  state = advanceArtifactStability(state, first, 4)
  assert.equal(state.count, 2)

  server = Buffer.from('export const serverValue = "2"; // stable payload\n')
  assert.equal(
    server.byteLength,
    Buffer.byteLength('export const serverValue = "1"; // stable payload\n')
  )
  const changed = captureViteArtifactSnapshot(options, io)
  assert.notEqual(changed?.fingerprint, first?.fingerprint)
  state = advanceArtifactStability(state, changed, 4)
  assert.equal(state.count, 1)
  assert.equal(state.stable, false)
})

test("changes to either required output restart stability despite restored mtime", (t) => {
  for (const target of ["shellPath", "serverPath"]) {
    const fixture = createArtifactFixture(t)
    let state = advanceFixture({ fingerprint: null, count: 0 }, fixture)
    state = advanceFixture(state, fixture)
    assert.equal(state.count, 2)

    const targetPath = fixture[target]
    const originalStat = statSync(targetPath)
    const replacement =
      target === "shellPath"
        ? "<!doctype html><html><body>Other!</body></html>\n"
        : 'export const serverValue = "2"; // stable payload\n'
    writeFileSync(targetPath, replacement)
    utimesSync(targetPath, originalStat.atime, originalStat.mtime)

    state = advanceFixture(state, fixture)
    assert.equal(state.count, 1, `${target} content update must restart the debounce`)
    assert.equal(state.stable, false)
  }
})

test("missing artifacts reset stability and reappearance starts a new period", (t) => {
  for (const target of ["shellPath", "serverPath"]) {
    const fixture = createArtifactFixture(t)
    let state = advanceFixture({ fingerprint: null, count: 0 }, fixture)
    state = advanceFixture(state, fixture)
    assert.equal(state.count, 2)

    const targetPath = fixture[target]
    const original = readFileSync(targetPath)
    rmSync(targetPath)
    state = advanceFixture(state, fixture)
    assert.equal(state.count, 0)
    assert.equal(state.stable, false)

    writeFileSync(targetPath, original)
    const now = Date.now() / 1000
    utimesSync(targetPath, now, now)
    state = advanceFixture(state, fixture)
    assert.equal(state.count, 1)
    assert.equal(state.stable, false)
  }
})

test("stale artifacts do not start a stability period until both are fresh", (t) => {
  const fixture = createArtifactFixture(t)
  const startedAt = Date.now()
  const staleAt = (startedAt - 10_000) / 1000
  utimesSync(fixture.serverPath, staleAt, staleAt)

  let state = advanceFixture({ fingerprint: null, count: 0 }, fixture, startedAt)
  assert.equal(state.count, 0)
  assert.equal(state.stable, false)

  const freshAt = Date.now() / 1000
  utimesSync(fixture.serverPath, freshAt, freshAt)
  state = advanceFixture(state, fixture, startedAt)
  assert.equal(state.count, 1)
  assert.equal(state.stable, false)
})

test("a missing client asset also resets the usable-artifact stability state", (t) => {
  const fixture = createArtifactFixture(t)
  let state = advanceFixture({ fingerprint: null, count: 0 }, fixture)
  state = advanceFixture(state, fixture)
  assert.equal(state.count, 2)

  rmSync(fixture.assetPath)
  state = advanceFixture(state, fixture)
  assert.equal(state.count, 0)

  writeFileSync(fixture.assetPath, "client asset\n")
  const now = Date.now() / 1000
  utimesSync(fixture.assetPath, now, now)
  state = advanceFixture(state, fixture)
  assert.equal(state.count, 1)
})

test("continuous valid artifact churn cannot stabilize until four paired samples repeat", (t) => {
  const fixture = createArtifactFixture(t)
  const requiredTicks = 4
  let state = { fingerprint: null, count: 0, stable: false }
  let previousFingerprint = null
  let producerVersion = 0

  // This producer writes complete, usable outputs without launching Vite or a
  // child process. A final write occurs after the last churn observation, so
  // the settled period starts with a genuinely new artifact pair.
  const fakeProducer = (version) => {
    writeFileSync(fixture.shellPath, `<!doctype html><html><body>Shell ${version}</body></html>\n`)
    writeFileSync(
      fixture.serverPath,
      `export const serverValue = ${JSON.stringify(`server-${version}`)}; // stable payload\n`
    )
  }
  const observeProductionStability = () => {
    const snapshot = sampleArtifacts(fixture, fixture.startedAt)
    assert.ok(snapshot, "the fixture producer must emit both usable artifacts")
    state = advanceArtifactStability(state, snapshot, requiredTicks)
    return snapshot
  }

  for (let poll = 1; poll <= 8; poll += 1) {
    producerVersion += 1
    fakeProducer(producerVersion)
    const snapshot = observeProductionStability()
    assert.notEqual(snapshot.fingerprint, previousFingerprint)
    assert.equal(state.count, 1, `churn poll ${poll} must restart the consecutive-sample count`)
    assert.equal(state.stable, false, `churn poll ${poll} must not stabilize the build`)
    previousFingerprint = snapshot.fingerprint
  }

  producerVersion += 1
  fakeProducer(producerVersion)
  const firstSettledSnapshot = observeProductionStability()
  assert.notEqual(firstSettledSnapshot.fingerprint, previousFingerprint)
  assert.equal(state.count, 1)
  assert.equal(state.stable, false)

  for (let sample = 2; sample <= requiredTicks; sample += 1) {
    const snapshot = observeProductionStability()
    assert.equal(snapshot.fingerprint, firstSettledSnapshot.fingerprint)
    assert.equal(state.count, sample)
    assert.equal(state.stable, sample === requiredTicks)
  }
})

async function waitForTraceResult(promise, label) {
  let watchdog
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        watchdog = setTimeout(() => {
          reject(new Error(`${label} did not complete within five seconds`))
        }, 5000)
      }),
    ])
  } finally {
    clearTimeout(watchdog)
  }
}

async function createTraceAgentChild(t, keepAlive) {
  const { spawn } = await import("node:child_process")
  const root = mkdtempSync(path.join(tmpdir(), "ue-build-trace-lifecycle-"))
  const agentPath = path.join(path.dirname(scriptPath), "build-hang-trace-agent.cjs")
  const env = {
    NODE_OPTIONS: "",
    NODE_ENV: "test",
    BUILD_HANG_TRACE_MAX_WAIT_MS: "60000",
    HOME: root,
    USERPROFILE: root,
    TMPDIR: root,
    TMP: root,
    TEMP: root,
  }
  for (const key of ["SystemRoot", "SYSTEMROOT", "WINDIR"]) {
    if (process.env[key] !== undefined) env[key] = process.env[key]
  }

  const program = [
    keepAlive ? "setTimeout(() => {}, 60000);" : "",
    'process.send({ type: "aud098-ready" });',
  ].join("\n")

  let child
  try {
    child = spawn(process.execPath, ["--require", agentPath, "-e", program], {
      cwd: root,
      env,
      stdio: ["ignore", "ignore", "ignore", "ipc"],
    })
  } catch (error) {
    rmSync(root, { recursive: true, force: true })
    throw error
  }

  let spawnError
  child.on("error", (error) => {
    spawnError = error
  })
  const closed = new Promise((resolve) => {
    child.once("close", (code, signal) => {
      resolve({ code, signal, error: spawnError })
    })
  })
  let resolveReady
  let resolveReply
  const ready = new Promise((resolve) => {
    resolveReady = resolve
  })
  const reply = new Promise((resolve) => {
    resolveReply = resolve
  })
  child.on("message", (message) => {
    if (message?.type === "aud098-ready") resolveReady(message)
    if (message?.type === "build-hang-trace-dump-reply") {
      resolveReply(message)
    }
  })

  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL")
    }
    await waitForTraceResult(closed, "owned diagnostic child cleanup")
    rmSync(root, { recursive: true, force: true })
  })

  await waitForTraceResult(ready, "diagnostic child readiness")
  return { child, closed, reply }
}

test(
  "trace agent does not keep an otherwise finished IPC child alive",
  { timeout: 20000 },
  async (t) => {
    const { closed } = await createTraceAgentChild(t, false)

    // Neither disconnect nor an exit request may make this pass.
    const result = await waitForTraceResult(closed, "natural diagnostic child exit")

    assert.equal(result.error, undefined)
    assert.equal(result.code, 0)
    assert.equal(result.signal, null)
  }
)

test(
  "trace agent still responds to IPC while real work keeps its child alive",
  { timeout: 20000 },
  async (t) => {
    const { child, reply } = await createTraceAgentChild(t, true)

    await waitForTraceResult(
      new Promise((resolve, reject) => {
        const message = { type: "build-hang-trace-dump", reason: "aud098-live-timer" }
        child.send(message, (error) => {
          if (error) reject(error)
          else resolve()
        })
      }),
      "diagnostic IPC request"
    )
    const result = await waitForTraceResult(reply, "diagnostic IPC reply")

    assert.equal(result.type, "build-hang-trace-dump-reply")
    assert.equal(Number.isFinite(result.elapsedMs), true)
    assert.ok(Array.isArray(result.handles))
    assert.ok(Array.isArray(result.requests))
    assert.equal(child.exitCode, null)
    assert.equal(child.signalCode, null)
    assert.equal(child.connected, true)
  }
)

test("step1_wasm skips wasm-pack rebuild when checked-in artifacts and provenance are valid", async (t) => {
  const prevSkip = process.env.SKIP_WASM_BUILD
  const prevForce = process.env.FORCE_WASM_BUILD
  t.after(() => {
    if (prevSkip === undefined) delete process.env.SKIP_WASM_BUILD
    else process.env.SKIP_WASM_BUILD = prevSkip
    if (prevForce === undefined) delete process.env.FORCE_WASM_BUILD
    else process.env.FORCE_WASM_BUILD = prevForce
  })

  delete process.env.SKIP_WASM_BUILD
  delete process.env.FORCE_WASM_BUILD

  let buildCalls = 0
  let validateCalls = 0
  await step1_wasm("/virtual/frontend", {
    validate: async (_root, options) => {
      validateCalls += 1
      assert.equal(options?.requireSourceProvenance, true)
    },
    build: async () => {
      buildCalls += 1
    },
  })
  assert.equal(validateCalls, 1)
  assert.equal(buildCalls, 0)

  // Stale or missing artifacts fall back to buildWasmArtifacts.
  await step1_wasm("/virtual/frontend", {
    validate: async () => {
      throw new Error("stale provenance")
    },
    build: async () => {
      buildCalls += 1
    },
  })
  assert.equal(buildCalls, 1)

  // Explicit SKIP_WASM_BUILD=0 (CI Linux build) always invokes buildWasmArtifacts.
  process.env.SKIP_WASM_BUILD = "0"
  await step1_wasm("/virtual/frontend", {
    validate: async () => {
      validateCalls += 1
    },
    build: async () => {
      buildCalls += 1
    },
  })
  assert.equal(validateCalls, 1)
  assert.equal(buildCalls, 2)
})
