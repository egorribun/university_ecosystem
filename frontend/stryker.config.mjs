import os from "node:os"
import path from "node:path"
import process from "node:process"

import coverageSourcePolicy from "../quality/coverage-source-policy.json" with { type: "json" }
import { canonicalTypeScriptCheckerConfig } from "./scripts/stryker-checker-config.mjs"
import { PRESENTATION_IGNORER } from "./scripts/stryker-presentation-ignorer.mjs"
import { STRYKER_PROGRESS_REPORTER_NAME } from "./scripts/stryker-progress-plugin.mjs"

const progressEnabled = process.env.STRYKER_PROGRESS_ENABLED === "1"

const strykerTempRoot =
  process.env.STRYKER_TEMP_DIR ?? path.join(os.tmpdir(), "university-ecosystem-stryker-unscoped")
const jsonReport = process.env.STRYKER_JSON_REPORT ?? "reports/mutation/mutation.json"
const htmlReport = process.env.STRYKER_HTML_REPORT ?? "reports/mutation/mutation.html"
const canonicalMutationScope = [
  ...coverageSourcePolicy.frontend.include,
  ...coverageSourcePolicy.frontend.exclude.map((pattern) => `!${pattern}`),
]
const mutationScope = process.env.STRYKER_MUTATE_JSON
  ? JSON.parse(process.env.STRYKER_MUTATE_JSON)
  : canonicalMutationScope
if (
  process.env.STRYKER_MUTATE_JSON &&
  (!Array.isArray(mutationScope) ||
    mutationScope.length === 0 ||
    mutationScope.some(
      (entry) =>
        typeof entry !== "string" ||
        entry === "" ||
        entry.startsWith("!") ||
        entry.includes("..") ||
        path.isAbsolute(entry)
    ))
) {
  throw new Error("STRYKER_MUTATE_JSON must contain canonical relative source paths")
}

/**
 * Producer shards must always upload their complete report, even when their
 * assigned slice contains a surviving mutant.  The aggregate process remains
 * the sole release gate: it merges every shard and validates the complete
 * inventory at 100% in validate-stryker-inventory.mjs.  Keeping high/low at
 * 100 preserves Stryker's report classification while `break: null` prevents
 * a partial shard from terminating before its evidence is persisted.
 */
export function mutationThresholds(isShardProducer = process.env.STRYKER_SHARD_RUN === "1") {
  return {
    high: 100,
    low: 100,
    break: isShardProducer ? null : 100,
  }
}

/**
 * Keep mutation workers alive on CI so every few mutants does not trigger a
 * fresh Vitest process and its dependency-graph startup cost. Stryker's
 * documented default is zero (unlimited reuse); Windows retains the bounded
 * value that protects against native-handle leaks observed in local runs.
 * An explicit environment override is available for controlled diagnostics.
 */
export function mutationRunnerReuse(env = process.env, platform = process.platform) {
  const raw = env?.STRYKER_MAX_TEST_RUNNER_REUSE ?? (platform === "win32" ? "4" : "0")
  if (typeof raw !== "string" || !/^\d+$/u.test(raw)) {
    throw new Error("STRYKER_MAX_TEST_RUNNER_REUSE must be a non-negative integer")
  }
  const value = Number(raw)
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error("STRYKER_MAX_TEST_RUNNER_REUSE must be a non-negative integer")
  }
  return value
}

const maxTestRunnerReuse = mutationRunnerReuse()

/**
 * Full authored-frontend mutation gate. The source universe is shared with
 * coverage and the post-run inventory proves that every denominator file was
 * either mutated or explicitly accounted for as generating zero mutants.
 */
export default {
  checkers: [...canonicalTypeScriptCheckerConfig.checkers],
  tsconfigFile: canonicalTypeScriptCheckerConfig.tsconfigFile,
  typescriptChecker: { ...canonicalTypeScriptCheckerConfig.typescriptChecker },
  testRunner: "vitest",
  // Windows Vitest/ESBuild cannot reliably resolve configs from Stryker's
  // hidden default `.stryker-tmp`; keep the sandbox visible as recommended
  // by Stryker's Windows troubleshooting guidance.
  // Keep the sandbox outside the repository. On Windows, the workspace ACL
  // can deny esbuild reads from nested mutation directories; an OS-temp root
  // preserves isolation without broadening the mutation scope.
  tempDirName: strykerTempRoot,
  // Never copy generated caches or a previous interrupted sandbox into the
  // next mutation run. Besides wasting I/O, nested Cargo caches can amplify
  // Stryker's memory use into the gigabyte range on Windows.
  ignorePatterns: [
    "**/.codex_*/**",
    "**/target/**",
    "/reports/**",
    "/dist/**",
    "/storybook-static/**",
    "/test-results/**",
    "/coverage-*/**",
  ],
  vitest: {
    configFile: "vitest.config.ts",
    // Each shard mutates a bounded source assignment. Vitest's related mode
    // resolves the complete dependency graph for that assignment, preserving
    // the full mutation denominator while avoiding the full suite for every
    // shard. A missing relation remains fail-closed: Stryker reports no
    // coverage and the inventory gate rejects the resulting non-100% score.
    related: true,
  },
  coverageAnalysis: "perTest",
  // Mutation and coverage must describe the same authored source universe.
  // Deriving the patterns from the canonical policy prevents a narrow manual
  // allow-list from reporting 100% while most production files are unmutated.
  mutate: mutationScope,
  mutator: {
    plugins: null,
    excludedMutations: [],
  },
  // ADR-040: the only governed ignore policy. It skips presentation-only class
  // and literal style leaves; every other Ignored mutant fails the inventory.
  plugins: [
    "@stryker-mutator/*",
    "./scripts/stryker-presentation-ignorer.mjs",
    ...(progressEnabled ? ["./scripts/stryker-progress-plugin.mjs"] : []),
  ],
  ignorers: [PRESENTATION_IGNORER],
  // Canonical release evidence is always a fresh run. Incremental reports are
  // useful for local feedback only and must never enter this evidence path.
  incremental: false,
  reporters: [
    ...(process.env.STRYKER_SHARD_RUN === "1"
      ? ["clear-text", "progress", "json"]
      : ["clear-text", "progress", "html", "json"]),
    ...(progressEnabled ? [STRYKER_PROGRESS_REPORTER_NAME] : []),
  ],
  jsonReporter: { fileName: jsonReport },
  htmlReporter: { fileName: htmlReport },
  thresholds: mutationThresholds(),
  // Linux CI keeps workers alive to avoid restarting Vitest after every few
  // mutants. Windows uses the bounded default from mutationRunnerReuse because
  // native handles can persist between mutations. The aggregate threshold
  // remains 100%; producer shards only persist evidence and never authorize a
  // release on their own.
  concurrency: Number.parseInt(process.env.STRYKER_CONCURRENCY ?? "2", 10),
  maxTestRunnerReuse,
  cleanTempDir: "always",
  // Keep an explicit bounded deadline for the related-mode discovery pass.
  // Mutation thresholds remain fail-closed at 100%; the outer shard timeout is
  // still enforced by the canonical runner.
  //
  // The dry run's cost scales with how many distinct sources a shard owns,
  // because vitest.related expands each one into its related test graph --
  // not with the shard's mutant count.  Flattening the mutant distribution
  // moved more sources into previously light shards, and run 35463029375
  // shard 26/64 (1,418 mutants across 44 patterns, up from 483 across 14)
  // exceeded the 15-minute deadline during discovery alone.  The shard job
  // now allows 180 minutes and the mutation phase itself finishes well
  // inside it, so widen the discovery deadline rather than re-concentrating
  // mutants into a few multi-hour runners.
  //
  // v1.1: nightly run 49791420658 (64 shards) lost shards 27 and 62 to this
  // deadline once their discovery pass outgrew thirty minutes (shard 27 held
  // 81 sources, shard 62 twelve with heavy store graphs).  The 96-shard plan
  // gives each shard fewer sources, but the initial run is bounded by the test
  // graph of its heaviest source, so the deadline is doubled to sixty minutes;
  // the 255-minute shard deadline still bounds the whole job.
  dryRunTimeoutMinutes: 60,
  timeoutFactor: 2,
}
