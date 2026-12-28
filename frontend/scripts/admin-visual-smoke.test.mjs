import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { EventEmitter } from "node:events"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import vm from "node:vm"
import {
  classifyAuthenticatedAuditSummaries,
  emitAxeDiagnostics,
  summarizeAxeDiagnostics,
} from "./visual-smoke-contract.mjs"

import {
  buildAdminCaptureBasename,
  captureAdminScreenshot,
  classifyAdminPageSnapshot,
  createAdminSmokeRunDirectory,
  createAdminSmokeSidecar,
  describeAdminSmokeFatalError,
  isAdminCaptureSuccessful,
  AdminSmokeCheckError,
  loadAdminSmokeExpectations,
  parseAdminVisualCaptureMatrix,
  smokeAdminRoute,
  verifyNormalUserGetsNoAdminData,
  writeViolations,
} from "./admin-visual-smoke.mjs"
import {
  createAdminNetworkGuard,
  formatAdminSmokeViolation,
  redactAdminSmokeText,
} from "./admin-smoke-guard.mjs"

function validAdminMatrixEnvironment(outputDir) {
  return {
    VISUAL_CAPTURE_MATRIX: "1",
    VISUAL_WIDTHS: "390,768,1440",
    VISUAL_LOCALES: "en,ru",
    VISUAL_THEMES: "light,dark",
    VISUAL_HEIGHT: "800",
    SOURCE_SHA: "c".repeat(40),
    ORIGIN: "http://localhost",
    OUT_DIR: outputDir,
    TEST_EMAIL: "synthetic-admin@example.test",
    TEST_PASSWORD: randomUUID(),
  }
}

test("admin visual matrix validates private destination, source, role inputs, and dimensions", async () => {
  const temporaryRoot = await mkdtemp(path.join(os.tmpdir(), "admin-visual-matrix-"))
  const checkoutRoot = path.join(temporaryRoot, "checkout")
  const privateOutput = path.join(temporaryRoot, "private-output")
  const credentialedOrigin = new URL("https://example.test/path")
  credentialedOrigin.username = randomUUID()
  credentialedOrigin.password = randomUUID()
  try {
    const config = parseAdminVisualCaptureMatrix(validAdminMatrixEnvironment(privateOutput), {
      checkoutRoot,
    })
    assert.deepEqual(config.widths, [390, 768, 1440])
    assert.deepEqual(config.locales, ["en", "ru"])
    assert.deepEqual(config.themes, ["light", "dark"])
    assert.equal(config.height, 800)
    assert.equal(config.sourceSha, "c".repeat(40))
    assert.equal(config.evidenceKind, "real-browser-no-route-mocks")
    assert.equal(config.outputDir, privateOutput)
    assert.equal(parseAdminVisualCaptureMatrix({ VISUAL_CAPTURE_MATRIX: "0" }), null)

    const rejected = [
      [path.join(checkoutRoot, ".screenshots"), {}, /outside the checkout/u],
      [privateOutput, { VISUAL_WIDTHS: "390,200" }, /320 through 2560/u],
      [privateOutput, { VISUAL_LOCALES: "en,fr" }, /supported, unique values/u],
      [privateOutput, { VISUAL_THEMES: "system" }, /supported, unique values/u],
      [privateOutput, { SOURCE_SHA: "bad" }, /40-character/u],
      [privateOutput, { GITHUB_OUTPUT: "C:\\runner\\output" }, /must not publish/u],
      [privateOutput, { TEST_EMAIL: "" }, /explicit synthetic admin TEST_EMAIL/u],
      [privateOutput, { ORIGIN: credentialedOrigin.toString() }, /clean HTTP\(S\) origin/u],
    ]
    for (const [outputDir, overrides, message] of rejected) {
      assert.throws(
        () =>
          parseAdminVisualCaptureMatrix(
            { ...validAdminMatrixEnvironment(outputDir), ...overrides },
            { checkoutRoot }
          ),
        message
      )
    }
  } finally {
    await rm(temporaryRoot, { recursive: true, force: true })
  }
})

test("admin capture filenames preserve baseline names and isolate width variants", () => {
  assert.equal(buildAdminCaptureBasename("/admin/audit", "ru", "dark"), "admin_audit_ru_dark")
  assert.equal(
    buildAdminCaptureBasename("/admin/audit", "ru", "dark", { width: 390 }),
    "admin_audit_ru_dark_w390"
  )
})

test("admin smoke rejects a login redirect even when the response is successful", () => {
  const result = classifyAdminPageSnapshot({
    routePath: "/admin/audit",
    finalUrl: "http://localhost/login?redirect=%2Fadmin%2Faudit",
    hasMainLandmark: true,
    hasAdminTheme: false,
    locale: "en",
    documentLanguage: "en",
    headingText: "Sign in",
  })

  assert.equal(result.ready, false)
  assert.equal(result.routeMatches, false)
  assert.equal(result.hasExpectedHeading, false)
})

test("admin smoke accepts only the requested admin page and its expected heading", () => {
  const result = classifyAdminPageSnapshot({
    routePath: "/admin/audit",
    finalUrl: "http://localhost/admin/audit",
    hasMainLandmark: true,
    hasAdminTheme: true,
    locale: "en",
    documentLanguage: "en",
    headingText: "Secure Audit Logs",
  })

  assert.deepEqual(result, {
    ready: true,
    routeMatches: true,
    hasMainLandmark: true,
    hasAdminTheme: true,
    localeMatches: true,
    hasExpectedHeading: true,
  })
})

test("admin smoke recognizes the requested locale heading for each configured admin page", () => {
  const pages = [
    ["/admin/audit", "Secure Audit Logs", "Защищённый аудит"],
    ["/admin/feature-flags", "Feature Flag Diagnostics", "Диагностика флагов функций"],
    ["/admin/notifications", "Notifications", "Уведомления"],
    ["/admin/stories", "Stories management", "Управление сторис"],
    ["/admin/users", "Users", "Пользователи"],
  ]

  for (const [routePath, englishHeading, russianHeading] of pages) {
    for (const [locale, headingText] of [
      ["en", englishHeading],
      ["ru", russianHeading],
    ]) {
      assert.equal(
        classifyAdminPageSnapshot({
          routePath,
          finalUrl: `http://localhost${routePath}`,
          hasMainLandmark: true,
          hasAdminTheme: true,
          locale,
          documentLanguage: locale,
          headingText,
        }).ready,
        true,
        `${routePath} should match its ${locale} page heading`
      )
    }
  }
})

test("admin smoke rejects a heading from the wrong locale and mismatched document language", () => {
  const snapshot = {
    routePath: "/admin/audit",
    finalUrl: "http://localhost/admin/audit",
    hasMainLandmark: true,
    hasAdminTheme: true,
    locale: "ru",
    documentLanguage: "en",
    headingText: "Secure Audit Logs",
  }

  const wrongHeading = classifyAdminPageSnapshot({ ...snapshot, documentLanguage: "ru" })
  assert.equal(wrongHeading.ready, false)
  assert.equal(wrongHeading.localeMatches, true)
  assert.equal(wrongHeading.hasExpectedHeading, false)

  const wrongDocumentLanguage = classifyAdminPageSnapshot({
    ...snapshot,
    headingText: "Защищённый аудит",
  })
  assert.equal(wrongDocumentLanguage.ready, false)
  assert.equal(wrongDocumentLanguage.localeMatches, false)
})

test("admin smoke requires both the main landmark and admin theme scope", () => {
  const route = "/admin/audit"
  const snapshot = {
    routePath: route,
    finalUrl: `http://localhost${route}`,
    headingText: "Secure Audit Logs",
    hasMainLandmark: true,
    hasAdminTheme: true,
    locale: "en",
    documentLanguage: "en",
  }

  assert.equal(classifyAdminPageSnapshot({ ...snapshot, hasMainLandmark: false }).ready, false)
  assert.equal(classifyAdminPageSnapshot({ ...snapshot, hasAdminTheme: false }).ready, false)
})

test("admin smoke rejects a different admin page at a valid admin URL", () => {
  const result = classifyAdminPageSnapshot({
    routePath: "/admin/audit",
    finalUrl: "http://localhost/admin/users",
    hasMainLandmark: true,
    hasAdminTheme: true,
    locale: "en",
    documentLanguage: "en",
    headingText: "Users",
  })

  assert.equal(result.ready, false)
  assert.equal(result.routeMatches, false)
  assert.equal(result.hasExpectedHeading, false)
})

test("admin smoke rejects the expected path on a different origin", () => {
  const result = classifyAdminPageSnapshot({
    routePath: "/admin/audit",
    finalUrl: "https://foreign.example/admin/audit",
    expectedOrigin: "http://localhost",
    hasMainLandmark: true,
    hasAdminTheme: true,
    locale: "en",
    documentLanguage: "en",
    headingText: "Secure Audit Logs",
  })

  assert.equal(result.ready, false)
  assert.equal(result.routeMatches, false)
})

test("admin smoke never captures a screenshot until the page identity checks pass", async () => {
  const screenshots = []
  const page = {
    async screenshot(options) {
      screenshots.push(options)
    },
  }
  const invalidPage = classifyAdminPageSnapshot({
    routePath: "/admin/audit",
    finalUrl: "http://localhost/login",
    hasMainLandmark: false,
    hasAdminTheme: false,
    locale: "en",
    documentLanguage: "en",
    headingText: "Sign in",
  })

  assert.equal(await captureAdminScreenshot(page, invalidPage, { path: "login.png" }), null)
  assert.deepEqual(screenshots, [])

  const validPage = classifyAdminPageSnapshot({
    routePath: "/admin/audit",
    finalUrl: "http://localhost/admin/audit",
    hasMainLandmark: true,
    hasAdminTheme: true,
    locale: "ru",
    documentLanguage: "ru",
    headingText: "Защищённый аудит",
  })

  assert.equal(
    await captureAdminScreenshot(page, validPage, { path: "admin-audit.png" }),
    "admin-audit.png"
  )
  assert.deepEqual(screenshots, [{ path: "admin-audit.png" }])
})

test("monitoring success requires bootstrap status, ready page, and an actual screenshot", () => {
  const passed = {
    locale: "en",
    bootstrapPath: "/dashboard",
    bootstrapHttpStatus: 200,
    adminRoleConfirmed: true,
    pageReadiness: { ready: true, hasSeededData: true },
    screenshotPath: ".screenshots/admin-visual-smoke/run-123/audit_en_light.png",
    redirectedToLogin: false,
  }
  assert.equal(isAdminCaptureSuccessful(passed), true)
  assert.equal(isAdminCaptureSuccessful({ ...passed, pageReadiness: { ready: false } }), false)
  assert.equal(isAdminCaptureSuccessful({ ...passed, screenshotPath: null }), false)
  assert.equal(isAdminCaptureSuccessful({ ...passed, bootstrapHttpStatus: 500 }), false)
  assert.equal(isAdminCaptureSuccessful({ ...passed, adminRoleConfirmed: false }), false)
  assert.equal(isAdminCaptureSuccessful({ ...passed, bootstrapPath: "/login" }), false)
  assert.equal(
    isAdminCaptureSuccessful({
      ...passed,
      pageReadiness: { ready: true, hasSeededData: true, viewportMatches: false },
    }),
    false
  )
  assert.equal(isAdminCaptureSuccessful({ ...passed, pageReadiness: { ready: true } }), false)
  assert.equal(
    isAdminCaptureSuccessful({
      ...passed,
      pageReadiness: { ready: true, hasSeededData: true, themeMatches: false },
    }),
    false
  )
})

test("admin matrix sidecar binds evidence kind, source, and actual viewport dimensions", () => {
  const report = createAdminSmokeSidecar({
    routePath: "/admin/audit",
    locale: "ru",
    theme: "dark",
    bootstrapPath: "/dashboard",
    bootstrapHttpStatus: 200,
    finalUrl: "http://localhost/admin/audit?private=1",
    documentLanguage: "ru",
    redirectedToLogin: false,
    adminRoleConfirmed: true,
    pageReadiness: {
      ready: true,
      routeMatches: true,
      localeMatches: true,
      themeMatches: true,
      viewportMatches: true,
    },
    screenshotPath: "admin_audit_ru_dark_w390.png",
    consoleErrorCount: 0,
    hydrationErrorCount: 0,
    networkRequestCount: 3,
    width: 390,
    height: 800,
    sourceSha: "d".repeat(40),
    captureMode: "admin-live-visual-matrix",
  })
  assert.deepEqual(report.viewport, { width: 390, height: 800 })
  assert.equal(report.sourceSha, "d".repeat(40))
  assert.equal(report.captureMode, "admin-live-visual-matrix")
  assert.equal(report.evidenceKind, "real-browser-no-route-mocks")
  assert.equal(report.screenshotPath, "admin_audit_ru_dark_w390.png")
  assert.doesNotMatch(JSON.stringify(report), /private=1|admin@university\.dev|"sub"|"jti"/u)
})

test("published sidecars contain sanitized evidence without identity or raw console data", () => {
  const report = createAdminSmokeSidecar({
    routePath: "/admin/audit",
    locale: "ru",
    theme: "dark",
    bootstrapPath: "/dashboard",
    bootstrapHttpStatus: 200,
    finalUrl: "http://localhost/admin/audit?email=admin%40university.dev",
    documentLanguage: "ru",
    redirectedToLogin: false,
    adminRoleConfirmed: true,
    pageReadiness: { ready: true, routeMatches: true, localeMatches: true },
    screenshotPath: ".screenshots/admin-visual-smoke/run-123/audit_ru_dark.png",
    consoleErrorCount: 1,
    hydrationErrorCount: 0,
    networkRequestCount: 4,
    navigationError: new Error("raw console detail admin@university.dev sub=secret jti=secret"),
    profile: { email: "admin@university.dev", role: "admin" },
    jwtPayload: { sub: "secret-subject", jti: "secret-token-id" },
    consoleMessages: [{ text: "raw console detail" }],
  })
  const serialized = JSON.stringify(report)

  assert.equal(report.bootstrapPath, "/dashboard")
  assert.equal(report.bootstrapHttpStatus, 200)
  assert.equal(report.finalPath, "/admin/audit")
  assert.equal(report.locale, "ru")
  assert.equal(report.documentLanguage, "ru")
  assert.equal(report.screenshotPath, "audit_ru_dark.png")
  assert.equal(report.navigationError, "navigation_failed")
  assert.doesNotMatch(
    serialized,
    /admin@university\.dev|secret-subject|secret-token-id|raw console detail|"sub"|"jti"/u
  )
})

test("each smoke run gets a fresh directory without touching prior output", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "admin-smoke-contract-"))
  try {
    const previousOutput = path.join(root, "legacy.png")
    await writeFile(previousOutput, "user-owned output")

    const firstRun = await createAdminSmokeRunDirectory(root)
    const secondRun = await createAdminSmokeRunDirectory(root)

    assert.notEqual(firstRun, secondRun)
    assert.match(path.basename(firstRun), /^run-/u)
    assert.match(path.basename(secondRun), /^run-/u)
    assert.equal(await readFile(previousOutput, "utf8"), "user-owned output")
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("admin smoke workflow summarizes all locale/theme captures and uploads only the current run", async () => {
  const workflow = await readFile(
    new URL("../../.github/workflows/admin-smoke-monitoring.yml", import.meta.url),
    "utf8"
  )

  assert.match(workflow, /5 admin routes × 2 locales × 2 themes = 20 expected/u)
  assert.match(workflow, /Bootstrap \/dashboard HTTP/u)
  assert.match(workflow, /r\.pageReadiness\?\.ready\s*===\s*true/u)
  assert.match(workflow, /Boolean\(r\.screenshotPath\)/u)
  assert.match(workflow, /r\.bootstrapPath\s*!==\s*"\/dashboard"/u)
  assert.match(workflow, /r\.adminRoleConfirmed\s*===\s*true/u)
  assert.match(workflow, /steps\.smoke\.outputs\.artifact_dir/u)
  assert.match(workflow, /real browser-context login with the seeded admin/u)
  assert.match(workflow, /default[\s\S]*?feature branch is not an active scheduled workflow/u)
  assert.doesNotMatch(workflow, /path:\s*frontend\/\.screenshots\/admin-visual-smoke\s*$/mu)
  assert.doesNotMatch(workflow, /(?:Wave\s+\d+|W\d{3}|AUDIT_WAVE|PR #\d+|cherry-pick)/iu)
})

test("live smoke sets each supported locale before dashboard bootstrap and admin routes", async () => {
  const source = await readFile(new URL("./admin-visual-smoke.mjs", import.meta.url), "utf8")

  assert.match(source, /const LOCALES = \["en", "ru"\]/u)
  assert.match(source, /name: "ue:language"/u)
  assert.match(source, /localStorage\.setItem\("ue:language", language\)/u)
  assert.match(
    source,
    /for \(const locale of locales\)[\s\S]*?setSmokeLocale\(page, locale[\s\S]*?bootstrapAdminSession\(page, locale\)[\s\S]*?for \(const route of ADMIN_ROUTES\)[\s\S]*?for \(const theme of themes\)[\s\S]*?smokeAdminRoute\(\s*page,\s*route,\s*locale,\s*theme/u
  )
})

test("matrix preflight runs before network/browser work and matrix filenames avoid baseline collisions", async () => {
  const source = await readFile(new URL("./admin-visual-smoke.mjs", import.meta.url), "utf8")
  const mainSource = source.slice(source.indexOf("async function main()"))
  assert.ok(
    mainSource.indexOf("parseAdminVisualCaptureMatrix()") <
      mainSource.indexOf("checkJwksEndpoint()")
  )
  assert.ok(
    mainSource.indexOf("parseAdminVisualCaptureMatrix()") < mainSource.indexOf("chromium.launch")
  )
  assert.match(source, /if \(!captureMatrix\) await publishCurrentRunPath\(runDir\)/u)
  assert.match(source, /_w\$\{captureConfig\.width\}/u)
})

test("admin smoke rejects missing or blank TEST_PASSWORD and uses the supplied runtime value", async () => {
  const { getAdminSmokeCredentials } = await import("./admin-visual-smoke.mjs")
  assert.ok(
    typeof getAdminSmokeCredentials === "function",
    "admin smoke must expose its credential validation boundary for contract tests"
  )

  assert.throws(() => getAdminSmokeCredentials({}), /TEST_PASSWORD/)
  assert.throws(() => getAdminSmokeCredentials({ TEST_PASSWORD: " \t " }), /TEST_PASSWORD/)

  const crypto = await import("node:crypto")
  const runtimePassword = crypto.randomBytes(32).toString("base64url")
  const credentials = getAdminSmokeCredentials({
    TEST_PASSWORD: runtimePassword,
  })
  assert.ok(
    credentials.password === runtimePassword,
    "admin smoke must use only the supplied transient password"
  )
})

test("admin smoke clears the password before either login failure path", async () => {
  const source = await readFile(new URL("admin-visual-smoke.mjs", import.meta.url), "utf8")
  const loginCall = source.indexOf(
    "loginResult = await performLogin(context, credentials, ownSession)"
  )
  const catchStart = source.indexOf("} catch (err) {", loginCall)
  const catchEnd = source.indexOf('\n      }\n      credentials.password = ""', catchStart)
  assert.ok(
    loginCall >= 0 && catchStart > loginCall && catchEnd > catchStart,
    "the admin login failure handler must remain identifiable"
  )

  const failureHandler = source.slice(catchStart, catchEnd)
  const statements = failureHandler
    .slice(failureHandler.indexOf("{") + 1)
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean)
  assert.equal(
    statements[0],
    'credentials.password = ""',
    "the credential must be cleared before handling login errors"
  )

  const clearIndex = failureHandler.indexOf('credentials.password = ""')
  for (const failureMarker of ["throw setVisualExitCode(err, err instanceof RS256Error ? 3 : 1)"]) {
    assert.ok(
      failureHandler.indexOf(failureMarker) > clearIndex,
      "the password must be cleared before propagating the login failure into cleanup"
    )
  }
})

test("admin smoke clears the password before JWKS failure logging and exit", async () => {
  const source = await readFile(new URL("admin-visual-smoke.mjs", import.meta.url), "utf8")
  const jwksCall = source.indexOf("jwks = await checkJwksEndpoint()")
  const catchStart = source.indexOf("} catch (err) {", jwksCall)
  const catchEnd = source.indexOf("\n\n  let browser", catchStart)
  assert.ok(
    jwksCall >= 0 && catchStart > jwksCall && catchEnd > catchStart,
    "the JWKS pre-check failure handler must remain identifiable"
  )

  const failureHandler = source.slice(catchStart, catchEnd)
  const statements = failureHandler
    .slice(failureHandler.indexOf("{") + 1)
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean)
  assert.equal(
    statements[0],
    'credentials.password = ""',
    "the credential must be cleared before JWKS errors are logged"
  )
  assert.ok(
    failureHandler.indexOf('credentials.password = ""') < failureHandler.indexOf("console.error"),
    "the password must be cleared before logging or process exit"
  )
})

test("admin smoke workflow masks a per-run password before exposing it only to seed and smoke env", async () => {
  const workflow = (
    await readFile(
      new URL("../../.github/workflows/admin-smoke-monitoring.yml", import.meta.url),
      "utf8"
    )
  ).replace(/\r\n/gu, "\n")
  const blockForId = (id) => {
    const marker = "        id: " + id + "\n"
    const markerIndex = workflow.indexOf(marker)
    if (markerIndex < 0) return ""
    const start = workflow.lastIndexOf("\n      - name:", markerIndex) + 1
    const next = workflow.indexOf("\n      - name:", markerIndex + marker.length)
    return workflow.slice(start, next < 0 ? undefined : next)
  }
  const blockForName = (name) => {
    const marker = "      - name: " + name + "\n"
    const start = workflow.indexOf(marker)
    if (start < 0) return ""
    const next = workflow.indexOf("\n      - name:", start + marker.length)
    return workflow.slice(start, next < 0 ? undefined : next)
  }

  const generationStep = blockForId("admin_smoke_password")
  assert.ok(generationStep, "workflow must generate an ephemeral smoke password")
  assert.ok(
    /secrets\.token_urlsafe\(32\)/.test(generationStep),
    "workflow must use cryptographic per-run randomness"
  )
  assert.match(
    generationStep,
    /token_urlsafe\(32\)\s*\+\s*["']!Aa0["']/u,
    "workflow passwords must include each class required by the password policy"
  )
  const maskIndex = generationStep.indexOf("::add-mask::")
  const outputIndex = generationStep.indexOf("GITHUB_OUTPUT")
  assert.ok(
    maskIndex >= 0 && outputIndex > maskIndex,
    "workflow must mask the value before writing the step output"
  )
  const passwordOutputLines = generationStep
    .split(/\r?\n/)
    .filter((line) => line.includes("$password"))
  assert.ok(
    passwordOutputLines.length === 2 &&
      passwordOutputLines[0].includes("::add-mask::") &&
      passwordOutputLines[1].includes("GITHUB_OUTPUT"),
    "generated value may only go to the mask command and transient step output"
  )

  const stepOutput = "$" + "{{ steps.admin_smoke_password.outputs.password }}"
  const demoSeedStep = blockForName("Seed demo data")
  const seedStep = blockForName("Seed demo admin user")
  const smokeStep = blockForName("Run admin smoke script")
  const artifactStep = blockForName("Upload smoke reports")
  assert.ok(
    seedStep.includes("TEST_PASSWORD: " + stepOutput),
    "the admin seeder must receive the masked password as an environment value"
  )
  const studentOutput = "$" + "{{ steps.student_password.outputs.password }}"
  assert.ok(
    demoSeedStep.includes("TEST_PASSWORD: " + studentOutput) && !demoSeedStep.includes(stepOutput),
    "base demo seeding must receive the student's password, never the admin password"
  )
  assert.ok(
    smokeStep.includes("TEST_USER_PASSWORD: " + studentOutput),
    "the access check must sign the student in with that password"
  )
  assert.ok(
    blockForId("student_password").indexOf("::add-mask::") >= 0,
    "the student password must be masked"
  )
  assert.ok(
    smokeStep.includes("TEST_PASSWORD: " + stepOutput),
    "the browser smoke must receive the same password as an environment value"
  )
  assert.ok(
    workflow.split(stepOutput).length - 1 === 2,
    "only the seed and smoke steps may receive the generated value"
  )
  const passwordEnvLines = workflow
    .split(/\r?\n/u)
    .filter((line) => /^\s*TEST_PASSWORD:/u.test(line))
  assert.ok(
    passwordEnvLines.length === 3 &&
      passwordEnvLines.every((line) =>
        /^\s*TEST_PASSWORD:\s*\$\{\{\s*steps\.(?:admin_smoke|student)_password\.outputs\.password\s*\}\}/u.test(
          line
        )
      ),
    "workflow must not store a password literal"
  )
  assert.ok(
    !/\s--(?:test-)?password(?:[=\s]|$)/i.test(workflow),
    "password must never be passed through command-line arguments"
  )
  assert.ok(
    artifactStep &&
      !artifactStep.includes("TEST_PASSWORD") &&
      !artifactStep.includes("admin_smoke_password"),
    "the generated value must not enter uploaded reports"
  )
})

const trustedIds = new Set(["color-contrast", "button-name"])
const privateText = "private@example.test?access_token=private"
const snapshot = (violations, axeError = null) => ({
  httpStatus: 200,
  redirectedToLogin: false,
  hydrationErrorCount: 0,
  axeError,
  axeViolationCount: violations.length,
  consoleErrorCount: 0,
  failedNetworkRequestCount: 0,
})

function capture(route, violations, load = () => trustedIds) {
  const lines = []
  emitAxeDiagnostics(route, violations, load, (line) => lines.push(line))
  return lines
}

test("axe diagnostics disclose only allowlisted route and rule metadata", () => {
  const violations = [
    {
      id: "color-contrast",
      impact: "serious",
      nodes: [{ html: privateText, target: [privateText], failureSummary: privateText }],
      help: privateText,
    },
  ]
  const before = JSON.stringify(violations)
  assert.deepEqual(summarizeAxeDiagnostics("/news", violations, trustedIds), {
    route: "/news",
    totalViolationCount: 1,
    omittedViolationCount: 0,
    violations: [{ id: "color-contrast", impact: "serious", nodeCount: 1 }],
  })
  assert.equal(JSON.stringify(violations), before)
  assert.equal(capture("/news", violations).length, 1)
  assert.ok(!capture("/news", violations)[0].includes(privateText))
})

test("private route and rule values are never coerced or emitted", () => {
  const hostile = {
    toString() {
      throw new Error(privateText)
    },
  }
  for (const route of [
    privateText,
    "/news?private=value",
    "/messenger/private",
    hostile,
    "x".repeat(10000),
  ]) {
    const result = summarizeAxeDiagnostics(
      route,
      [{ id: privateText, impact: privateText, nodes: { length: privateText } }],
      new Set([privateText])
    )
    assert.deepEqual(result, {
      route: "unknown-route",
      totalViolationCount: 1,
      omittedViolationCount: 0,
      violations: [{ id: "unknown-rule", impact: "unknown-impact", nodeCount: 0 }],
    })
  }
  const result = summarizeAxeDiagnostics(
    "/messenger/12345678-1234-1234-8234-123456789abc",
    [],
    trustedIds
  )
  assert.deepEqual(result, {
    route: "/messenger/:id",
    totalViolationCount: 0,
    omittedViolationCount: 0,
    violations: [],
  })
})

test("rule IDs require exact catalog membership and bounded primitive slugs", () => {
  const bounded = "a".repeat(64)
  const oversized = "a".repeat(65)
  const ids = [
    "button-name",
    "not-in-catalog",
    bounded,
    oversized,
    {
      toString() {
        throw new Error(privateText)
      },
    },
  ]
  const result = summarizeAxeDiagnostics(
    "/events",
    ids.map((id) => ({ id, impact: "critical", nodes: [] })),
    new Set(["button-name", bounded, oversized])
  )
  assert.deepEqual(
    result.violations.map(({ id }) => id),
    ["button-name", "unknown-rule", bounded, "unknown-rule", "unknown-rule"]
  )
})

test("projection has a fixed twenty-entry cap and truthful total and omitted counts", () => {
  const violations = Array.from({ length: 10001 }, () => ({
    id: "button-name",
    impact: "critical",
    nodes: [],
  }))
  Object.defineProperty(violations, 20, {
    get() {
      throw new Error("entries after cap must not be read")
    },
  })
  const result = summarizeAxeDiagnostics("/activity", violations, trustedIds)
  assert.equal(result.violations.length, 20)
  assert.equal(result.totalViolationCount, 10001)
  assert.equal(result.omittedViolationCount, 9981)
  assert.equal(violations.length, 10001)
  const lines = capture("/activity", violations)
  assert.equal(lines.length, 1)
  assert.ok(lines[0].length <= 4096)
  assert.equal(classifyAuthenticatedAuditSummaries([snapshot(violations)]).axeIssues.length, 1)
})

test("projection reads each record property once and rejects malformed node counts", () => {
  const reads = { id: 0, impact: 0, nodes: 0 }
  const violation = {}
  for (const [key, value] of Object.entries({
    id: "button-name",
    impact: "serious",
    nodes: [{}],
  })) {
    Object.defineProperty(violation, key, {
      get() {
        reads[key] += 1
        return reads[key] === 1 ? value : privateText
      },
    })
  }
  assert.deepEqual(summarizeAxeDiagnostics("/settings", [violation], trustedIds).violations, [
    { id: "button-name", impact: "serious", nodeCount: 1 },
  ])
  assert.deepEqual(reads, { id: 1, impact: 1, nodes: 1 })
  const nodes = new Proxy([], {
    get(_target, key) {
      return key === "length" ? privateText : undefined
    },
  })
  assert.equal(
    summarizeAxeDiagnostics("/map", [{ id: "button-name", nodes }], trustedIds).violations[0]
      .nodeCount,
    0
  )
})

test("catalog and projection failures emit no error or partial metadata", () => {
  assert.deepEqual(
    capture("/news", [], () => {
      throw new Error(privateText)
    }),
    []
  )
  assert.deepEqual(capture("/news", null), [])
  const violation = {
    get id() {
      throw new Error(privateText)
    },
  }
  assert.deepEqual(capture("/news", [violation]), [])
  const input = new Proxy([], {
    get() {
      throw new Error(privateText)
    },
  })
  assert.deepEqual(capture("/news", input), [])
})

test("serialization failures and oversized serialization never reach output", () => {
  const original = JSON.stringify
  try {
    for (const stringify of [
      () => {
        throw new Error(privateText)
      },
      () => undefined,
      () => "x".repeat(4097),
    ]) {
      JSON.stringify = stringify
      assert.deepEqual(capture("/news", []), [])
    }
  } finally {
    JSON.stringify = original
  }
})

test("output failure is swallowed without retry or raw fallback", () => {
  let writes = 0
  assert.doesNotThrow(() =>
    emitAxeDiagnostics(
      "/news",
      [],
      () => trustedIds,
      () => {
        writes += 1
        throw new Error(privateText)
      }
    )
  )
  assert.equal(writes, 1)
})

test("audit loads only the Node-installed rule catalog inside the isolated emitter", async () => {
  const source = await readFile(
    new URL("./authenticated-visual-audit.mjs", import.meta.url),
    "utf8"
  )
  assert.match(
    source,
    /emitAxeDiagnostics\(\s*routePath,\s*axeViolations,\s*\(\)\s*=>\s*new Set\(\s*requireFromProject\("axe-core"\)\s*\.getRules\(\)\s*\.map\(\(rule\) => rule\.ruleId\)/u
  )
  assert.equal(source.match(/requireFromProject\("axe-core"\)/gu).length, 1)
  assert.ok(!source.includes("const AXE_RULE_IDS"))
})

test("actual filtered audit region preserves gate inputs across diagnostic failures", async () => {
  const source = await readFile(
    new URL("./authenticated-visual-audit.mjs", import.meta.url),
    "utf8"
  )
  const start = source.indexOf("      axeViolations = results.violations.filter(")
  const end = source.indexOf("  } catch (err) {\n    navError = err", start)
  assert.ok(start >= 0 && end > start)
  const region = source.slice(start, end)
  assert.match(
    region,
    /catch \(err\) \{\s*axeError = err\.message\s*\}\s*if \(axeError === null\) \{\s*emitAxeDiagnostics/u
  )
  const originalStringify = JSON.stringify
  for (const fault of ["none", "catalog", "projection", "stringify", "output"]) {
    const violation =
      fault === "projection"
        ? {
            impact: "critical",
            get id() {
              throw new Error(privateText)
            },
          }
        : { id: "button-name", impact: "critical", nodes: [{}] }
    const violations = [violation, { id: "ignored", impact: "minor", nodes: [] }]
    const lines = []
    try {
      if (fault === "stringify")
        JSON.stringify = () => {
          throw new Error(privateText)
        }
      const result = vm.runInNewContext(
        `(() => { let axeViolations = []; let axeError = null; try { ${region}\n return { axeViolations, axeError }; })()`,
        {
          results: { violations },
          routePath: "/news",
          requireFromProject(name) {
            assert.equal(name, "axe-core")
            if (fault === "catalog") throw new Error(privateText)
            return { getRules: () => [{ ruleId: "button-name" }] }
          },
          emitAxeDiagnostics: (...args) =>
            emitAxeDiagnostics(...args, (line) => {
              if (fault === "output") throw new Error(privateText)
              lines.push(line)
            }),
        }
      )
      assert.equal(result.axeError, null)
      assert.equal(result.axeViolations.length, 1)
      assert.equal(result.axeViolations[0], violation)
      const classification = classifyAuthenticatedAuditSummaries([
        snapshot(result.axeViolations, result.axeError),
      ])
      assert.equal(classification.axeErrors.length, 0)
      assert.equal(classification.axeIssues.length, 1)
      assert.equal(lines.length, fault === "none" ? 1 : 0)
    } finally {
      JSON.stringify = originalStringify
    }
  }
})

test("actual audit region keeps empty and minor-only passing gates passing on diagnostic faults", async () => {
  const source = await readFile(
    new URL("./authenticated-visual-audit.mjs", import.meta.url),
    "utf8"
  )
  const start = source.indexOf("      axeViolations = results.violations.filter(")
  const end = source.indexOf("  } catch (err) {\n    navError = err", start)
  assert.ok(start >= 0 && end > start)
  const region = source.slice(start, end)
  const originalStringify = JSON.stringify
  for (const violations of [[], [{ id: "button-name", impact: "minor", nodes: [{}] }]]) {
    for (const fault of ["none", "catalog", "projection", "stringify", "output"]) {
      const lines = []
      try {
        if (fault === "stringify")
          JSON.stringify = () => {
            throw new Error(privateText)
          }
        const result = vm.runInNewContext(
          `(() => { let axeViolations = []; let axeError = null; try { ${region}\n return { axeViolations, axeError }; })()`,
          {
            results: { violations },
            routePath: "/news",
            requireFromProject(name) {
              assert.equal(name, "axe-core")
              if (fault === "catalog") throw new Error(privateText)
              return { getRules: () => [{ ruleId: "button-name" }] }
            },
            emitAxeDiagnostics(route, filtered, load) {
              const input =
                fault === "projection"
                  ? new Proxy(filtered, {
                      get() {
                        throw new Error(privateText)
                      },
                    })
                  : filtered
              emitAxeDiagnostics(route, input, load, (line) => {
                if (fault === "output") throw new Error(privateText)
                lines.push(line)
              })
            },
          }
        )
        assert.equal(result.axeError, null)
        assert.equal(result.axeViolations.length, 0)
        const classification = classifyAuthenticatedAuditSummaries([
          snapshot(result.axeViolations, result.axeError),
        ])
        assert.equal(classification.axeErrors.length, 0)
        assert.equal(classification.axeIssues.length, 0)
        assert.equal(lines.length, fault === "none" ? 1 : 0)
      } finally {
        JSON.stringify = originalStringify
      }
    }
  }
})

test("original axe failure remains unchanged and does not invoke diagnostics", async () => {
  const source = await readFile(
    new URL("./authenticated-visual-audit.mjs", import.meta.url),
    "utf8"
  )
  const start = source.indexOf("      axeViolations = results.violations.filter(")
  const end = source.indexOf("  } catch (err) {\n    navError = err", start)
  assert.ok(start >= 0 && end > start)
  let diagnosticCalls = 0
  const result = vm.runInNewContext(
    `(() => { let axeViolations = []; let axeError = null; try { ${source.slice(start, end)}\n return { axeViolations, axeError }; })()`,
    {
      results: {
        violations: {
          filter() {
            throw new Error("original-axe-failure")
          },
        },
      },
      routePath: "/news",
      requireFromProject() {
        throw new Error("catalog must not be read")
      },
      emitAxeDiagnostics() {
        diagnosticCalls += 1
      },
    }
  )
  assert.equal(diagnosticCalls, 0)
  assert.equal(result.axeError, "original-axe-failure")
  const classification = classifyAuthenticatedAuditSummaries([
    snapshot(result.axeViolations, result.axeError),
  ])
  assert.equal(classification.axeErrors.length, 1)
  assert.equal(classification.axeIssues.length, 0)
})

test("fatal diagnostics echo only fixed login preflight messages", () => {
  for (const message of [
    "Required cookie _csrf_anon_nonce is missing",
    "csrf-cookie failed: HTTP 503",
    "Login failed: HTTP 401",
    "Login failed: HTTP null",
    "Login request failed",
  ]) {
    assert.equal(describeAdminSmokeFatalError(new Error(message)), message)
  }
  for (const message of [
    "Login failed: HTTP 401 for admin@university.dev",
    "page.goto: net::ERR_CONNECTION_REFUSED at http://localhost:8080/admin?token=x",
    "Required cookie access_token_v2=eyJ.a.b is missing",
  ]) {
    assert.equal(describeAdminSmokeFatalError(new Error(message)), "Error (message withheld)")
  }
  assert.equal(describeAdminSmokeFatalError(new TypeError("x")), "TypeError (message withheld)")
  const forged = new Error("x")
  forged.name = "Error: admin@university.dev"
  assert.equal(describeAdminSmokeFatalError(forged), "Error (message withheld)")
  assert.equal(describeAdminSmokeFatalError(null), "Error (message withheld)")
  assert.equal(describeAdminSmokeFatalError("Login request failed"), "Error (message withheld)")
})

const GUARD_ORIGIN = "http://localhost:8080"

function fakeRequest(url, { method = "GET", resourceType = "fetch", errorText } = {}) {
  return {
    url: () => url,
    method: () => method,
    resourceType: () => resourceType,
    failure: () => (errorText ? { errorText } : null),
  }
}

function guardedContext() {
  const context = new EventEmitter()
  const guard = createAdminNetworkGuard({ origin: GUARD_ORIGIN })
  guard.attach(context)
  return { context, guard }
}

function answer(context, request, status) {
  context.emit("request", request)
  context.emit("response", { request: () => request, status: () => status })
  context.emit("requestfinished", request)
}

test("the network guard records API errors with page, method and a redacted path", () => {
  const { context, guard } = guardedContext()
  guard.setPage("/admin/users [en/light]")
  const userId = randomUUID()
  answer(context, fakeRequest(`${GUARD_ORIGIN}/api/v1/users?email=a%40b.example`), 200)
  answer(
    context,
    fakeRequest(`${GUARD_ORIGIN}/api/v1/users/${userId}?q=secret`, { method: "PATCH" }),
    500
  )
  answer(context, fakeRequest(`${GUARD_ORIGIN}/assets/missing.js`), 404)

  assert.deepEqual(guard.violations.map(formatAdminSmokeViolation), [
    "http_error page=/admin/users [en/light] PATCH /api/v1/users/[id] HTTP 500",
  ])
  assert.equal(guard.answered("/api/v1/users"), true)
  assert.equal(guard.answered("/api/v1/stories"), false)
})

test("the network guard records failed requests and uncaught page errors without secrets", () => {
  const { context, guard } = guardedContext()
  const token = `eyJ${"a".repeat(10)}.${"b".repeat(10)}.${"c".repeat(10)}`
  context.emit(
    "requestfailed",
    fakeRequest("https://cdn.example.test/font.woff2?key=value", {
      errorText: "net::ERR_NAME_NOT_RESOLVED",
    })
  )
  context.emit("weberror", {
    error: () => new TypeError(`${token} of admin@university.dev at /x?token=1`),
  })

  assert.deepEqual(guard.violations.map(formatAdminSmokeViolation), [
    "request_failed page=bootstrap GET https://cdn.example.test/font.woff2 net::ERR_NAME_NOT_RESOLVED",
    "page_error page=bootstrap TypeError: [token] of [email] at /x?token=1",
  ])
  assert.equal(
    redactAdminSmokeText("see http://localhost/reset?token=abc"),
    "see http://localhost/reset"
  )
})

test("settle waits for the API calls in flight and reports one that never answers", async () => {
  const { context, guard } = guardedContext()
  const slow = fakeRequest(`${GUARD_ORIGIN}/api/v1/stories`)
  context.emit("request", slow)
  let settled = false
  const waiting = guard.settle(60_000).then(() => {
    settled = true
  })
  await Promise.resolve()
  assert.equal(settled, false)
  context.emit("requestfinished", slow)
  await waiting
  assert.deepEqual(guard.violations, [])

  context.emit("request", fakeRequest(`${GUARD_ORIGIN}/api/v1/groups`))
  await guard.settle(1)
  assert.deepEqual(guard.violations.map(formatAdminSmokeViolation), [
    "request_unanswered page=bootstrap GET /api/v1/groups",
  ])
})

test("violations are written for the artifact and the summary", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "admin-violations-"))
  try {
    await writeViolations(directory, [])
    await assert.rejects(readFile(path.join(directory, "violations.txt")), { code: "ENOENT" })
    await writeViolations(directory, [
      { kind: "http_error", page: "/admin/audit [en/light]", method: "GET", path: "/api/v1/x" },
    ])
    assert.equal(
      await readFile(path.join(directory, "violations.txt"), "utf8"),
      "http_error page=/admin/audit [en/light] GET /api/v1/x\n"
    )
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
  assert.equal(
    describeAdminSmokeFatalError(new AdminSmokeCheckError("1 violation(s)")),
    "1 violation(s)"
  )
})

test("every admin route has a seeded value to show and the API it comes from", async () => {
  const { routes, deniedToNormalUser } = await loadAdminSmokeExpectations()
  assert.deepEqual(Object.keys(routes).sort(), [
    "/admin/audit",
    "/admin/feature-flags",
    "/admin/notifications",
    "/admin/stories",
    "/admin/users",
  ])
  for (const { api, markers } of Object.values(routes)) {
    if (api !== null) assert.match(api, /^\/api\/v1\//u)
    for (const locale of ["en", "ru"]) assert.ok([markers[locale]].flat().every(Boolean))
  }
  assert.equal(routes["/admin/notifications"].api, null)
  assert.ok(
    deniedToNormalUser.includes("/api/v1/push/admin/topics/00000000-0000-0000-0000-000000000000")
  )
  assert.equal(deniedToNormalUser.length, 4)
})

function studentContext({ denied = 403, users = [{ id: "1" }], finalPath = "/dashboard" }) {
  const context = new EventEmitter()
  context.request = {
    // A student's only allowed user query is a search by name.
    get: async (url, options) =>
      options?.params?.full_name
        ? { status: () => 200, json: async () => users }
        : { status: () => denied },
  }
  context.newPage = async () => ({
    goto: async () => {},
    url: () => `${GUARD_ORIGIN}${finalPath}`,
    locator: () => ({ waitFor: async () => {}, count: async () => 0 }),
  })
  return context
}

async function studentViolations(options) {
  const guard = createAdminNetworkGuard({ origin: GUARD_ORIGIN })
  await verifyNormalUserGetsNoAdminData({
    context: studentContext(options),
    guard,
    origin: GUARD_ORIGIN,
    expectations: await loadAdminSmokeExpectations(),
    login: async () => {},
  })
  return guard.violations.map(({ kind }) => kind)
}

test("the access check fails when a student gets anything meant for admins", async () => {
  assert.deepEqual(await studentViolations({}), [])
  assert.deepEqual(await studentViolations({ denied: 200 }), [
    "admin_data_not_denied",
    "admin_data_not_denied",
    "admin_data_not_denied",
    "admin_data_not_denied",
  ])
  assert.deepEqual(await studentViolations({ users: [{ id: "1", email: "x" }] }), [
    "admin_fields_exposed",
  ])
  assert.deepEqual(await studentViolations({ finalPath: "/admin/users" }), [
    "admin_page_not_denied",
  ])
})

async function smokeUnreadyPage(screenshot) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "admin-unready-"))
  const { guard } = guardedContext()
  const neverVisible = {
    waitFor: async () => {
      throw new Error("main never became visible")
    },
    first: () => neverVisible,
    locator: () => neverVisible,
    getAttribute: async () => "en",
  }
  const screenshots = []
  const page = Object.assign(new EventEmitter(), {
    context: () => ({ addCookies: async () => {} }),
    emulateMedia: async () => {},
    evaluate: async () => {},
    url: () => "http://localhost/admin/audit",
    locator: () => neverVisible,
    screenshot: async (options) => {
      screenshots.push(options)
      await screenshot()
    },
  })
  try {
    const capture = await smokeAdminRoute(
      page,
      "/admin/audit",
      "en",
      "light",
      directory,
      { documentPath: "/dashboard", documentStatus: 200, adminRoleConfirmed: true },
      guard,
      { api: "/api/v1/x", markers: { en: [] } }
    )
    return { capture, directory, screenshots, violations: guard.violations }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

test("an unready admin page leaves a full-page failed screenshot and stays red", async () => {
  const { capture, directory, screenshots, violations } = await smokeUnreadyPage(async () => {})

  assert.deepEqual(screenshots, [
    {
      path: path.join(directory, "failed-admin_audit_en_light.png"),
      fullPage: true,
      timeout: 10_000,
    },
  ])
  assert.equal(capture.screenshotPath, null)
  assert.equal(isAdminCaptureSuccessful(capture), false)
  assert.deepEqual(
    violations.map((violation) => violation.kind),
    ["page_not_ready"]
  )
})

async function smokePageWithoutApi({ showsMarker }) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "admin-no-api-"))
  const { guard } = guardedContext()
  const node = {
    waitFor: async () => {},
    first: () => node,
    filter: () => node,
    locator: () => node,
    getByText: () => ({
      filter: () => ({
        first: () => ({
          waitFor: async () => {
            if (!showsMarker) throw new Error("marker never became visible")
          },
        }),
      }),
    }),
    count: async () => 1,
    textContent: async () => "Notifications",
    getAttribute: async () => "en",
  }
  const page = Object.assign(new EventEmitter(), {
    context: () => ({ addCookies: async () => {} }),
    emulateMedia: async () => {},
    evaluate: async () => ({ width: 1280, height: 800, theme: "light", hasThemeClass: true }),
    url: () => "http://localhost/admin/notifications",
    locator: () => node,
    screenshot: async () => {},
  })
  try {
    const capture = await smokeAdminRoute(
      page,
      "/admin/notifications",
      "en",
      "light",
      directory,
      { documentPath: "/dashboard", documentStatus: 200, adminRoleConfirmed: true },
      guard,
      { api: null, markers: { en: ["User topics"] } }
    )
    return { capture, violations: guard.violations }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

test("a page without an API expectation is ready on its own markers alone", async () => {
  const { capture, violations } = await smokePageWithoutApi({ showsMarker: true })

  assert.deepEqual(violations, [])
  assert.equal(capture.pageReadiness.ready, true)
})

test("a page without an API expectation names the route when its marker is missing", async () => {
  const { capture, violations } = await smokePageWithoutApi({ showsMarker: false })

  assert.deepEqual(
    violations.map(({ kind, method, path: at }) => ({ kind, method, at })),
    [
      { kind: "seeded_data_missing", method: undefined, at: "/admin/notifications" },
      { kind: "page_not_ready", method: undefined, at: "/admin/notifications" },
    ]
  )
  assert.equal(capture.pageReadiness.ready, false)
})

test("a failing failed-page screenshot keeps the original violation", async () => {
  const { capture, screenshots, violations } = await smokeUnreadyPage(async () => {
    throw new Error("page is closed")
  })

  assert.equal(screenshots.length, 1)
  assert.equal(capture.navigationError, "navigation_failed")
  assert.equal(isAdminCaptureSuccessful(capture), false)
  assert.deepEqual(
    violations.map((violation) => violation.kind),
    ["page_not_ready"]
  )
})
