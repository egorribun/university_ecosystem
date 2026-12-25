import assert from "node:assert/strict"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { cpus, tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"

import routePolicyConfig from "./lhci-route-policy-config.cjs"
import {
  classifyLhciPath,
  assertLhciRoutePolicy,
  evaluateLhciRoutePolicy,
  LHCI_DEFAULT_EXPECTED_PATHS,
  normalizeLhciPath,
  parseRobotsDisallows,
  robotsDisallowsPath,
} from "./lhci-route-policy.mjs"

test("default Lighthouse paths target prepared static route directories directly", () => {
  assert.deepEqual(LHCI_DEFAULT_EXPECTED_PATHS, [
    "/",
    "/login/",
    "/dashboard/",
    "/news/",
    "/schedule/",
    "/events/",
    "/activity/",
    "/map/",
    "/messenger/",
    "/404/",
  ])
})

const ROBOTS = `User-agent: *
Disallow: /api/
Disallow: /news
Disallow: /admin/
Disallow: /dashboard
Disallow: /events
Disallow: /activity
Disallow: /map
Disallow: /messenger
Disallow: /profile
Disallow: /schedule
Disallow: /settings
`

function report(pathname, { seo = 1, crawl = 1, source = "/robots.txt" } = {}) {
  const finalUrl = `https://example.test${pathname}`
  return {
    finalUrl,
    requestedUrl: finalUrl,
    categories: { seo: { score: seo } },
    audits: {
      "http-status-code": {
        score: pathname.startsWith("/404") ? 0 : 1,
        displayValue: pathname.startsWith("/404") ? "404" : "200",
      },
      "is-crawlable": {
        score: crawl,
        details: {
          items: source ? [{ source: { url: `https://example.test${source}` } }] : [],
        },
      },
    },
  }
}

test("route classification is explicit and prefix-aware", () => {
  assert.equal(classifyLhciPath("/"), "public")
  assert.equal(classifyLhciPath("/404/"), "not-found")
  assert.equal(classifyLhciPath("/news/"), "protected")
  assert.equal(classifyLhciPath("/news/42"), "protected")
  assert.equal(classifyLhciPath("/reset-password/token"), "public")
  assert.equal(classifyLhciPath("/dashboard/"), "protected")
  assert.equal(classifyLhciPath("/admin/settings"), "protected")
  assert.equal(classifyLhciPath("/dashboarding"), "unknown")
})

test("LHCI_URLS segments normalize into route-policy paths", () => {
  assert.deepEqual(["404", "/404/", "", "schedule"].map(normalizeLhciPath), [
    "/404",
    "/404/",
    "/",
    "/schedule",
  ])
})

test("the LHCI matrix URL pattern covers query strings without matching lookalike routes", () => {
  const pattern = new RegExp(routePolicyConfig.publicSeoUrlPattern)
  assert.equal(pattern.test("https://example.test/login?next=%2Fdashboard"), true)
  assert.equal(pattern.test("https://example.test/reset-password/token#form"), true)
  assert.equal(pattern.test("https://example.test/newsletter"), false)
})

test("robots parser uses wildcard group and normalizes trailing slashes", () => {
  const rules = parseRobotsDisallows("User-agent: Googlebot\nDisallow: /dashboard\n\n" + ROBOTS)

  assert.equal(robotsDisallowsPath("/dashboard", rules), true)
  assert.equal(robotsDisallowsPath("/dashboard/metrics", rules), true)
  assert.equal(robotsDisallowsPath("/dashboarding", rules), false)
  assert.equal(robotsDisallowsPath("/admin", rules), true)
})

test("robots parser does not merge a wildcard group after Allow-only directives", () => {
  const rules = parseRobotsDisallows(`User-agent: *
Allow: /
User-agent: EvilBot
Disallow: /admin
`)

  assert.equal(robotsDisallowsPath("/admin", rules), false)
})

test("robots parser keeps malformed lines from crossing user-agent groups", () => {
  const rules = parseRobotsDisallows(`User-agent: *
foo
User-agent: EvilBot
Disallow: /settings
`)

  assert.equal(robotsDisallowsPath("/settings", rules), false)
})

test("public routes require SEO floor and crawlability", () => {
  const outcome = evaluateLhciRoutePolicy([report("/login")], {
    robotsText: ROBOTS,
    expectedPaths: ["/login"],
  })
  assert.deepEqual(outcome.violations, [])

  const lowSeo = evaluateLhciRoutePolicy([report("/login", { seo: 0.89 })], {
    robotsText: ROBOTS,
    expectedPaths: ["/login"],
  })
  assert.equal(lowSeo.violations.length, 1)
  assert.match(lowSeo.violations[0], /SEO score 0\.89/u)

  const blocked = evaluateLhciRoutePolicy([report("/login", { crawl: 0 })], {
    robotsText: ROBOTS,
    expectedPaths: ["/login"],
  })
  assert.equal(blocked.violations.length, 1)
  assert.match(blocked.violations[0], /must be crawlable/u)
})

test("the not-found route keeps a genuine 404 contract without public SEO scoring", () => {
  const outcome = evaluateLhciRoutePolicy([report("/404", { crawl: 0 })], {
    robotsText: ROBOTS,
    expectedPaths: ["/404"],
  })
  assert.deepEqual(outcome.violations, [])
  assert.equal(outcome.results[0]?.classification, "not-found")

  const wrongStatusReport = report("/404", { crawl: 0 })
  wrongStatusReport.audits["http-status-code"] = { score: 0, displayValue: "500" }
  const wrongStatus = evaluateLhciRoutePolicy([wrongStatusReport], {
    robotsText: ROBOTS,
    expectedPaths: ["/404"],
  })
  assert.match(wrongStatus.violations.join("\n"), /must preserve HTTP 404 status/u)

  const crawlable = evaluateLhciRoutePolicy([report("/404", { crawl: 1 })], {
    robotsText: ROBOTS,
    expectedPaths: ["/404"],
  })
  assert.match(crawlable.violations.join("\n"), /must not be crawlable/u)
})

test("protected routes require a robots.txt block and source attribution", () => {
  const outcome = evaluateLhciRoutePolicy([report("/dashboard/", { crawl: 0 })], {
    robotsText: ROBOTS,
    expectedPaths: ["/dashboard"],
  })
  assert.deepEqual(outcome.violations, [])

  const crawlable = evaluateLhciRoutePolicy([report("/dashboard", { crawl: 1 })], {
    robotsText: ROBOTS,
    expectedPaths: ["/dashboard"],
  })
  assert.equal(crawlable.violations.length, 1)
  assert.match(crawlable.violations.join("\n"), /must be blocked/u)

  const metaBlocked = evaluateLhciRoutePolicy(
    [report("/dashboard", { crawl: 0, source: "/index.html" })],
    { robotsText: ROBOTS, expectedPaths: ["/dashboard"] }
  )
  assert.equal(metaBlocked.violations.length, 1)
  assert.match(metaBlocked.violations[0], /not blocked by robots\.txt/u)

  const foreignRobots = evaluateLhciRoutePolicy(
    [
      {
        ...report("/dashboard", { crawl: 0 }),
        audits: {
          "is-crawlable": {
            score: 0,
            details: { items: [{ source: { url: "https://attacker.test/robots.txt" } }] },
          },
        },
      },
    ],
    { robotsText: ROBOTS, expectedPaths: ["/dashboard"] }
  )
  assert.equal(foreignRobots.violations.length, 1)
  assert.match(foreignRobots.violations[0], /not blocked by robots\.txt/u)
})

test("unknown routes and invalid robots policy fail closed", () => {
  const unknown = evaluateLhciRoutePolicy([report("/unexpected")], {
    robotsText: ROBOTS,
    expectedPaths: ["/unexpected"],
  })
  assert.equal(unknown.violations.length, 1)
  assert.match(unknown.violations[0], /ungoverned Lighthouse route/u)

  const noWildcard = evaluateLhciRoutePolicy([report("/dashboard", { crawl: 0 })], {
    robotsText: "User-agent: Googlebot\nDisallow: /dashboard\n",
    expectedPaths: ["/dashboard"],
  })
  assert.ok(noWildcard.violations.length > 2)
  assert.match(noWildcard.violations[0], /no User-agent: \*/u)

  const missingPrefix = evaluateLhciRoutePolicy([report("/news")], {
    robotsText: "User-agent: *\nDisallow: /dashboard\n",
    expectedPaths: ["/news"],
  })
  assert.match(
    missingPrefix.violations.join("\n"),
    /does not disallow configured protected prefix \/events/u
  )
})

test("empty and malformed report input is represented as a violation", () => {
  const empty = evaluateLhciRoutePolicy([], { robotsText: ROBOTS })
  assert.ok(empty.violations.length > 1)
  assert.match(empty.violations.join("\n"), /no Lighthouse LHR/u)

  const malformed = evaluateLhciRoutePolicy([{ finalUrl: "not-a-url" }], {
    robotsText: ROBOTS,
    expectedPaths: ["/news"],
  })
  assert.ok(malformed.violations.length > 1)
  assert.match(malformed.violations.join("\n"), /absolute URL/u)

  const redacted = evaluateLhciRoutePolicy([{ finalUrl: "not-a-url?token=do-not-log" }], {
    robotsText: ROBOTS,
    expectedPaths: ["/news"],
  })
  assert.doesNotMatch(redacted.violations.join("\n"), /do-not-log/u)

  const missingAudit = evaluateLhciRoutePolicy(
    [
      {
        finalUrl: "https://example.test/login",
        requestedUrl: "https://example.test/login",
        categories: { seo: { score: 1 } },
      },
    ],
    { robotsText: ROBOTS, expectedPaths: ["/login"] }
  )
  assert.ok(missingAudit.violations.length > 1)
  assert.match(missingAudit.violations.join("\n"), /is-crawlable audit/u)
  assert.match(missingAudit.violations.join("\n"), /must be crawlable/u)
})

test("route inventory rejects partial collections and honors the index route redirect", () => {
  const partial = evaluateLhciRoutePolicy([report("/news")], {
    robotsText: ROBOTS,
    expectedPaths: ["/news", "/events"],
  })
  assert.match(partial.violations.join("\n"), /expected Lighthouse route \/events/u)

  const redirected = {
    ...report("/dashboard", { crawl: 0 }),
    requestedUrl: "https://example.test/",
  }
  const complete = evaluateLhciRoutePolicy([redirected], {
    robotsText: ROBOTS,
    expectedPaths: ["/"],
  })
  assert.deepEqual(complete.violations, [])
})

test("protected-to-login redirects do not satisfy route completeness", () => {
  const redirected = {
    ...report("/login"),
    requestedUrl: "https://example.test/news/?token=do-not-log",
  }
  const outcome = evaluateLhciRoutePolicy([redirected, report("/events", { crawl: 0 })], {
    robotsText: ROBOTS,
    expectedPaths: ["/news", "/events"],
    expectedRuns: 1,
  })

  assert.match(outcome.violations.join("\n"), /requested and final Lighthouse paths do not match/u)
  assert.match(
    outcome.violations.join("\n"),
    /expected Lighthouse route \/news has 0 report\(s\); expected 1/u
  )
  assert.doesNotMatch(outcome.violations.join("\n"), /do-not-log/u)
})

test("direct protected route reports pass when requested and final paths match", () => {
  const outcome = evaluateLhciRoutePolicy([report("/news/", { crawl: 0 })], {
    robotsText: ROBOTS,
    expectedPaths: ["/news"],
    expectedRuns: 1,
  })

  assert.deepEqual(outcome.violations, [])
})

test("requested and final Lighthouse URLs must have the same origin", () => {
  const crossOrigin = {
    ...report("/news", { crawl: 0 }),
    requestedUrl: "https://other.example.test/news",
  }
  const outcome = evaluateLhciRoutePolicy([crossOrigin], {
    robotsText: ROBOTS,
    expectedPaths: ["/news"],
    expectedRuns: 1,
  })

  assert.match(
    outcome.violations.join("\n"),
    /requested and final Lighthouse URLs have different origins/u
  )
  assert.match(
    outcome.violations.join("\n"),
    /expected Lighthouse route \/news has 0 report\(s\); expected 1/u
  )
  assert.doesNotMatch(outcome.violations.join("\n"), /other\.example/u)
})

test("run-count contract rejects partial Lighthouse evidence", () => {
  const complete = evaluateLhciRoutePolicy(
    [
      report("/login"),
      report("/login"),
      report("/404", { crawl: 0 }),
      report("/404", { crawl: 0 }),
    ],
    {
      robotsText: ROBOTS,
      expectedPaths: ["/login", "/404"],
      expectedRuns: 2,
    }
  )
  assert.deepEqual(complete.violations, [])

  const partial = evaluateLhciRoutePolicy([report("/login"), report("/404", { crawl: 0 })], {
    robotsText: ROBOTS,
    expectedPaths: ["/login", "/404"],
    expectedRuns: 2,
  })
  assert.match(
    partial.violations.join("\n"),
    /expected Lighthouse route \/login has 1 report\(s\); expected 2/u
  )
})

test("the CLI reader rejects empty and malformed report directories", async () => {
  const robotsPath = new URL("../public/robots.txt", import.meta.url)
  const reportsDir = await mkdtemp(path.join(tmpdir(), "lhci-route-policy-test-"))
  try {
    await assert.rejects(
      assertLhciRoutePolicy({ reportsDir, robotsPath }),
      /No Lighthouse LHR reports found/u
    )

    await writeFile(path.join(reportsDir, "assertion-results.json"), "{}", "utf8")
    await assert.rejects(
      assertLhciRoutePolicy({ reportsDir, robotsPath }),
      /No Lighthouse LHR reports found/u
    )

    await writeFile(path.join(reportsDir, "lhr-0.json"), "{malformed", "utf8")
    await assert.rejects(
      assertLhciRoutePolicy({ reportsDir, robotsPath }),
      /Unable to parse Lighthouse report/u
    )
  } finally {
    await rm(reportsDir, { recursive: true, force: true })
  }
})

// The sidecar describes configuration only; it is not a Lighthouse result.
test("Lighthouse evidence safely identifies the checkout and actual configuration", async () => {
  const { existsSync } = await import("node:fs")
  const { readFile } = await import("node:fs/promises")
  const { execFileSync } = await import("node:child_process")
  const moduleUrl = new URL("./lhci-run-evidence.mjs", import.meta.url)
  assert.ok(existsSync(moduleUrl), "Lighthouse evidence writer must exist")
  const { writeLhciRunEvidence } = await import(moduleUrl)
  const dir = await mkdtemp(path.join(tmpdir(), "lhci-run-evidence-test-"))
  try {
    execFileSync("git", ["init", "--quiet", dir])
    execFileSync("git", ["-C", dir, "config", "core.autocrlf", "false"])
    await writeFile(path.join(dir, "tracked.txt"), "checked-in\n")
    execFileSync("git", ["-C", dir, "add", "tracked.txt"])
    const tree = execFileSync("git", ["-C", dir, "write-tree"], { encoding: "utf8" }).trim()
    const sha = execFileSync(
      "git",
      [
        "-C",
        dir,
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.invalid",
        "commit-tree",
        tree,
        "-m",
        "fixture",
      ],
      { encoding: "utf8" }
    ).trim()
    execFileSync("git", ["-C", dir, "update-ref", "HEAD", sha])
    const reportsDir = path.join(dir, "reports")
    const config = {
      ci: {
        collect: {
          numberOfRuns: 3,
          url: [
            `https://${["user", "name"].join("")}:${["pass", "word"].join("")}@example.invalid/profile?token=private#hidden`,
            "/settings/",
            "/news/private-record",
          ],
          chromePath: "/private/browser/path",
          settings: {
            chromeFlags: "--no-sandbox --secret=secret-flag",
            throttlingMethod: "devtools",
            emulatedFormFactor: "mobile",
            ignoreStatusCode: true,
            maxWaitForFcp: 45000,
            maxWaitForLoad: 60000,
            budgetPath: "/private/budget/path",
          },
        },
        assert: {
          assertMatrix: [
            {
              matchingUrlPattern: ".*",
              assertions: { "categories:performance": ["error", { minScore: 0.95 }] },
            },
            {
              matchingUrlPattern: "secret-pattern",
              assertions: { "secret-assertion": ["error", { minScore: 0.9 }] },
            },
          ],
        },
      },
    }
    await writeLhciRunEvidence({
      reportsDir,
      checkoutDir: dir,
      config,
      previewKind: "remote",
      githubSha: sha,
    })
    const raw = await readFile(path.join(reportsDir, "lhci-run-evidence.json"), "utf8")
    const evidence = JSON.parse(raw)
    assert.equal(evidence.kind, "configuration-only")
    assert.equal(evidence.collect.settings.ignoreStatusCode, true)
    assert.deepEqual(evidence.source, {
      checkout_sha: sha,
      tracked_files_clean: true,
      github_event_matches_checkout: true,
    })
    assert.deepEqual(evidence.runtime, {
      host: {
        platform: process.platform,
        arch: process.arch,
        cpu_count: cpus().length,
      },
      node_version: process.version,
    })
    assert.equal(evidence.preview_mode, "remote")
    assert.deepEqual(evidence.routes, ["/profile", "/settings", "[redacted]"])
    assert.equal(evidence.collect.number_of_runs, 3)
    assert.equal(evidence.collect.settings.emulatedFormFactor, "mobile")
    assert.deepEqual(evidence.collect.settings.chromeFlags, ["--no-sandbox"])
    assert.equal(evidence.collect.settings.other_chrome_flags, 1)
    assert.equal(evidence.collect.settings.budget_file, null)
    assert.deepEqual(evidence.assertions[0].rules["categories:performance"], [
      "error",
      { minScore: 0.95 },
    ])
    assert.equal("metrics" in evidence, false)
    assert.equal("success" in evidence, false)
    await assert.rejects(
      assertLhciRoutePolicy({
        reportsDir,
        robotsText: ROBOTS,
        expectedPaths: ["/profile"],
        expectedRuns: 3,
      }),
      /No Lighthouse LHR reports found/u
    )
    assert.doesNotMatch(raw, /password|username|private|secret|example\.invalid/u)
    config.ci.collect.settings.budgetPath = path.resolve(dir, "..", "budget.json")
    await writeLhciRunEvidence({
      reportsDir,
      checkoutDir: dir,
      config,
      previewKind: "remote",
      githubSha: sha,
    })
    const withBudget = JSON.parse(
      await readFile(path.join(reportsDir, "lhci-run-evidence.json"), "utf8")
    )
    assert.equal(withBudget.collect.settings.budget_file, "budget.json")
    await writeFile(path.join(dir, "tracked.txt"), "modified\n")
    await writeLhciRunEvidence({
      reportsDir,
      checkoutDir: dir,
      config,
      previewKind: "static",
      githubSha: "0000000000000000000000000000000000000000",
    })
    const dirty = JSON.parse(
      await readFile(path.join(reportsDir, "lhci-run-evidence.json"), "utf8")
    )
    assert.equal(dirty.source.tracked_files_clean, false)
    assert.equal(dirty.source.github_event_matches_checkout, false)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("Lighthouse evidence leaves missing checkout identity unknown", async () => {
  const { readFile } = await import("node:fs/promises")
  const { writeLhciRunEvidence } = await import("./lhci-run-evidence.mjs")
  const dir = await mkdtemp(path.join(tmpdir(), "lhci-evidence-no-repository-"))
  try {
    const config = {
      ci: {
        collect: { numberOfRuns: 3, url: ["/login"], settings: { chromeFlags: "" } },
        assert: { assertMatrix: [] },
      },
    }
    await writeLhciRunEvidence({ reportsDir: dir, checkoutDir: dir, config, previewKind: "static" })
    const evidence = JSON.parse(await readFile(path.join(dir, "lhci-run-evidence.json"), "utf8"))
    assert.equal(evidence.collect.settings.ignoreStatusCode, null)
    assert.deepEqual(evidence.source, {
      checkout_sha: null,
      tracked_files_clean: null,
      github_event_matches_checkout: null,
    })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
