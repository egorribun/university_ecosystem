import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { readFile } from "node:fs/promises"
import process from "node:process"
import { fileURLToPath, URL } from "node:url"
import test from "node:test"
import {
  EDITABLE_LESSON_FIELDS,
  SCHEDULE_CONFLICT_DETAIL,
  SCHEDULE_UPDATE_FIELDS,
  conflictingTimesPatch,
  isLocalizedConflictProblem,
  lessonRestorePatch,
  onlyScheduleUpdateFields,
  selectConflictPair,
  selectUiConflictPair,
  utcClockTime,
} from "./schedule-conflict.decisions.mjs"

const SPEC_FILE = "schedule-conflict.live.spec.ts"
const API_TITLE =
  "a real backend 409 for an overlapping lesson edit is localized in RU and EN and leaves the lesson unchanged"
const UI_TITLE =
  "the lesson edit dialog shows the localized conflict for a real 409 in RU and EN and saves a non-conflicting edit that is then restored"
const specUrl = new URL(`./${SPEC_FILE}`, import.meta.url)
const mockedSpecUrl = new URL("../e2e/schedule-conflict.spec.ts", import.meta.url)
const editDialogUrl = new URL(
  "../../src/components/schedule/dialogs/EditLessonDialog.tsx",
  import.meta.url
)
const addDialogUrl = new URL(
  "../../src/components/schedule/dialogs/AddLessonDialog.tsx",
  import.meta.url
)
const routeUrl = new URL("../../../app/api/schedule.py", import.meta.url)
const handlerUrl = new URL("../../../app/cqrs/commands/schedule.py", import.meta.url)
const schemaUrl = new URL("../../../app/schemas/schedule.py", import.meta.url)
const commonSchemaUrl = new URL("../../../app/schemas/common.py", import.meta.url)
const dictionaryUrl = new URL("../../../app/core/localization/dictionary.py", import.meta.url)
const seedUrl = new URL("../../../scripts/seed_demo_data.py", import.meta.url)
const localeUrl = (language, namespace) =>
  new URL(`../../src/i18n/locales/${language}/${namespace}.json`, import.meta.url)

// The mocked UI cases stay in tests/e2e/schedule-conflict.spec.ts; these live
// acceptances observe the real backend 409 they model, through the API and through the
// real edit dialog, with the same decision functions.

const lesson = (id, weekday, start, end, parity = "both", groupId = "group-1", subject = id) => ({
  id,
  group_id: groupId,
  weekday,
  start_time: `2025-09-01T${start}:00Z`,
  end_time: `2025-09-01T${end}:00Z`,
  parity,
  subject,
})

const pythonClassFields = (source, className) => {
  const body = source.match(
    new RegExp(`class ${className}\\([^)]*\\):\\n((?:    .*\\n|\\n)+)`, "u")
  )
  assert.ok(body, `${className} is missing`)
  return [...body[1].matchAll(/^ {4}([a-z_]+): /gmu)].map((match) => match[1])
}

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

test("the UI pair names its lesson uniquely on that weekday", () => {
  const analysis = lesson("analysis", "monday", "09:00", "10:30")
  const python = lesson("python", "monday", "10:40", "12:10", "odd")
  assert.deepEqual(selectUiConflictPair([python, analysis]), { lesson: analysis, conflict: python })
  // A second lesson with the same subject on that day makes the dialog name ambiguous.
  const twin = lesson("twin", "monday", "13:00", "14:30", "even", "group-1", "analysis")
  assert.equal(selectUiConflictPair([analysis, python, twin]), null)
  assert.notEqual(selectConflictPair([analysis, python, twin]), null)
  for (const subject of [null, "", "   "]) {
    assert.equal(selectUiConflictPair([{ ...analysis, subject }, python]), null)
  }
  // The same subject on another weekday does not matter.
  const tuesday = lesson("tuesday", "tuesday", "09:00", "10:30", "both", "group-1", "analysis")
  assert.deepEqual(selectUiConflictPair([analysis, python, tuesday]), {
    lesson: analysis,
    conflict: python,
  })
})

test("clock times and restore patches read backend timestamps as UTC", () => {
  assert.equal(utcClockTime("2025-09-01T10:40:00Z"), "10:40")
  assert.equal(utcClockTime("2025-09-01T13:40:00+03:00"), "10:40")
  assert.equal(utcClockTime("1970-01-05T10:40:00+00:00"), "10:40")
  // A value without an offset is UTC to the backend, whatever the runner's zone is.
  assert.equal(utcClockTime("1970-01-05T10:40:00"), "10:40")
  for (const invalid of [undefined, null, "", "10:40", "not-a-time", 1]) {
    assert.equal(utcClockTime(invalid), null)
  }

  const original = { ...lesson("analysis", "monday", "09:00", "10:30"), teacher: null }
  original.room = "А-101"
  original.lesson_type = "lecture"
  assert.equal(lessonRestorePatch(original, { ...original }), null)
  // The same instants in another spelling are unchanged.
  assert.equal(
    lessonRestorePatch(original, {
      ...original,
      start_time: "2025-09-01T12:00:00+03:00",
      end_time: "2025-09-01T10:30:00",
    }),
    null
  )
  const edited = { ...original, room: "edited", lesson_type: "Лекция" }
  assert.deepEqual(lessonRestorePatch(original, edited), {
    subject: "analysis",
    teacher: null,
    room: "А-101",
    lesson_type: "lecture",
    start_time: original.start_time,
    end_time: original.end_time,
    parity: "both",
  })
  assert.deepEqual(Object.keys(lessonRestorePatch(original, edited)), [...EDITABLE_LESSON_FIELDS])
  assert.throws(() => lessonRestorePatch(original, undefined), TypeError)
  assert.throws(() => lessonRestorePatch(original, { ...original, id: "other" }), TypeError)
  assert.throws(() => lessonRestorePatch({ id: "broken" }, original), TypeError)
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

test("the dialog PATCH is built from ScheduleUpdate fields and the schema forbids the rest", async () => {
  const [schema, commonSchema, editDialog, addDialog] = await Promise.all([
    readFile(schemaUrl, "utf8"),
    readFile(commonSchemaUrl, "utf8"),
    readFile(editDialogUrl, "utf8"),
    readFile(addDialogUrl, "utf8"),
  ])
  assert.deepEqual(pythonClassFields(schema, "ScheduleUpdate"), [...SCHEDULE_UPDATE_FIELDS])
  // ScheduleUpdate extends the secure base model, which rejects unknown input.
  assert.match(schema, /from app\.schemas\.common import BaseModel/u)
  assert.match(commonSchema, /class BaseModel\(SecureBaseModel\)/u)

  const builder = editDialog.match(
    /export function buildLessonUpdatePayload\(\n {2}lesson: Lesson,\n {2}lessonType: string,\n {2}original\?: Lesson \| null,\n {2}normalizeLessonType\?: \(val\?: string \| null\) => string\n\): ScheduleUpdate \{\n {2}const teacherId = lesson\.teacher_id \?\? null\n {2}const edited = [^\n]+\n {2}const normalizeType = \(from: Lesson\) =>\n {4}normalizeLessonType \? normalizeLessonType\(from\.lesson_type\) : from\.lesson_type\n {2}return \{\n {4}\.\.\.\(original && teacherId !== \(original\.teacher_id \?\? null\) \? \{ teacher_id: teacherId \} : \{\}\),\n((?: {4}[a-z_]+: [^\n]+,\n)+) {2}\}\n\}/u
  )
  assert.ok(builder, "buildLessonUpdatePayload must return an explicit ScheduleUpdate literal")
  const sentFields = [...builder[1].matchAll(/^ {4}([a-z_]+): /gmu)].map((match) => match[1])
  assert.deepEqual(sentFields, [...EDITABLE_LESSON_FIELDS])
  assert.ok(sentFields.every((field) => SCHEDULE_UPDATE_FIELDS.includes(field)))
  assert.match(editDialog, /import type \{ ScheduleUpdate \} from "@\/api\/generated"/u)
  assert.match(
    editDialog,
    /await api\.patch\(\s*`\/schedule\/\$\{optimisticId\}`,\s*buildLessonUpdatePayload\(lesson, backendLessonType, selectedLesson, toLessonTypeId\)\s*\)/u
  )
  assert.doesNotMatch(editDialog, /api\.patch\([^)]*\.\.\.lesson/u)
  // The create dialog posts an explicit body typed by the create schema.
  assert.match(addDialog, /const payload: ScheduleCreate = \{/u)
  assert.match(addDialog, /await api\.post\("\/schedule", payload\)/u)

  assert.equal(onlyScheduleUpdateFields({ room: "A", start_time: null }), true)
  for (const body of [
    { room: "A", id: "l1" },
    { room: "A", created_at: "2025-09-01T00:00:00Z" },
    { room: "A", lesson_type_display: "Лекция" },
    {},
    [],
    null,
    "room",
  ]) {
    assert.equal(onlyScheduleUpdateFields(body), false, JSON.stringify(body))
  }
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

test("the UI acceptance uses the shipped RU and EN copy", async () => {
  const spec = await readFile(specUrl, "utf8")
  for (const language of ["ru", "en"]) {
    const [schedule, common] = await Promise.all([
      readFile(localeUrl(language, "schedule"), "utf8").then(JSON.parse),
      readFile(localeUrl(language, "common"), "utf8").then(JSON.parse),
    ])
    const expected = {
      schedule: schedule.title.default,
      group: schedule.form.groupLabel,
      details: schedule.lesson.details,
      edit: common.buttons.edit,
      editTitle: schedule.dialog.editTitle,
      startTime: schedule.form.startTime,
      endTime: schedule.form.endTime,
      room: schedule.form.room,
      save: common.buttons.save,
      conflict: schedule.lesson.conflict,
      genericError: schedule.snackbar.updateError,
      saved: schedule.snackbar.updated,
    }
    const block = spec.match(
      new RegExp(`\\n  ${language}: \\{\\n((?: {4}[a-zA-Z]+: "[^"]*",\\n)+)  \\}`, "u")
    )
    assert.ok(block, `UI_COPY.${language} is missing`)
    const copy = Object.fromEntries(
      [...block[1].matchAll(/^ {4}([a-zA-Z]+): "([^"]*)",$/gmu)].map((match) => [
        match[1],
        match[2],
      ])
    )
    assert.deepEqual(copy, expected, `UI_COPY.${language} drifted from the locales`)

    const tabs = spec.match(
      new RegExp(
        `\\n  ${language}: \\{\\n((?: {4}[a-z]+: "[^"]*",\\n)+)  \\},?\\n(?=  [a-z]+: \\{|\\})`,
        "u"
      )
    )
    assert.ok(tabs, `WEEKDAY_TAB.${language} is missing`)
    const weekdayTabs = Object.fromEntries(
      [...tabs[1].matchAll(/^ {4}([a-z]+): "([^"]*)",$/gmu)].map((match) => [match[1], match[2]])
    )
    const expectedTabs = Object.fromEntries(
      schedule.weekdays.order.map((key) => [
        schedule.weekdays.items[key].backend[0],
        schedule.weekdays.items[key].short,
      ])
    )
    assert.deepEqual(weekdayTabs, expectedTabs, `WEEKDAY_TAB.${language} drifted from the locales`)
  }
})

test("the live acceptances use a real admin session and restore the seeded lesson", async () => {
  const [spec, mockedSpec] = await Promise.all([
    readFile(specUrl, "utf8"),
    readFile(mockedSpecUrl, "utf8"),
  ])
  // The mocked UI rollback cases remain the paired UI evidence at 1440 and 390 px.
  assert.match(mockedSpec, /for \(const language of \["ru", "en"\] as const\)/u)
  assert.match(mockedSpec, /\{ width: 1440, height: 900, id: "uuid-101-1" \}/u)
  assert.match(mockedSpec, /\{ width: 390, height: 844, id: "uuid-101-2" \}/u)

  assert.equal(spec.match(/await loginAs\(page, "admin"\)/gu)?.length, 2)
  assert.equal(spec.match(/for \(const language of \["ru", "en"\] as const\)/gu)?.length, 2)
  assert.match(spec, /headers: \{ "Accept-Language": language, "X-CSRF-Token": csrfToken \}/u)
  assert.match(spec, /data: conflictingTimesPatch\(conflict\)/u)
  assert.match(spec, /if \(lessonMoved\) \{/u)
  assert.match(spec, /data: \{ start_time: lesson\.start_time, end_time: lesson\.end_time \}/u)

  // The UI test edits through the real dialog and checks what the dialog actually sent.
  assert.match(spec, /findConflictPair\(page, selectUiConflictPair\)/u)
  assert.match(spec, /\.fill\(conflictStart\)/u)
  assert.match(spec, /\.fill\(conflictEnd\)/u)
  assert.match(spec, /\.fill\(editedRoom\)/u)
  assert.equal(
    spec.match(/onlyScheduleUpdateFields\((?:response|saved)\.request\(\)\.postDataJSON\(\)\)/gu)
      ?.length,
    2
  )
  assert.match(
    spec,
    /expect\(response\.status\(\), `the real backend refuses the \$\{language\} overlap`\)\.toBe\(409\)/u
  )
  assert.match(
    spec,
    /expect\(saved\.status\(\), "the real backend accepts the non-conflicting edit"\)\.toBe\(200\)/u
  )
  assert.match(spec, /await restoreLesson\(page, group\.id, lesson\)\n {4}lessonRestored = true/u)
  assert.match(
    spec,
    /if \(lessonMayHaveChanged && !lessonRestored\) await restoreLesson\(page, group\.id, lesson\)/u
  )
  assert.doesNotMatch(spec, /page\.route\(|route\.fulfill\(|waitForTimeout|setTimeout\(\(/u)
})

test("both live acceptances are collected and marked runnable in both Playwright projects", () => {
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
  const entries = []
  const walk = (suite) => {
    for (const spec of suite.specs ?? []) {
      if (spec.file === SPEC_FILE) {
        for (const entry of spec.tests) entries.push({ title: spec.title, entry })
      }
    }
    for (const child of suite.suites ?? []) walk(child)
  }
  for (const suite of report.suites) walk(suite)
  assert.deepEqual(entries.map(({ title, entry }) => `${entry.projectName} ${title}`).sort(), [
    `desktop ${API_TITLE}`,
    `desktop ${UI_TITLE}`,
    `mobile ${API_TITLE}`,
    `mobile ${UI_TITLE}`,
  ])
  for (const { entry } of entries) {
    assert.equal(entry.expectedStatus, "passed")
    assert.deepEqual(entry.annotations, [])
  }
})
