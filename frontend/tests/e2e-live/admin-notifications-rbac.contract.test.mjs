import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import test from "node:test"
import { URL } from "node:url"

const specUrl = new URL("./admin-notifications-rbac.live.spec.ts", import.meta.url)
const fixtureUrl = new URL("./fixtures.ts", import.meta.url)
const pageErrorDiagnosticUrl = new URL("./page-error-diagnostic.ts", import.meta.url)
const configUrl = new URL("../../playwright.live.config.ts", import.meta.url)
const adminRouteUrl = new URL("../../src/routes/_admin/admin.notifications.tsx", import.meta.url)
const adminLayoutUrl = new URL("../../src/routes/_admin.tsx", import.meta.url)
const featureUrl = new URL(
  "../../src/features/admin/AdminNotificationsFeature.tsx",
  import.meta.url
)
const apiUrl = new URL("../../src/api/notifications.ts", import.meta.url)
const sdkUrl = new URL("../../src/api/generated/sdk.gen.ts", import.meta.url)
const versionUrl = new URL("../../../app/core/versioning.py", import.meta.url)
const notificationsRouterUrl = new URL("../../../app/routers/notifications.py", import.meta.url)
const seedUrl = new URL("../../../scripts/seed_admin_data.py", import.meta.url)
const standUrl = new URL("../../../scripts/live_stand.py", import.meta.url)

const [
  spec,
  fixtures,
  pageErrorDiagnostic,
  config,
  adminRoute,
  adminLayout,
  feature,
  api,
  sdk,
  version,
  notificationsRouter,
  seed,
  stand,
] = await Promise.all([
  readFile(specUrl, "utf8"),
  readFile(fixtureUrl, "utf8"),
  readFile(pageErrorDiagnosticUrl, "utf8"),
  readFile(configUrl, "utf8"),
  readFile(adminRouteUrl, "utf8"),
  readFile(adminLayoutUrl, "utf8"),
  readFile(featureUrl, "utf8"),
  readFile(apiUrl, "utf8"),
  readFile(sdkUrl, "utf8"),
  readFile(versionUrl, "utf8"),
  readFile(notificationsRouterUrl, "utf8"),
  readFile(seedUrl, "utf8"),
  readFile(standUrl, "utf8"),
])

function requireMatch(source, pattern, message) {
  assert.ok(pattern.test(source), message)
}

test("live admin notifications RBAC exercises the seeded admin and both non-admin roles", () => {
  requireMatch(spec, /await loginAs\(page, "admin"\)/u, "admin uses the seeded live session")
  requireMatch(spec, /page\.goto\("\/admin\/notifications"\)/u, "admin page is opened directly")
  requireMatch(
    spec,
    /Notifications\|Уведомления/u,
    "the visible admin page heading is asserted in both shipped locales"
  )
  const adminStart = spec.indexOf('test("admin can read the seeded notification queue')
  const nonAdminStart = spec.indexOf(
    '\nfor (const role of ["student", "teacher"] as const)',
    adminStart
  )
  assert.ok(
    adminStart >= 0 && nonAdminStart > adminStart,
    "admin and denial scenarios are distinct"
  )
  const adminScenario = spec.slice(adminStart, nonAdminStart)
  requireMatch(
    adminScenario,
    /User topics\|Темы уведомлений/u,
    "the admin scenario verifies the user push topics section"
  )
  requireMatch(
    adminScenario,
    /Release announcement\|Объявление о релизе/u,
    "the admin scenario verifies the release announcement card"
  )
  assert.doesNotMatch(
    adminScenario,
    /dead-letter|page\.request\./u,
    "the admin branch avoids removed dead-letter endpoints and independent API requests"
  )
  requireMatch(
    spec,
    /for \(const role of \["student", "teacher"\] as const\)/u,
    "both non-admin roles are checked"
  )
  requireMatch(spec, /await loginAs\(page, role\)/u, "denial uses real seeded role sessions")
  requireMatch(
    spec,
    /redirected from \/admin\/notifications[\s\S]*?\/dashboard/u,
    "direct route access is denied"
  )
  const reloadDenialStart = spec.indexOf("await page.reload()")
  const retriedAdminUrl = spec.indexOf('await page.goto("/admin/notifications")', reloadDenialStart)
  assert.ok(reloadDenialStart >= 0, "the authenticated non-admin page is reloaded")
  assert.ok(
    retriedAdminUrl > reloadDenialStart,
    "the direct admin URL is retried after the session reload"
  )
  requireMatch(
    spec,
    /expect\(\s*page,[\s\S]*?remains denied after reload[\s\S]*?toHaveURL/u,
    "the repeated direct navigation asserts that denial still redirects after reload"
  )
  requireMatch(
    spec,
    /GET \$\{ADMIN_TOPICS_PATH\}\/\{user_id\} status[\s\S]*?\.toBe\(403\)/u,
    "the non-admin API response denies admin push topic reads"
  )
  requireMatch(
    spec,
    /PUT \$\{ADMIN_TOPICS_PATH\}\/\{user_id\} must be forbidden[\s\S]*?\.toBe\(\s*403\s*\)/u,
    "the non-admin API response denies admin push topic updates"
  )
  requireMatch(
    spec,
    /POST \$\{ADMIN_RELEASES_PATH\} must be forbidden[\s\S]*?\.toBe\(403\)/u,
    "the non-admin API response denies release announcements"
  )
  requireMatch(spec, /const syntheticUserId = randomUUID\(\)/u, "checks use a synthetic user id")
  assert.doesNotMatch(
    spec,
    /dead-letter|page\.request\.(?:patch|delete)\(|page\.route\(|routeWebSocket\(/u,
    "the acceptance uses no dead-letter route or authorization mock"
  )
  assert.doesNotMatch(spec, /\.click\(/u, "live RBAC spec never clicks mutation controls")
})

test("admin page-error diagnostics are scoped to these exact scenarios and preserve hard failures", () => {
  assert.ok(
    fixtures.includes("isLiveAdminNotificationsScenario("),
    "fixture scopes the diagnostic to the selected scenario"
  )
  assert.ok(
    pageErrorDiagnostic.includes(
      "admin can read the seeded notification queue without changing it"
    ),
    "admin read title is an explicit allowed case"
  )
  assert.ok(
    pageErrorDiagnostic.includes("student cannot view or mutate notification queue data"),
    "student denial title is an explicit allowed case"
  )
  assert.ok(
    pageErrorDiagnostic.includes("teacher cannot view or mutate notification queue data"),
    "teacher denial title is an explicit allowed case"
  )
  const diagnosticCheckType =
    pageErrorDiagnostic.match(/type DiagnosticCheck =([\s\S]*?)\r?\ntype DiagnosticSource/u)?.[1] ??
    ""
  const diagnosticChecks = [...diagnosticCheckType.matchAll(/"([^"]+)"/gu)].map((match) => match[1])
  assert.deepEqual(
    diagnosticChecks,
    [
      "password-reset",
      "admin-notifications",
      "auth-roles",
      "map-gesture",
      "schedule-grid-keyboard",
      "footer-navigation",
    ],
    "the emitted check label is the exact finite union"
  )
  assert.ok(
    pageErrorDiagnostic.includes('case "/admin/notifications":'),
    "the admin page is classified by its exact pathname"
  )
  assert.ok(
    pageErrorDiagnostic.includes('return "react-418"'),
    "React hydration 418 is classified as a fixed label"
  )
  assert.ok(
    fixtures.includes("const diagnosticCheck = isResetScenario") &&
      fixtures.includes("pageErrorDiagnostics.report(testInfo.project.name, diagnosticCheck)"),
    "only the whitelisted admin cases emit the fixed check label"
  )
  assert.ok(
    fixtures.includes(
      'expect(errors, errors.map((error) => error.message).join("\\n")).toEqual([])'
    ),
    "diagnostics leave the original hard page-error assertion intact"
  )
})

test("admin notifications contracts lead from the admin route to server-protected push admin endpoints", () => {
  requireMatch(
    adminRoute,
    /createFileRoute\("\/_admin\/admin\/notifications"\)/u,
    "route is under the admin layout"
  )
  requireMatch(
    adminLayout,
    /beforeLoad: \(\{ context \}\) =>\s*evaluateAdminGuard\(\s*import\.meta\.env\.SSR\s*\?\s*\{\s*user: context\.auth\.isAuth \? context\.auth\.user : null,\s*loading: context\.auth\.loading,\s*\}\s*:\s*useAuthStore\.getState\(\)\s*\)/u,
    "SSR request context and client auth state both enforce the admin role"
  )
  requireMatch(feature, /admin:notifications\.title/u, "page renders the localized admin title")
  requireMatch(feature, /ReleaseAnnouncementCard/u, "page renders the release announcement card")
  requireMatch(
    api,
    /GET \/api\/v1\/push\/admin\/topics\/\$\{userId\}/u,
    "API helper identifies the admin topics GET contract"
  )
  requireMatch(
    api,
    /PUT \/api\/v1\/push\/admin\/topics\/\$\{userId\}/u,
    "API helper identifies the admin topics PUT contract"
  )
  requireMatch(
    api,
    /POST \/api\/v1\/push\/admin\/releases/u,
    "API helper identifies the release announcement POST contract"
  )
  assert.doesNotMatch(
    api,
    /dead-letter|DeadLetter/u,
    "API helper contains no notification dead-letter queue exports"
  )
  requireMatch(
    sdk,
    /"\/api\/v1\/push\/admin\/topics\/\{user_id\}"/u,
    "generated client uses the versioned admin topics endpoint"
  )
  requireMatch(version, /API_V1_PREFIX[^=\n]*=\s*["']\/api\/v1["']/u, "API prefix is canonical")
  requireMatch(
    notificationsRouter,
    /@router\.get\("\/admin\/topics\/\{user_id\}"[\s\S]*?Depends\(get_current_admin_user_from_dishka\)/u,
    "admin topics GET requires server admin auth"
  )
  requireMatch(
    notificationsRouter,
    /@router\.put\("\/admin\/topics\/\{user_id\}"[\s\S]*?Depends\(get_current_admin_user_from_dishka\)/u,
    "admin topics PUT requires server admin auth"
  )
  requireMatch(
    notificationsRouter,
    /@router\.post\("\/admin\/releases"[\s\S]*?Depends\(get_current_admin_user_from_dishka\)/u,
    "release announcements POST requires server admin auth"
  )
  requireMatch(
    config,
    /testDir: "\.\/tests\/e2e-live"/u,
    "live spec is in the acceptance test directory"
  )
  requireMatch(
    config,
    /testMatch:\s*\/\.\*\\\.live\\\.spec\\\.ts\$\//u,
    "Playwright discovers live specs"
  )
})

test("owned demo seeding retains separate worker dead-letter fixtures", () => {
  requireMatch(
    fixtures,
    /admin:\s*\{[\s\S]*?password: requireLiveAdminPassword\(\)/u,
    "admin password is injected from the owned stand"
  )
  requireMatch(
    seed,
    /DEAD_LETTER_JOBS = \[/u,
    "demo admin seed defines separate worker dead-letter records"
  )
  const jobsStart = seed.indexOf("DEAD_LETTER_JOBS = [")
  const helpersStart = seed.indexOf("# Helpers", jobsStart)
  const jobDefinitions = seed.slice(jobsStart, helpersStart)
  assert.equal([...jobDefinitions.matchAll(/"job_type":/gmu)].length, 3)
  requireMatch(
    seed,
    /async def seed_dead_letter_jobs\(db\)/u,
    "seed retains worker dead-letter fixtures"
  )
  requireMatch(
    seed,
    /DeadLetterJob\.job_hash == job_hash[\s\S]*?if existing:[\s\S]*?continue/u,
    "seed reruns do not duplicate worker dead-letter rows"
  )
  requireMatch(
    stand,
    /SEED_SCRIPTS = \([\s\S]*?"scripts\/seed_admin_data\.py"/u,
    "owner-checked live seed invokes admin fixtures"
  )
  requireMatch(
    stand,
    /seed_parser\.add_argument\("--demo", action="store_true", required=True\)/u,
    "live seeding requires explicit demo mode"
  )
})
