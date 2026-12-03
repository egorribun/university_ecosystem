import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { readFile } from "node:fs/promises"
import process from "node:process"
import { fileURLToPath, URL } from "node:url"
import test from "node:test"
import {
  SCHEDULE_CONFLICT_DETAIL,
  conflictingTimesPatch,
  isLocalizedConflictProblem,
  selectConflictPair,
} from "./schedule-conflict.decisions.mjs"

const SPEC_FILE = "schedule-conflict.live.spec.ts"
const specUrl = new URL(`./${SPEC_FILE}`, import.meta.url)
const mockedSpecUrl = new URL("../e2e/schedule-conflict.spec.ts", import.meta.url)
const routeUrl = new URL("../../../app/api/schedule.py", import.meta.url)
const handlerUrl = new URL("../../../app/cqrs/commands/schedule.py", import.meta.url)
const schemaUrl = new URL("../../../app/schemas/schedule.py", import.meta.url)
const dictionaryUrl = new URL("../../../app/core/localization/dictionary.py", import.meta.url)
const seedUrl = new URL("../../../scripts/seed_demo_data.py", import.meta.url)

// R78: the mocked UI cases stay in tests/e2e/schedule-conflict.spec.ts; this live acceptance
// observes the real backend 409 they model, with the same decision functions.

const lesson = (id, weekday, start, end, parity = "both", groupId = "group-1") => ({
  id,
  group_id: groupId,
  weekday,
  start_time: `2025-09-01T${start}:00Z`,
  end_time: `2025-09-01T${end}:00Z`,
  parity,
})

test("the pair always conflicts: an every-week lesson and another span on its weekday", () => {
  const analysis = lesson("analysis", "monday", "09:00", "10:30")
  const python = lesson("python", "monday", "10:40", "12:10", "odd")
  assert.deepEqual(selectConflictPair([python, analysis]), { lesson: analysis, conflict: python })
  assert.deepEqual(conflictingTimesPatch(python), {
    start_time: "2025-09-01T10:40:00Z",
    end_time: "2025-09-01T12:10:00Z",
  })
  const unsetParity = { ...analysis, parity: null }
  assert.deepEqual(selectConflictPair([unsetParity, python]), {
    lesson: unsetParity,
    conflict: python,
  })

  for (const lessons of [
    // Parity-bound lessons cannot be relied on to overlap every week.
    [
      lesson("odd", "monday", "09:00", "10:30", "odd"),
      lesson("even", "monday", "10:40", "12:10", "even"),
    ],
    // Another weekday or group never conflicts.
    [analysis, lesson("tuesday", "tuesday", "10:40", "12:10")],
    [analysis, lesson("other-group", "monday", "10:40", "12:10", "both", "group-2")],
    // The same span would not move the lesson at all.
    [analysis, { ...analysis, id: "twin" }],
    // Malformed or inverted rows are ignored.
    [analysis, { ...python, start_time: "not-a-time" }],
    [analysis, { ...python, start_time: python.end_time, end_time: python.start_time }],
    [],
  ]) {
    assert.equal(selectConflictPair(lessons), null, JSON.stringify(lessons))
  }
  assert.equal(selectConflictPair(undefined), null)
})

test("only a localized problem+json 409 is accepted as the conflict answer", () => {
  const problem = (language) => ({ status: 409, detail: SCHEDULE_CONFLICT_DETAIL[language] })
  for (const language of ["ru", "en"]) {
    assert.equal(
      isLocalizedConflictProblem(409, "application/problem+json", problem(language), language),
      true
    )
  }
  assert.equal(
    isLocalizedConflictProblem(409, "application/problem+json", problem("ru"), "en"),
    false
  )
  assert.equal(
    isLocalizedConflictProblem(422, "application/problem+json", problem("ru"), "ru"),
    false
  )
  assert.equal(isLocalizedConflictProblem(409, "application/json", problem("ru"), "ru"), false)
  assert.equal(isLocalizedConflictProblem(409, undefined, problem("ru"), "ru"), false)
  assert.equal(
    isLocalizedConflictProblem(
      409,
      "application/problem+json",
      { status: 400, detail: SCHEDULE_CONFLICT_DETAIL.ru },
      "ru"
    ),
    false
  )
  assert.equal(isLocalizedConflictProblem(409, "application/problem+json", null, "ru"), false)
  assert.equal(
    isLocalizedConflictProblem(409, "application/problem+json", problem("ru"), "de"),
    false
  )
})

test("the localized details and the 409 path match the shipped backend", async () => {
  const [dictionary, route, handler, schema, seed] = await Promise.all([
    readFile(dictionaryUrl, "utf8"),
    readFile(routeUrl, "utf8"),
    readFile(handlerUrl, "utf8"),
    readFile(schemaUrl, "utf8"),
    readFile(seedUrl, "utf8"),
  ])
  assert.match(
    dictionary,
    new RegExp(
      `"errors\\.schedule\\.conflict": \\{\\s*"ru": "${SCHEDULE_CONFLICT_DETAIL.ru}",\\s*"en": "${SCHEDULE_CONFLICT_DETAIL.en}"`,
      "u"
    )
  )
  assert.match(
    route,
    /except BusinessRuleViolation:\s*raise_conflict\("errors\.schedule\.conflict", locale\)/u
  )
  // Admins may edit seeded lessons whatever their creator is.
  assert.match(handler, /if command\.actor_role != UserRole\.ADMIN:/u)
  // The partial update carries only fields the update schema declares.
  assert.match(
    schema,
    /class ScheduleUpdate\(BaseModel\):[\s\S]*?start_time: datetime \| None = None\s+end_time: datetime \| None = None/u
  )
  // The disposable seed keeps an every-week first pair next to another pair on Monday.
  assert.match(seed, /\("monday", 1, "[^"]+", "[^"]+", "[^"]+", "[^"]+", "both"\)/u)
  assert.match(seed, /"monday",\s*2,/u)
})

test("the live acceptance uses a real admin session and restores any unexpected move", async () => {
  const [spec, mockedSpec] = await Promise.all([
    readFile(specUrl, "utf8"),
    readFile(mockedSpecUrl, "utf8"),
  ])
  // The mocked UI rollback cases remain the paired UI evidence at 1440 and 390 px.
  assert.match(mockedSpec, /for \(const language of \["ru", "en"\] as const\)/u)
  assert.match(mockedSpec, /\{ width: 1440, height: 900, id: "uuid-101-1" \}/u)
  assert.match(mockedSpec, /\{ width: 390, height: 844, id: "uuid-101-2" \}/u)

  assert.match(spec, /await loginAs\(page, "admin"\)/u)
  assert.match(spec, /for \(const language of \["ru", "en"\] as const\)/u)
  assert.match(spec, /headers: \{ "Accept-Language": language, "X-CSRF-Token": csrfToken \}/u)
  assert.match(spec, /data: conflictingTimesPatch\(conflict\)/u)
  assert.match(spec, /if \(lessonMoved\) \{/u)
  assert.match(spec, /data: \{ start_time: lesson\.start_time, end_time: lesson\.end_time \}/u)
  assert.doesNotMatch(spec, /page\.route\(|route\.fulfill\(|waitForTimeout/u)
})

test("the live acceptance is collected and marked runnable in both Playwright projects", () => {
  const cwd = fileURLToPath(new URL("../../", import.meta.url))
  const cli = fileURLToPath(new URL("../../node_modules/@playwright/test/cli.js", import.meta.url))
  // Listing loads the real fixtures and config without connecting to a live stand.
  const result = spawnSync(
    process.execPath,
    [
      cli,
      "test",
      "--config=playwright.live.config.ts",
      `tests/e2e-live/${SPEC_FILE}`,
      "--list",
      "--forbid-only",
      "--reporter=json",
    ],
    {
      cwd,
      env: {
        ...process.env,
        TEST_PASSWORD: "p".repeat(24),
        LIVE_MAILPIT_URL: "http://127.0.0.1:25000",
      },
      encoding: "utf8",
      timeout: 30_000,
    }
  )
  assert.equal(result.error, undefined)
  assert.equal(result.status, 0, result.stderr)
  const report = JSON.parse(result.stdout)
  const tests = []
  const walk = (suite) => {
    for (const spec of suite.specs ?? []) {
      if (spec.file === SPEC_FILE) tests.push(...spec.tests)
    }
    for (const child of suite.suites ?? []) walk(child)
  }
  for (const suite of report.suites) walk(suite)
  assert.deepEqual(tests.map((entry) => entry.projectName).sort(), ["desktop", "mobile"])
  for (const entry of tests) {
    assert.equal(entry.expectedStatus, "passed")
    assert.deepEqual(entry.annotations, [])
  }
})
