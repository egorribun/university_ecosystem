import { execFileSync } from "node:child_process"
import { mkdir, writeFile } from "node:fs/promises"
import { cpus } from "node:os"
import path from "node:path"

import routePolicyConfig from "./lhci-route-policy-config.cjs"

const SAFE_ROUTES = new Set([
  ...routePolicyConfig.publicSeoPathPrefixes,
  ...routePolicyConfig.notFoundPathPrefixes,
  ...routePolicyConfig.protectedRoutePrefixes,
])
const SAFE_FLAGS = new Set([
  "--no-sandbox",
  "--disable-dev-shm-usage",
  "--allow-insecure-localhost",
  "--ignore-certificate-errors",
  "--test-type",
  "--headless=new",
])
const SAFE_RULES = new Set([
  "categories:performance",
  "categories:accessibility",
  "categories:best-practices",
  "categories:seo",
  "largest-contentful-paint",
  "total-blocking-time",
  "cumulative-layout-shift",
])

function routeOnly(value) {
  try {
    const pathname = new URL(value, "http://localhost").pathname.replace(/\/+$/u, "") || "/"
    return SAFE_ROUTES.has(pathname) ? pathname : "[redacted]"
  } catch {
    return "[redacted]"
  }
}

function sourceIdentity(checkoutDir, githubSha) {
  let checkoutSha = null
  let trackedFilesClean = null
  try {
    const options = { cwd: checkoutDir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }
    const output = execFileSync("git", ["rev-parse", "--verify", "HEAD"], options).trim()
    if (/^[0-9a-f]{40}$/u.test(output)) checkoutSha = output
    trackedFilesClean =
      execFileSync("git", ["status", "--porcelain", "--untracked-files=no"], options).trim() === ""
  } catch {
    // An unavailable Git checkout is represented as unknown, not as clean or passing.
  }
  const validEventSha = typeof githubSha === "string" && /^[0-9a-f]{40}$/u.test(githubSha)
  return {
    checkout_sha: checkoutSha,
    tracked_files_clean: trackedFilesClean,
    github_event_matches_checkout: checkoutSha && validEventSha ? checkoutSha === githubSha : null,
  }
}

function sanitizedAssertions(matrix) {
  return matrix.map(({ matchingUrlPattern, assertions }) => {
    const rules = {}
    for (const [name, [severity, parameters]] of Object.entries(assertions)) {
      if (!SAFE_RULES.has(name)) continue
      const safeParameters = {}
      for (const key of ["minScore", "maxNumericValue"]) {
        if (Number.isFinite(parameters?.[key])) safeParameters[key] = parameters[key]
      }
      if (["median", "optimistic", "pessimistic"].includes(parameters?.aggregationMethod)) {
        safeParameters.aggregationMethod = parameters.aggregationMethod
      }
      rules[name] = [
        ["error", "warn", "off"].includes(severity) ? severity : "[redacted]",
        safeParameters,
      ]
    }
    return {
      scope:
        matchingUrlPattern === ".*"
          ? "all"
          : matchingUrlPattern === routePolicyConfig.publicSeoUrlPattern
            ? "public"
            : "other",
      rules,
    }
  })
}

/** Write configuration metadata only; the existing LHR and assertion checks remain authoritative. */
export async function writeLhciRunEvidence({
  reportsDir,
  checkoutDir,
  config,
  previewKind,
  githubSha,
}) {
  const collect = config.ci.collect
  const settings = collect.settings
  const flags = settings.chromeFlags.split(/\s+/u).filter(Boolean)
  const evidence = {
    schema_version: 1,
    kind: "configuration-only",
    source: sourceIdentity(checkoutDir, githubSha),
    runtime: {
      host: {
        platform: process.platform,
        arch: process.arch,
        cpu_count: cpus().length,
      },
      node_version: process.version,
    },
    preview_mode: ["static", "ssr", "remote"].includes(previewKind) ? previewKind : "unknown",
    routes: collect.url.map(routeOnly),
    collect: {
      number_of_runs: Number.isInteger(collect.numberOfRuns) ? collect.numberOfRuns : null,
      settings: {
        chromeFlags: flags.filter((flag) => SAFE_FLAGS.has(flag)),
        other_chrome_flags: flags.filter((flag) => !SAFE_FLAGS.has(flag)).length,
        throttlingMethod: ["devtools", "simulate", "provided"].includes(settings.throttlingMethod)
          ? settings.throttlingMethod
          : "unknown",
        emulatedFormFactor: ["mobile", "desktop", "none"].includes(settings.emulatedFormFactor)
          ? settings.emulatedFormFactor
          : "unknown",
        ignoreStatusCode:
          typeof settings.ignoreStatusCode === "boolean" ? settings.ignoreStatusCode : null,
        budget_file:
          typeof settings.budgetPath === "string" &&
          path.resolve(settings.budgetPath) === path.resolve(checkoutDir, "..", "budget.json")
            ? "budget.json"
            : null,
        maxWaitForFcp: Number.isFinite(settings.maxWaitForFcp) ? settings.maxWaitForFcp : null,
        maxWaitForLoad: Number.isFinite(settings.maxWaitForLoad) ? settings.maxWaitForLoad : null,
      },
    },
    assertions: sanitizedAssertions(config.ci.assert.assertMatrix),
  }
  await mkdir(reportsDir, { recursive: true })
  await writeFile(
    path.join(reportsDir, "lhci-run-evidence.json"),
    `${JSON.stringify(evidence, null, 2)}\n`,
    "utf8"
  )
}
