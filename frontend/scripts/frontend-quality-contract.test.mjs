import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { spawnSync } from "node:child_process"
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import test from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"
import { join, posix, resolve } from "node:path"

import "./aud162-engine-contract.test.mjs"
import "./maplibre-build-metadata.test.mjs"
import strykerConfig, { mutationRunnerReuse, mutationThresholds } from "../stryker.config.mjs"
import { PWA_INJECT_CONFIG } from "./workbox-config.mjs"

const frontendRoot = new URL("../", import.meta.url)
const repositoryRoot = new URL("../../", import.meta.url)
const liveSetupUrl = new URL("./playwright-live-global-setup.mjs", import.meta.url).href
const require = createRequire(import.meta.url)
const { parseConfigFileTextToJson } = require("typescript")

async function readJson(url) {
  return JSON.parse(await readFile(url, "utf8"))
}

function runLiveStandSetup(environmentOverrides = {}) {
  const environment = { ...process.env }
  delete environment.LIVE_BASE_URL
  delete environment.LIVE_MAILPIT_URL
  Object.assign(environment, environmentOverrides)

  return spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "--eval",
      `const { default: setup } = await import(${JSON.stringify(liveSetupUrl)}); await setup()`,
    ],
    {
      cwd: fileURLToPath(frontendRoot),
      encoding: "utf8",
      env: environment,
      timeout: 30_000,
    }
  )
}

test("frontend is explicitly a private application package", async () => {
  const packageJson = await readJson(new URL("package.json", frontendRoot))

  assert.equal(packageJson.private, true)
})

test("the production-only Vitest command uses the supported single-worker flag", async () => {
  const packageJson = await readJson(new URL("package.json", frontendRoot))
  const command = packageJson.scripts["test:client-production"]

  assert.match(command, /--maxWorkers=1(?:\s|$)/u)
  assert.doesNotMatch(command, /--minWorkers(?:=|\s)/u)
})

test("Stryker mutation scope is derived from the complete frontend coverage denominator", async () => {
  const sourcePolicy = await readJson(
    new URL("quality/coverage-source-policy.json", repositoryRoot)
  )
  const expected = [
    ...sourcePolicy.frontend.include,
    ...sourcePolicy.frontend.exclude.map((pattern) => `!${pattern}`),
  ]

  assert.deepEqual(strykerConfig.mutate, expected)
  assert.equal(
    strykerConfig.coverageAnalysis,
    "perTest",
    "Full-source mutation must use per-test coverage to select relevant tests and expose NoCoverage"
  )
  assert.equal(
    Object.hasOwn(strykerConfig, "testFiles"),
    false,
    "Stryker must discover the complete Vitest suite instead of a hand-picked test allow-list"
  )
  assert.deepEqual(strykerConfig.mutator, { plugins: null, excludedMutations: [] })
  // ADR-040: exactly one governed ignore policy, loaded from the repository.
  assert.deepEqual(strykerConfig.ignorers, ["presentation-class-names"])
  assert.deepEqual(strykerConfig.plugins, [
    "@stryker-mutator/*",
    "./scripts/stryker-presentation-ignorer.mjs",
  ])
  assert.equal(strykerConfig.incremental, false)
  assert.equal(
    strykerConfig.vitest?.related,
    true,
    "Stryker must use Vitest related mode so each shard executes only tests that cover its assigned source"
  )
  assert.ok(
    Number.isInteger(strykerConfig.concurrency) &&
      strykerConfig.concurrency >= 1 &&
      strykerConfig.concurrency <= 4,
    "Mutation concurrency must remain explicitly bounded"
  )
  assert.ok(
    strykerConfig.ignorePatterns?.includes("/dist/**"),
    "Generated production output must not be copied into the mutation sandbox"
  )
  for (const generatedPattern of ["/storybook-static/**", "/test-results/**", "/coverage-*/**"]) {
    assert.ok(
      strykerConfig.ignorePatterns?.includes(generatedPattern),
      `${generatedPattern} must stay outside mutation sandboxes`
    )
  }
  assert.equal(
    strykerConfig.dryRunTimeoutMinutes,
    30,
    "Stryker's initial test run deadline must be explicit and long enough for the full suite"
  )
})

test("Stryker reuses workers indefinitely on CI while retaining the Windows leak guard", () => {
  assert.equal(
    mutationRunnerReuse({}, "linux"),
    0,
    "Linux CI should avoid restarting Vitest workers between every few mutants"
  )
  assert.equal(
    mutationRunnerReuse({}, "win32"),
    4,
    "Windows keeps the bounded reuse default for native-handle stability"
  )
  assert.equal(mutationRunnerReuse({ STRYKER_MAX_TEST_RUNNER_REUSE: "8" }, "linux"), 8)
  assert.throws(
    () => mutationRunnerReuse({ STRYKER_MAX_TEST_RUNNER_REUSE: "-1" }, "linux"),
    /non-negative integer/u
  )
})

test("only the shard producer disables its local break threshold", () => {
  assert.deepEqual(mutationThresholds(true), { high: 100, low: 100, break: null })
  assert.deepEqual(mutationThresholds(false), { high: 100, low: 100, break: 100 })
})

test("the mutation command always validates the fail-closed source inventory", async () => {
  const packageJson = await readJson(new URL("package.json", frontendRoot))
  assert.equal(packageJson.scripts["test:mutation"], "node ./scripts/run-stryker.mjs")
  assert.equal(
    packageJson.scripts["test:mutation:verify"],
    "node ./scripts/verify-stryker-evidence.mjs"
  )
})

test("canonical test:ci executes the frontend quality contract tests", async () => {
  const packageJson = await readJson(new URL("package.json", frontendRoot))
  assert.match(
    packageJson.scripts["test:ci"],
    /--maxWorkers=4(?:\s|$)/u,
    "The full coverage run must not exhaust the host with an unbounded worker pool"
  )
  const command = packageJson.scripts["test:wasm"]
  assert.match(command, /scripts\/frontend-quality-contract\.test\.mjs/u)
  assert.equal(
    command.split(/\s+/u).filter((arg) => arg === "scripts/eslint-architecture.test.mjs").length,
    1
  )
  assert.match(command, /scripts\/stryker-inventory\.test\.mjs/u)
  assert.match(command, /scripts\/run-stryker\.test\.mjs/u)
  assert.match(command, /scripts\/verify-stryker-evidence\.test\.mjs/u)
  assert.match(command, /scripts\/server-response-stream\.test\.mjs/u)
  assert.match(command, /scripts\/server-readiness\.test\.mjs/u)
  assert.match(command, /scripts\/visual-smoke-auth\.test\.mjs/u)
  assert.match(command, /scripts\/visual-smoke-contract\.test\.mjs/u)
  assert.match(command, /scripts\/lhci-route-policy\.test\.mjs/u)
})

test("every run-stryker split test file is imported by run-stryker.test.mjs", async () => {
  const runnerTest = await readFile(new URL("./run-stryker.test.mjs", import.meta.url), "utf8")
  const importedLines = new Set(runnerTest.split("\n").map((line) => line.trim()))
  const splitFiles = (await readdir(new URL("./", import.meta.url))).filter((name) =>
    /^run-stryker-.+\.test\.mjs$/u.test(name)
  )
  assert.ok(splitFiles.length > 0, "The Stryker split test files must exist")
  for (const name of splitFiles) {
    assert.ok(
      importedLines.has(`import "./${name}"`),
      `${name} must be imported by run-stryker.test.mjs so its tests run with test:wasm`
    )
  }
})

test("canonical Node gates exercise the non-release progress reporter contracts", async () => {
  const packageJson = await readJson(new URL("package.json", frontendRoot))
  assert.match(packageJson.scripts["test:wasm"], /scripts\/stryker-progress-reporter\.test\.mjs/u)
})

test("canonical Node gates retain the real test CSS pipeline contract", async () => {
  const packageJson = await readJson(new URL("package.json", frontendRoot))
  assert.match(packageJson.scripts["test:wasm"], /scripts\/vitest-css-pipeline\.test\.mjs/u)
})

test("canonical Node gates exercise the bounded progress monitor contracts", async () => {
  const packageJson = await readJson(new URL("package.json", frontendRoot))
  assert.match(packageJson.scripts["test:wasm"], /scripts\/stryker-progress-monitor\.test\.mjs/u)
  assert.match(packageJson.scripts["test:wasm"], /scripts\/stryker-progress-diagnostic\.test\.mjs/u)
})

test("canonical Node gates exercise the Stryker factory adapter contracts", async () => {
  const packageJson = await readJson(new URL("package.json", frontendRoot))
  assert.match(packageJson.scripts["test:wasm"], /scripts\/stryker-progress-plugin\.test\.mjs/u)
})

test("canonical Node gates execute the runner-owned progress context contracts exactly once", async () => {
  const packageJson = await readJson(new URL("package.json", frontendRoot))
  const argumentsList = packageJson.scripts["test:wasm"].split(/\s+/u)
  assert.equal(
    argumentsList.filter((argument) => argument === "scripts/stryker-progress-context.test.mjs")
      .length,
    1
  )
})

test("profile bootstrap keeps the LHCI branch compile-time tree-shakeable", async () => {
  const profileSyncSource = await readFile(
    new URL("src/hooks/auth/useProfileSync.ts", frontendRoot),
    "utf8"
  )
  const hookStart = profileSyncSource.indexOf("export const useProfileSync")
  assert.ok(hookStart >= 0, "useProfileSync export must remain discoverable")
  const initializerStart = profileSyncSource.indexOf("useState<ProfileSyncState>", hookStart)
  const initializerEnd = profileSyncSource.indexOf("const [pendingMfaState", initializerStart)
  assert.ok(initializerStart >= 0 && initializerEnd > initializerStart)
  const initializer = profileSyncSource.slice(initializerStart, initializerEnd)

  assert.match(
    initializer,
    /if \(import\.meta\.env\.VITE_LHCI === "true"\)/u,
    "the production initializer must expose a static VITE_LHCI guard"
  )
  assert.match(
    initializer,
    /resolveInitialUserStateWithoutLhci\(/u,
    "the non-LHCI initializer must delegate to the covered cache resolver"
  )
  assert.doesNotMatch(
    initializer,
    /resolveInitialUserState\(/u,
    "the production initializer must not route through a runtime LHCI boolean"
  )

  const initializingStart = profileSyncSource.indexOf("const [initializing", initializerEnd)
  const initializingEnd = profileSyncSource.indexOf("const [authOperation", initializingStart)
  assert.ok(initializingStart >= 0 && initializingEnd > initializingStart)
  const initializingInitializer = profileSyncSource.slice(initializingStart, initializingEnd)
  assert.match(
    initializingInitializer,
    /if \(import\.meta\.env\.VITE_LHCI === "true"\)/u,
    "the loading initializer must expose a static VITE_LHCI guard"
  )
  assert.match(
    initializingInitializer,
    /resolveInitialInitializingStateWithoutLhci\(/u,
    "the non-LHCI loading initializer must delegate to the covered resolver"
  )
})

test("Lighthouse configuration keeps SEO route-aware and invokes the privacy policy", async () => {
  const rootConfig = await readFile(new URL("../.lighthouserc.js", frontendRoot), "utf8")
  const runner = await readFile(new URL("./scripts/run-lhci.mjs", frontendRoot), "utf8")
  const policyConfig = await readFile(
    new URL("./scripts/lhci-route-policy-config.cjs", frontendRoot),
    "utf8"
  )

  assert.match(rootConfig, /assertMatrix/u)
  assert.match(rootConfig, /publicSeoUrlPattern/u)
  assert.doesNotMatch(
    rootConfig,
    /"categories:seo":\s*\["error",\s*\{\s*minScore:\s*0\.9/u,
    "Protected routes must not inherit a global SEO assertion"
  )
  assert.match(runner, /assertLhciRoutePolicy/u)
  assert.match(runner, /expectedPaths/u)
  assert.match(runner, /fetchRemoteRobots/u)
  assert.match(runner, /redirect: "error"/u)
  assert.match(policyConfig, /protectedRoutePrefixes/u)
  assert.match(policyConfig, /defaultLhciPaths/u)
})

test("LHCI binary setup skips Unix symlink operations on Windows only", async () => {
  const { runSetupForPlatform } = require("./setup-lhci-binaries.cjs")
  const invoked = []

  await runSetupForPlatform("win32", async () => invoked.push("win32"))
  assert.deepEqual(invoked, [])

  await runSetupForPlatform("linux", async () => invoked.push("linux"))
  assert.deepEqual(invoked, ["linux"])
})

async function runLhciSetupWithFilesystemFailure(code, targetKind) {
  const temporary = await mkdtemp(join(tmpdir(), "lhci-setup-contract-"))
  try {
    const preload = join(temporary, "filesystem-fixture.cjs")
    // Exercise the real CLI entry point while replacing every filesystem write
    // in its child process. This never attempts to change system wrapper paths.
    await writeFile(
      preload,
      `const fs = require("node:fs/promises")
const calls = []
const failure = (code) => Object.assign(new Error(code), { code })
Object.defineProperty(process, "platform", { value: "linux" })
fs.chmod = async () => {}
fs.mkdir = async () => {}
fs.access = async () => {}
fs.readlink = async () => { throw failure("ENOENT") }
fs.lstat = async () => { throw failure("ENOENT") }
fs.symlink = async (source, destination) => {
  calls.push({ source, destination })
  const global = destination.startsWith("/usr/bin/")
  if (global === ${JSON.stringify(targetKind === "global")}) {
    throw failure(${JSON.stringify(code)})
  }
}
process.on("exit", () => process.stdout.write(JSON.stringify(calls)))
`,
      "utf8"
    )
    const result = spawnSync(
      process.execPath,
      ["--require", preload, fileURLToPath(new URL("./setup-lhci-binaries.cjs", import.meta.url))],
      { encoding: "utf8", timeout: 10_000 }
    )
    assert.equal(result.error, undefined)
    assert.equal(result.signal, null)
    return { ...result, calls: JSON.parse(result.stdout) }
  } finally {
    await rm(temporary, { recursive: true, force: true })
  }
}

for (const code of ["EEXIST", "EACCES", "EPERM", "EROFS"]) {
  test(`LHCI setup continues after optional global wrapper failure ${code}`, async () => {
    const result = await runLhciSetupWithFilesystemFailure(code, "global")
    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stderr, "")
    assert.deepEqual(
      result.calls
        .filter(({ destination }) => destination.startsWith("/usr/bin/"))
        .map(({ destination }) => destination),
      [
        "/usr/bin/google-chrome-stable",
        "/usr/bin/google-chrome",
        "/usr/bin/chromium",
        "/usr/bin/chromium-browser",
      ]
    )
    for (const name of ["google-chrome-stable", "google-chrome", "chromium", "chromium-browser"]) {
      assert.ok(
        result.calls.some(
          ({ destination }) =>
            destination === resolve(fileURLToPath(frontendRoot), "node_modules", ".bin", name)
        )
      )
    }
    assert.ok(
      result.calls.some(
        ({ destination }) =>
          destination ===
          resolve(fileURLToPath(frontendRoot), "node_modules", "@lhci", "utils", ".lighthouserc.js")
      )
    )
  })
}

test("LHCI setup still fails for an unexpected global filesystem error", async () => {
  const result = await runLhciSetupWithFilesystemFailure("EIO", "global")
  assert.equal(result.status, 1)
  assert.match(result.stderr, /EIO/u)
})

test("LHCI setup still requires writable local wrapper links", async () => {
  const result = await runLhciSetupWithFilesystemFailure("EROFS", "local")
  assert.equal(result.status, 1)
  assert.match(result.stderr, /EROFS/u)
  assert.equal(
    result.calls.some(({ destination }) => destination.startsWith("/usr/bin/")),
    false
  )
})

test("Knip analyzes frontend tests as export consumers", async () => {
  const knipConfig = await readJson(new URL("knip.json", frontendRoot))
  const rootWorkspace = knipConfig.workspaces["."]

  assert.equal(
    knipConfig.treatConfigHintsAsErrors,
    true,
    "Knip configuration hints must fail the quality gate instead of remaining advisory"
  )

  // Only patterns that match real files: Knip reports unmatched entries as
  // configuration hints, which this gate treats as errors.
  for (const pattern of ["src/**/*.test.ts", "src/**/*.test.tsx"]) {
    assert.ok(rootWorkspace.entry.includes(pattern), `Missing Knip test entry: ${pattern}`)
  }
})

test("live Playwright config can be imported without a running stand", () => {
  const configUrl = new URL("../playwright.live.config.ts", import.meta.url).href
  const setupPath = "./scripts/playwright-live-global-setup.mjs"
  const environment = { ...process.env }
  delete environment.LIVE_BASE_URL
  delete environment.LIVE_MAILPIT_URL

  const result = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "--eval",
      `const { default: config } = await import(${JSON.stringify(configUrl)}); ` +
        `if (config.globalSetup !== ${JSON.stringify(setupPath)}) { ` +
        "throw new Error('Live stand validation must run in Playwright global setup') }",
    ],
    {
      cwd: fileURLToPath(frontendRoot),
      encoding: "utf8",
      env: environment,
      timeout: 30_000,
    }
  )

  assert.equal(
    result.status,
    0,
    `Config import unexpectedly required the live stand:\n${result.stderr}`
  )
})

test("live Playwright global setup requires the owned stand endpoints", () => {
  const missingBaseUrl = runLiveStandSetup()
  assert.notEqual(missingBaseUrl.status, 0)
  assert.match(missingBaseUrl.stderr, /LIVE_BASE_URL must be set/u)

  const missingMailpitUrl = runLiveStandSetup({ LIVE_BASE_URL: "http://localhost:32494" })
  assert.notEqual(missingMailpitUrl.status, 0)
  assert.match(missingMailpitUrl.stderr, /LIVE_MAILPIT_URL must be set/u)
})

test("live Playwright global setup verifies endpoints against the signed owner marker", async () => {
  const { createLiveStandSetup } = await import(liveSetupUrl)
  const calls = []
  const runtimeEnvironment = {
    PATH: process.env.PATH,
    HOME: "C:/test/live-setup-home",
    LIVE_PRIMARY_REPOSITORY_ROOT: "C:/caller-controlled-checkout",
    TEST_PASSWORD: "do-not-forward-this-password",
    CHROMATIC_PROJECT_TOKEN: "must-not-reach-the-verifier",
  }
  const primaryRepositoryPath = resolve(fileURLToPath(repositoryRoot), "..", "primary-checkout")
  const setup = createLiveStandSetup({
    environment: {
      LIVE_BASE_URL: "http://localhost:24123",
      LIVE_MAILPIT_URL: "http://127.0.0.1:24124",
      LIVE_PRIMARY_REPOSITORY_ROOT: primaryRepositoryPath,
      CHROMATIC_PROJECT_TOKEN: "never-an-argument",
    },
    runtimeEnvironment,
    runner: (...args) => {
      calls.push(args)
      return { error: null, status: 0 }
    },
  })

  await setup()

  assert.equal(calls.length, 1)
  const [command, args, options] = calls[0]
  assert.equal(command, "uv")
  assert.deepEqual(args, [
    "run",
    "--frozen",
    "--no-sync",
    "python",
    "-m",
    "scripts.live_stand",
    "verify-endpoints",
    "--base-url",
    "http://localhost:24123",
    "--mailpit-url",
    "http://127.0.0.1:24124",
  ])
  assert.equal(options.shell, false)
  assert.equal(options.stdio, "ignore")
  assert.equal(options.cwd, primaryRepositoryPath)
  assert.deepEqual(options.env, {
    PATH: process.env.PATH,
    HOME: "C:/test/live-setup-home",
  })
  assert.equal(Object.hasOwn(options.env, "PYTHONPATH"), false)
  assert.doesNotMatch(
    JSON.stringify(args),
    /TEST_PASSWORD|do-not-forward-this-password|CHROMATIC_PROJECT_TOKEN|never-an-argument/u
  )
  assert.equal(Object.hasOwn(options.env, "LIVE_PRIMARY_REPOSITORY_ROOT"), false)
  assert.equal(Object.hasOwn(options.env, "TEST_PASSWORD"), false)
})

test("live Playwright setup verifies an in-place stand from the primary checkout", async () => {
  const { createLiveStandSetup } = await import(liveSetupUrl)
  const calls = []
  const baseUrl = "http://localhost:24123"
  const mailpitUrl = "http://127.0.0.1:24124"
  const primaryRepositoryPath = resolve(fileURLToPath(repositoryRoot))
  const stateRoot = resolve(tmpdir(), "ue-live-stand-contract-state")
  const envValueA = randomUUID()
  const envValueB = randomUUID()
  const setup = createLiveStandSetup({
    environment: {
      LIVE_BASE_URL: baseUrl,
      LIVE_MAILPIT_URL: mailpitUrl,
      LIVE_PRIMARY_REPOSITORY_ROOT: primaryRepositoryPath,
      LIVE_STAND_STATE_ROOT: stateRoot,
    },
    runtimeEnvironment: {
      PATH: process.env.PATH,
      HOME: "C:/test/live-setup-home",
      LIVE_PRIMARY_REPOSITORY_ROOT: primaryRepositoryPath,
      LIVE_STAND_STATE_ROOT: stateRoot,
      TEST_PASSWORD: envValueA,
      CHROMATIC_PROJECT_TOKEN: envValueB,
    },
    runner: (...args) => {
      calls.push(args)
      return { error: null, status: 0 }
    },
  })

  await setup()

  assert.equal(calls.length, 1)
  const [command, args, options] = calls[0]
  assert.equal(command, "uv")
  assert.deepEqual(args, [
    "run",
    "--frozen",
    "--no-sync",
    "python",
    "-m",
    "scripts.live_stand",
    "verify-endpoints",
    "--base-url",
    baseUrl,
    "--mailpit-url",
    mailpitUrl,
    "--in-place",
    "--state-dir",
    stateRoot,
  ])
  assert.equal(options.cwd, primaryRepositoryPath)
  assert.equal(options.shell, false)
  assert.equal(options.stdio, "ignore")
  assert.deepEqual(options.env, {
    PATH: process.env.PATH,
    HOME: "C:/test/live-setup-home",
  })
  assert.equal(Object.hasOwn(options.env, "PYTHONPATH"), false)
  const serializedCall = JSON.stringify(calls[0])
  assert.doesNotMatch(
    serializedCall,
    /TEST_PASSWORD|CHROMATIC_PROJECT_TOKEN|LIVE_PRIMARY_REPOSITORY_ROOT|LIVE_STAND_STATE_ROOT/u
  )
  assert.equal(serializedCall.includes(envValueA), false)
  assert.equal(serializedCall.includes(envValueB), false)
  assert.equal(Object.hasOwn(options.env, "LIVE_PRIMARY_REPOSITORY_ROOT"), false)
  assert.equal(Object.hasOwn(options.env, "LIVE_STAND_STATE_ROOT"), false)
  assert.equal(Object.hasOwn(options.env, "TEST_PASSWORD"), false)
  assert.equal(Object.hasOwn(options.env, "CHROMATIC_PROJECT_TOKEN"), false)
})

test("live Playwright setup rejects blank or relative in-place state roots before spawning", async () => {
  const { createLiveStandSetup } = await import(liveSetupUrl)
  const spawned = []
  const primaryRepositoryPath = resolve(fileURLToPath(repositoryRoot))
  const common = {
    LIVE_BASE_URL: "http://localhost:24123",
    LIVE_MAILPIT_URL: "http://127.0.0.1:24124",
    LIVE_PRIMARY_REPOSITORY_ROOT: primaryRepositoryPath,
  }

  for (const stateRoot of ["", "   ", "relative/state-root"]) {
    const setup = createLiveStandSetup({
      environment: { ...common, LIVE_STAND_STATE_ROOT: stateRoot },
      runtimeEnvironment: { PATH: process.env.PATH },
      runner: (...args) => {
        spawned.push(args)
        return { error: null, status: 0 }
      },
    })

    await assert.rejects(setup(), /LIVE_STAND_STATE_ROOT/u)
  }

  assert.deepEqual(spawned, [])
})

test("live Playwright setup rejects an in-place state root with a different primary checkout", async () => {
  const { createLiveStandSetup } = await import(liveSetupUrl)
  const spawned = []
  const setup = createLiveStandSetup({
    environment: {
      LIVE_BASE_URL: "http://localhost:24123",
      LIVE_MAILPIT_URL: "http://127.0.0.1:24124",
      LIVE_PRIMARY_REPOSITORY_ROOT: resolve(
        fileURLToPath(repositoryRoot),
        "..",
        "other-primary-checkout"
      ),
      LIVE_STAND_STATE_ROOT: resolve(tmpdir(), "ue-live-stand-contract-state"),
    },
    runtimeEnvironment: { PATH: process.env.PATH },
    runner: (...args) => {
      spawned.push(args)
      return { error: null, status: 0 }
    },
  })

  await assert.rejects(setup(), /LIVE_(?:PRIMARY_REPOSITORY_ROOT|STAND_STATE_ROOT)/u)
  assert.deepEqual(spawned, [])
})

test("live Playwright setup requires an absolute primary repository path before spawning", async () => {
  const { createLiveStandSetup } = await import(liveSetupUrl)
  const spawned = []
  const common = {
    LIVE_BASE_URL: "http://localhost:24123",
    LIVE_MAILPIT_URL: "http://127.0.0.1:24124",
  }

  for (const repositoryRootValue of [
    undefined,
    "relative/checkout",
    fileURLToPath(new URL("../../", import.meta.url)),
  ]) {
    const environment = { ...common }
    if (repositoryRootValue !== undefined) {
      environment.LIVE_PRIMARY_REPOSITORY_ROOT = repositoryRootValue
    }
    const setup = createLiveStandSetup({
      environment,
      runtimeEnvironment: { PATH: process.env.PATH },
      runner: (...args) => {
        spawned.push(args)
        return { error: null, status: 0 }
      },
    })
    await assert.rejects(setup(), /LIVE_PRIMARY_REPOSITORY_ROOT/u)
  }

  assert.deepEqual(spawned, [])
})

test("live Playwright setup reports only a generic verifier failure", async () => {
  const { createLiveStandSetup } = await import(liveSetupUrl)
  const setup = createLiveStandSetup({
    environment: {
      LIVE_BASE_URL: "http://localhost:24123",
      LIVE_MAILPIT_URL: "http://127.0.0.1:24124",
      LIVE_PRIMARY_REPOSITORY_ROOT: resolve(
        fileURLToPath(repositoryRoot),
        "..",
        "primary-checkout"
      ),
    },
    runtimeEnvironment: { PATH: process.env.PATH },
    runner: () => ({ error: null, status: 2 }),
  })

  await assert.rejects(setup(), {
    message: "live stand endpoint ownership verification failed",
  })
})

test("live Playwright setup rejects unsafe URL components before spawning the verifier", async () => {
  const { createLiveStandSetup } = await import(liveSetupUrl)
  const invalidEndpoints = [
    {
      LIVE_BASE_URL: "https://localhost:24123",
      LIVE_MAILPIT_URL: "http://127.0.0.1:24124",
    },
    {
      LIVE_BASE_URL: "http://example.com:24123",
      LIVE_MAILPIT_URL: "http://127.0.0.1:24124",
    },
    {
      LIVE_BASE_URL: "http://localhost:24123",
      LIVE_MAILPIT_URL: "http://localhost:24124",
    },
    {
      LIVE_BASE_URL: "http://localhost:24123",
      LIVE_MAILPIT_URL: "https://127.0.0.1:24124",
    },
    {
      LIVE_BASE_URL: "http://userinfo@localhost:24123",
      LIVE_MAILPIT_URL: "http://127.0.0.1:24124",
    },
  ]

  for (const environment of invalidEndpoints) {
    let spawned = false
    const setup = createLiveStandSetup({
      environment,
      runtimeEnvironment: { PATH: process.env.PATH },
      runner: () => {
        spawned = true
        return { error: null, status: 0 }
      },
    })

    await assert.rejects(setup(), /must be a valid live-stand loopback URL/u)
    assert.equal(spawned, false)
  }
})

test("dependency install scripts use a reviewed fail-closed allow-list", async () => {
  const packageJson = await readJson(new URL("package.json", frontendRoot))
  const npmConfig = await readFile(new URL(".npmrc", frontendRoot), "utf8")

  assert.deepEqual(packageJson.allowScripts, {
    "esbuild@0.28.2": true,
    "core-js": false,
    "fsevents@2.3.2": false,
    "fsevents@2.3.3": false,
    msw: false,
  })
  assert.match(npmConfig, /^strict-allow-scripts=true$/mu)
})

test("the transitive glob override is the supported non-deprecated release", async () => {
  const packageJson = await readJson(new URL("package.json", frontendRoot))
  const packageLock = await readJson(new URL("package-lock.json", frontendRoot))
  const installedGlobEntries = Object.entries(packageLock.packages)
    .filter(([packagePath]) => packagePath.endsWith("node_modules/glob"))
    .map(([packagePath, metadata]) => ({ packagePath, version: metadata.version }))

  assert.equal(packageJson.overrides.glob, "14.0.6")
  assert.deepEqual(installedGlobEntries, [{ packagePath: "node_modules/glob", version: "14.0.6" }])
  assert.equal(packageJson.overrides["chrome-launcher"], "1.2.1")
  assert.equal(
    Object.keys(packageLock.packages).some((packagePath) =>
      packagePath.endsWith("node_modules/rimraf")
    ),
    false,
    "LHCI must not retain rimraf@3, whose callback-era glob contract is incompatible with glob@14"
  )
})

test("VS Code pytest discovery points to tracked repository tests", async () => {
  const settingsUrl = new URL(".vscode/settings.json", repositoryRoot)
  const source = await readFile(settingsUrl, "utf8")
  const parsed = parseConfigFileTextToJson(fileURLToPath(settingsUrl), source)

  assert.equal(parsed.error, undefined, "VS Code settings must parse as JSONC")
  assert.equal(parsed.config["python.testing.pytestEnabled"], true)
  assert.deepEqual(parsed.config["python.testing.pytestArgs"], ["tests"])

  const path = parsed.config["python.testing.pytestArgs"][0]
  const testsUrl = new URL(`${path}/`, repositoryRoot)
  const knownTestUrl = new URL("test_quality_configuration.py", testsUrl)
  assert.equal((await stat(testsUrl)).isDirectory(), true)
  assert.equal((await stat(knownTestUrl)).isFile(), true)
})

const iconOutputNames = [
  "favicon-16x16.png",
  "favicon-32x32.png",
  "apple-touch-icon.png",
  "icon-192.png",
  "icon-512.png",
  "favicon.ico",
]

async function runIconGenerator({ blockedOutputs = [], missingInput = false } = {}) {
  const temporary = await mkdtemp(join(tmpdir(), "icon-generator-contract-"))
  try {
    const scriptsDirectory = join(temporary, "scripts")
    const publicDirectory = join(temporary, "public")
    await mkdir(scriptsDirectory)
    await mkdir(publicDirectory)
    const source = await readFile(new URL("./generate-icons.js", import.meta.url), "utf8")
    const sharpImport = 'import sharp from "sharp"'
    assert.equal(source.split(sharpImport).length, 2)
    const sharpUrl = pathToFileURL(require.resolve("sharp")).href
    const scriptPath = join(scriptsDirectory, "generate-icons.mjs")
    // Preserve the CLI body and relative public/ layout, resolving only sharp
    // from the real installation rather than from the temporary directory.
    await writeFile(
      scriptPath,
      source.replace(sharpImport, `import sharp from ${JSON.stringify(sharpUrl)}`),
      "utf8"
    )
    if (!missingInput) {
      const sharp = require("sharp")
      const pixels = Buffer.alloc(64 * 64 * 4)
      for (let y = 16; y < 48; y += 1) {
        for (let x = 16; x < 48; x += 1) {
          const offset = (y * 64 + x) * 4
          pixels.set([51, 102, 153, 255], offset)
        }
      }
      await sharp(pixels, { raw: { width: 64, height: 64, channels: 4 } })
        .png()
        .toFile(join(publicDirectory, "guu_logo.png"))
    }
    // Directory collisions reject writes even when tests run as root.
    for (const name of blockedOutputs) {
      assert.ok(iconOutputNames.includes(name))
      await mkdir(join(publicDirectory, name))
    }
    const result = spawnSync(process.execPath, [scriptPath], {
      cwd: temporary,
      env: {},
      encoding: "utf8",
      timeout: 30_000,
      maxBuffer: 64 * 1024,
    })
    assert.equal(result.error, undefined)
    assert.equal(result.signal, null)
    const generatedOutputs = []
    for (const entry of await readdir(publicDirectory, { withFileTypes: true })) {
      if (entry.isFile() && iconOutputNames.includes(entry.name)) {
        const contents = await readFile(join(publicDirectory, entry.name))
        assert.ok(contents.length > 0, `${entry.name} must not be empty`)
        generatedOutputs.push(entry.name)
      }
    }
    return { ...result, generatedOutputs: generatedOutputs.sort() }
  } finally {
    await rm(temporary, { recursive: true, force: true })
  }
}

test("icon generation exits successfully only after producing every output", async () => {
  const result = await runIconGenerator()
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stderr, "")
  assert.deepEqual(result.generatedOutputs, [...iconOutputNames].sort())
  for (const name of iconOutputNames) {
    assert.ok(result.stdout.includes(`Created ${name}`), result.stdout)
  }
})

for (const [label, blockedOutputs] of [
  ["first PNG", ["favicon-16x16.png"]],
  ["favicon", ["favicon.ico"]],
  ["all outputs", iconOutputNames],
]) {
  test(`icon generation reports failure and continues after blocked ${label}`, async () => {
    const result = await runIconGenerator({ blockedOutputs })
    assert.equal(result.status, 1, result.stderr)
    const expectedOutputs = iconOutputNames.filter((name) => !blockedOutputs.includes(name))
    assert.deepEqual(result.generatedOutputs, [...expectedOutputs].sort())
    for (const name of blockedOutputs) {
      assert.ok(result.stderr.includes(`Error creating ${name}`), result.stderr)
    }
    for (const name of expectedOutputs) {
      assert.ok(result.stdout.includes(`Created ${name}`), result.stdout)
    }
  })
}

test("icon generation retains a failing exit status for a missing source image", async () => {
  const result = await runIconGenerator({ missingInput: true })
  assert.equal(result.status, 1, result.stderr)
  assert.match(result.stderr, /Source image guu_logo\.png not found/u)
  assert.deepEqual(result.generatedOutputs, [])
  assert.doesNotMatch(result.stdout, /Created /u)
})

test("the PR Node suite executes release-version regressions exactly once", async () => {
  const packageJson = await readJson(new URL("package.json", frontendRoot))
  const argumentsList = packageJson.scripts["test:wasm"].split(/\s+/u)
  const matching = argumentsList.filter(
    (argument) => argument === "../scripts/tests/prepare-release-version.test.mjs"
  )

  assert.deepEqual(matching, ["../scripts/tests/prepare-release-version.test.mjs"])
})

for (const lhci of ["false", "true"]) {
  test(`MapLibre metadata producer is registered only for client builds (LHCI ${lhci})`, async () => {
    const root = fileURLToPath(frontendRoot)
    const configFile = fileURLToPath(new URL("../vite.config.mts", import.meta.url))
    const directory = await mkdtemp(join(tmpdir(), "maplibre-registration-"))
    const outputPath = join(directory, "metadata.json")
    const probe = `
      import assert from "node:assert/strict"
      import { readFile } from "node:fs/promises"
      import { resolve } from "node:path"
      import { resolveConfig } from "vite"
      process.argv[1] = ${JSON.stringify(configFile)}
      const config = await resolveConfig({
        root: ${JSON.stringify(root)},
        configFile: ${JSON.stringify(configFile)},
        configLoader: "runner",
        logLevel: "silent",
      }, "build", "production")
      assert.equal(resolve(config.configFile), resolve(${JSON.stringify(configFile)}))
      const producers = config.plugins.filter((plugin) => plugin.name === "maplibre-build-metadata")
      assert.equal(producers.length, 1, "the real Vite build must register one metadata producer")
      const producer = producers[0]
      assert.equal(producer.apply, "build")
      assert.equal(typeof producer.applyToEnvironment, "function")
      const environment = (name, options) => ({ name, config: { ...config, ...options } })
      assert.equal(await producer.applyToEnvironment(environment("client", {
        ...config.environments.client, consumer: "client", isWorker: false,
      })), true)
      assert.equal(await producer.applyToEnvironment(environment("ssr", {
        ...config.environments.ssr, consumer: "server", isWorker: false,
      })), false)
      assert.equal(await producer.applyToEnvironment(environment("client", {
        ...config.environments.client, consumer: "client", isWorker: true,
      })), false)
      assert.equal(config.env.VITE_LHCI, ${JSON.stringify(lhci)})
      const client = environment("client", {
        ...config.environments.client, consumer: "client", isWorker: false,
      })
      await producer.writeBundle.call({ environment: client }, {
        dir: ${JSON.stringify(directory)}, format: "es",
      }, {})
      const report = JSON.parse(await readFile(${JSON.stringify(outputPath)}, "utf8"))
      assert.equal(report.profile.lhci, ${lhci === "true"})
      assert.equal(report.profile.lhciEnv, ${lhci === "true"})
      assert.equal(report.profile.mode, "production")
      assert.equal(report.profile.consumer, "client")
    `
    try {
      const result = spawnSync(process.execPath, ["--input-type=module", "--eval", probe], {
        cwd: root,
        encoding: "utf8",
        env: {
          ...process.env,
          NODE_ENV: "production",
          VITE_LHCI: lhci,
          MAPLIBRE_BUILD_METADATA_OUTPUT: outputPath,
        },
        timeout: 60_000,
      })
      assert.equal(result.status, 0, result.stderr)
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })
}

let viteDevelopmentPolicyPromise

async function resolveViteDevelopmentPolicy(overrides = {}) {
  const { resolveConfig } = await import("vite")
  const previousDirectory = process.cwd()
  const environmentKeys = [
    "NODE_ENV",
    "VITE_APP_RELEASE",
    "VITE_USER_NODE_ENV",
    "BROWSER",
    "BROWSER_ARGS",
  ]
  const environment = new Map(environmentKeys.map((name) => [name, process.env[name]]))
  try {
    process.chdir(fileURLToPath(frontendRoot))
    const configFile = fileURLToPath(new URL("../vite.config.mts", import.meta.url))
    const config = await resolveConfig(
      {
        root: fileURLToPath(frontendRoot),
        configFile,
        configLoader: "runner",
        logLevel: "silent",
        ...overrides,
      },
      "serve",
      "development"
    )
    assert.equal(typeof config.configFile, "string")
    assert.equal(
      resolve(config.configFile),
      resolve(configFile),
      "AUD-377 must resolve the real project config"
    )
    return config
  } finally {
    process.chdir(previousDirectory)
    for (const [name, value] of environment) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  }
}

function defaultViteDevelopmentPolicy() {
  viteDevelopmentPolicyPromise ??= resolveViteDevelopmentPolicy()
  return viteDevelopmentPolicyPromise
}

test(
  "AUD-377 dev and preview use loopback defaults without an explicit host override",
  { timeout: 60_000 },
  async () => {
    const config = await defaultViteDevelopmentPolicy()
    const loopbackHosts = [undefined, false, "localhost", "127.0.0.1", "::1"]
    for (const target of ["server", "preview"]) {
      assert.ok(
        loopbackHosts.includes(config[target].host),
        `AUD-377 ${target} must not listen on all network interfaces by default`
      )
      assert.notEqual(config[target].allowedHosts, true, "Host checks must not be disabled")
    }
  }
)

test(
  "Lucide icons follow the chunks that draw them, not the shell's vendor-ui chunk",
  { timeout: 60_000 },
  async () => {
    const config = await defaultViteDevelopmentPolicy()
    const { manualChunks } = config.build.rolldownOptions.output
    const frontendPath = fileURLToPath(frontendRoot).replaceAll("\\", "/")
    const chunkOf = (modulePath) =>
      manualChunks(`${frontendPath}node_modules/${modulePath}`, { getModuleInfo: () => null })

    // A manual group would put every icon of a lazy route or overlay in the
    // initial preload graph; without one, each icon ships with its importers.
    for (const icon of ["play", "pause", "chevron-left"]) {
      assert.equal(chunkOf(`lucide-react/dist/esm/icons/${icon}.mjs`), undefined, icon)
    }
    // The runtime every icon renders through stays with the animation library.
    for (const runtime of [
      "lucide-react/dist/esm/createLucideIcon.mjs",
      "lucide-react/dist/esm/Icon.mjs",
      "framer-motion/dist/es/index.mjs",
    ]) {
      assert.equal(chunkOf(runtime), "vendor-ui", runtime)
    }
  }
)

test(
  "a shared Lucide icon chunk stays in the service worker precache",
  { timeout: 60_000 },
  async () => {
    const config = await defaultViteDevelopmentPolicy()
    const { chunkFileNames } = config.build.rolldownOptions.output
    const frontendPath = fileURLToPath(frontendRoot).replaceAll("\\", "/")
    const fileNameOf = (name, modulePaths) =>
      chunkFileNames({
        name,
        isEntry: false,
        isDynamicEntry: false,
        facadeModuleId: null,
        moduleIds: modulePaths.map((modulePath) => `${frontendPath}${modulePath}`),
        exports: [],
      })
        .replace("[name]", name)
        .replace("[hash]", "AbCd1234")
    // Workbox globs file names case-insensitively on Windows and macOS.
    const precacheIgnore = (fileName) =>
      (PWA_INJECT_CONFIG.globIgnores ?? []).find((pattern) =>
        posix.matchesGlob(fileName.toLowerCase(), pattern.toLowerCase())
      )

    // The events and schedule routes draw map-pin; an excluded icon chunk
    // fails their dynamic imports offline.
    for (const icon of ["map-pin", "map", "chevron-left"]) {
      const fileName = fileNameOf(icon, [`node_modules/lucide-react/dist/esm/icons/${icon}.mjs`])
      assert.equal(fileName, `assets/icon-${icon}-AbCd1234.js`, icon)
      assert.equal(precacheIgnore(fileName), undefined, fileName)
    }
    // The optional /map route keeps Vite's default name and stays excluded.
    const mapRoute = fileNameOf("map", ["src/routes/map.tsx"])
    assert.equal(mapRoute, "assets/map-AbCd1234.js")
    assert.notEqual(precacheIgnore(mapRoute), undefined, mapRoute)
    // Only a chunk of icon modules alone takes the icon prefix.
    assert.equal(
      fileNameOf("map-pin", [
        "node_modules/lucide-react/dist/esm/icons/map-pin.mjs",
        "src/components/schedule/LessonCard.tsx",
      ]),
      "assets/map-pin-AbCd1234.js"
    )
    assert.equal(fileNameOf("chunk", []), "assets/chunk-AbCd1234.js")
  }
)

test(
  "AUD-377 an explicit LAN host override remains available without opening a listener",
  { timeout: 60_000 },
  async () => {
    const config = await resolveViteDevelopmentPolicy({
      server: { host: "0.0.0.0" },
      preview: { host: "0.0.0.0" },
    })
    assert.equal(config.server.host, "0.0.0.0")
    assert.equal(config.preview.host, "0.0.0.0")
    assert.equal(config.server.headers["Service-Worker-Allowed"], "/")
  }
)

for (const target of ["server", "preview"]) {
  test(
    `AUD-377 ${target} CORS rejects remote origins and retains loopback tooling`,
    { timeout: 60_000 },
    async () => {
      const config = await defaultViteDevelopmentPolicy()
      const { createServer } = await import("vite")
      const { createServer: createHttpServer } = await import("node:http")
      const directory = await mkdtemp(join(tmpdir(), "aud377-vite-cors-"))
      const previousNodeEnvironment = process.env.NODE_ENV
      let server
      let httpServer
      try {
        const fixture = "AUD-377 owned static CORS fixture"
        await writeFile(join(directory, "cors-probe.txt"), fixture, "utf8")
        // Use the real resolved CORS policy, but never expose the RED fixture
        // to the LAN or load the application's plugins, proxy, or environment.
        server = await createServer({
          root: directory,
          configFile: false,
          envFile: false,
          logLevel: "silent",
          appType: "custom",
          publicDir: false,
          plugins: [],
          optimizeDeps: { noDiscovery: true, include: [] },
          server: {
            middlewareMode: true,
            host: "127.0.0.1",
            cors: config[target].cors,
            headers: config[target].headers,
            allowedHosts: ["127.0.0.1"],
            hmr: false,
            ws: false,
            watch: null,
          },
        })
        // Vite's port allocator probes wildcard interfaces even for port 0.
        // Own the HTTP socket directly so every bind stays on loopback.
        httpServer = createHttpServer(server.middlewares)
        await new Promise((resolve, reject) => {
          httpServer.once("error", reject)
          httpServer.listen(0, "127.0.0.1", () => {
            httpServer.off("error", reject)
            resolve()
          })
        })
        const address = httpServer.address()
        assert.ok(
          address && typeof address === "object",
          "The owned fixture must have a TCP address"
        )
        assert.equal(address.address, "127.0.0.1")
        assert.ok(address.port > 0 && address.port <= 65535)
        const cases = [
          ["https://attacker.invalid", null],
          ["http://localhost.attacker.invalid", null],
          ["null", null],
          ["http://localhost:5173", "http://localhost:5173"],
          ["http://127.0.0.1:5173", "http://127.0.0.1:5173"],
          ["http://[::1]:5173", "http://[::1]:5173"],
        ]
        for (const [origin, allowedOrigin] of cases) {
          const response = await fetch(`http://127.0.0.1:${address.port}/cors-probe.txt`, {
            headers: { Origin: origin },
            redirect: "error",
            signal: AbortSignal.timeout(2_000),
          })
          assert.equal(response.status, 200)
          assert.equal(await response.text(), fixture)
          assert.equal(
            response.headers.get("access-control-allow-origin"),
            allowedOrigin,
            `AUD-377 ${target} must enforce the bounded origin policy for ${origin}`
          )
        }
      } finally {
        try {
          if (httpServer) {
            await new Promise((resolve, reject) => {
              httpServer.close((error) => {
                if (error && error.code !== "ERR_SERVER_NOT_RUNNING") reject(error)
                else resolve()
              })
              httpServer.closeAllConnections()
            })
          }
        } finally {
          try {
            await server?.close()
          } finally {
            try {
              await rm(directory, { recursive: true, force: true })
            } finally {
              if (previousNodeEnvironment === undefined) delete process.env.NODE_ENV
              else process.env.NODE_ENV = previousNodeEnvironment
            }
          }
        }
      }
    }
  )
}

const auditNodeSuites = [
  "tests/e2e/aud151-readiness.test.mjs",
  "scripts/aud151-news-errors.test.mjs",
  "scripts/ui-barrel-boundary.test.mjs",
  "scripts/validate-css-token-closure.test.mjs",
]

const auditCoverageStage = [
  "node",
  "--experimental-test-coverage",
  "--test-coverage-include=scripts/aud375-evidence.mjs",
  "--test-coverage-lines=100",
  "--test-coverage-branches=100",
  "--test-coverage-functions=100",
  "--test",
  "scripts/aud375-evidence.test.mjs",
].join(" ")

function assertAuditNodeSelection(scripts) {
  const command = scripts["test:wasm"]
  assert.equal(typeof command, "string")
  assert.doesNotMatch(command, /[\r\n\t]/u)
  const stages = command.split(" && ")
  assert.equal(stages.length, 3, "audit checks need exactly three blocking stages")
  assert.equal(stages[0], auditCoverageStage)
  assert.equal(stages[2], "npm run tokens:check")
  const args = stages[1].split(" ")
  assert.deepEqual(args.slice(0, 2), ["node", "--test"])
  const suites = args.slice(2)
  for (const suite of suites) {
    assert.match(
      suite,
      /^(?:\.\.\/)?(?:[A-Za-z0-9_][A-Za-z0-9_-]*\/)+[A-Za-z0-9_][A-Za-z0-9_.-]*\.test\.mjs$/u,
      "the Node stage accepts only explicit test paths, not filters or shell syntax"
    )
  }
  for (const suite of auditNodeSuites) {
    assert.equal(
      suites.filter((candidate) => candidate === suite).length,
      1,
      "the Node stage must execute " + suite + " exactly once"
    )
  }
  assert.equal(scripts["tokens:check"], "node ./scripts/validate-css-token-closure.mjs")
}

test("canonical Node gate executes strict AUD-375 coverage and the AUD-151 and AUD-308 checks", async () => {
  const packageJson = await readJson(new URL("package.json", frontendRoot))
  assertAuditNodeSelection(packageJson.scripts)
})

test("audit selection rejects omissions, filters and nonblocking substitutes", () => {
  const nodeStage = ["node", "--test", ...auditNodeSuites].join(" ")
  const command = [auditCoverageStage, nodeStage, "npm run tokens:check"].join(" && ")
  const scripts = {
    "test:wasm": command,
    "tokens:check": "node ./scripts/validate-css-token-closure.mjs",
  }
  assert.doesNotThrow(() => assertAuditNodeSelection(scripts))

  const commands = [
    ...auditCoverageStage
      .split(" ")
      .map((argument, index, args) => [
        "missing coverage argument " + argument,
        [
          args.filter((_, position) => position !== index).join(" "),
          nodeStage,
          "npm run tokens:check",
        ].join(" && "),
      ]),
    ...["lines", "branches", "functions"].map((metric) => [
      "lower coverage " + metric,
      command.replace(`--test-coverage-${metric}=100`, `--test-coverage-${metric}=99`),
    ]),
    [
      "wrong coverage source",
      command.replace("include=scripts/aud375-evidence.mjs", "include=scripts/nonexistent.mjs"),
    ],
    [
      "wrong coverage suite",
      command.replace("scripts/aud375-evidence.test.mjs", auditNodeSuites[0]),
    ],
    [
      "filtered coverage",
      command.replace(
        "--experimental-test-coverage",
        "--experimental-test-coverage --test-name-pattern=none"
      ),
    ],
    [
      "extra coverage flag",
      command.replace(
        "--experimental-test-coverage",
        "--experimental-test-coverage --test-coverage-exclude=**"
      ),
    ],
    ["missing coverage stage", [nodeStage, "npm run tokens:check"].join(" && ")],
    ["missing Node stage", [auditCoverageStage, "npm run tokens:check"].join(" && ")],
    ["missing token stage", [auditCoverageStage, nodeStage].join(" && ")],
    [
      "reordered coverage stage",
      [nodeStage, auditCoverageStage, "npm run tokens:check"].join(" && "),
    ],
    ["reordered token stage", [auditCoverageStage, "npm run tokens:check", nodeStage].join(" && ")],
    ["duplicate coverage stage", auditCoverageStage + " && " + command],
    ["unknown stage", command + " && echo done"],
    ...auditNodeSuites.map((suite) => ["missing " + suite, command.replace(" " + suite, "")]),
    ["duplicate", command.replace("node --test ", "node --test " + auditNodeSuites[0] + " ")],
    ["name filter", command.replace("node --test ", "node --test --test-name-pattern=none ")],
    ["skip filter", command.replace("node --test ", "node --test --test-skip-pattern=. ")],
    ["test-only", command.replace("node --test ", "node --test --test-only ")],
    ["echo", command.replace("node --test ", "echo node --test ")],
    ["semicolon", command.replace(" && ", "; ")],
    ["or", command.replace(" && ", " || ")],
    ["background", command.replace(" && ", " & ")],
    ["masked coverage failure", command.replace(" && ", " || true && ")],
    ["masked Node failure", command.replace(nodeStage + " && ", nodeStage + " || true && ")],
    ["masked final failure", command + " || true"],
    ["tokens sync", command.replace("npm run tokens:check", "npm run tokens:sync")],
  ]
  for (const [name, candidate] of commands) {
    assert.throws(
      () => assertAuditNodeSelection({ ...scripts, "test:wasm": candidate }),
      { code: "ERR_ASSERTION" },
      name
    )
  }
  for (const candidate of [
    'node -e "process.exit(0)"',
    "node ./scripts/sync-tokens.mjs",
    "node ./scripts/validate-css-token-closure.mjs --root tests/fixtures",
  ]) {
    assert.throws(
      () => assertAuditNodeSelection({ ...scripts, "tokens:check": candidate }),
      { code: "ERR_ASSERTION" },
      candidate
    )
  }
})
