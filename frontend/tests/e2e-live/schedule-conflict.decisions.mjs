// Decisions the live schedule-conflict acceptance applies to real lessons and responses. The
// spec and its contract import the same functions, so neither can drift apart.

/** Backend errors.schedule.conflict, selected by the request's Accept-Language. */
export const SCHEDULE_CONFLICT_DETAIL = Object.freeze({
  ru: "Запись расписания конфликтует с существующим занятием",
  en: "Schedule entry conflicts with an existing lesson",
})

/** Every field the backend ScheduleUpdate schema accepts; it forbids any other input. */
export const SCHEDULE_UPDATE_FIELDS = Object.freeze([
  "group_id",
  "subject",
  "teacher",
  "teacher_id",
  "room",
  "weekday",
  "start_time",
  "end_time",
  "parity",
  "lesson_type",
])

/** The fields the edit dialog changes, restored exactly after the live UI edit. */
export const EDITABLE_LESSON_FIELDS = Object.freeze([
  "subject",
  "teacher",
  "room",
  "lesson_type",
  "start_time",
  "end_time",
  "parity",
])

const OFFSET_DESIGNATOR = /(?:Z|[+-]\d{2}:?\d{2})$/u

/** Milliseconds of a backend timestamp; a value without an offset is UTC, as the backend reads it. */
function utcInstant(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/u.test(value)) return null
  const instant = Date.parse(OFFSET_DESIGNATOR.test(value) ? value : `${value}Z`)
  return Number.isFinite(instant) ? instant : null
}

function lessonShape(lesson) {
  if (
    lesson === null ||
    typeof lesson !== "object" ||
    typeof lesson.id !== "string" ||
    lesson.id.length === 0 ||
    typeof lesson.weekday !== "string" ||
    lesson.weekday.length === 0
  ) {
    return false
  }
  const start = utcInstant(lesson.start_time)
  const end = utcInstant(lesson.end_time)
  return start !== null && end !== null && start < end
}

function findConflictPair(lessons, acceptLesson) {
  if (!Array.isArray(lessons)) return null
  const candidates = lessons.filter(lessonShape)
  for (const lesson of candidates) {
    if (lesson.parity !== undefined && lesson.parity !== null && lesson.parity !== "both") continue
    if (!acceptLesson(lesson, candidates)) continue
    const conflict = candidates.find(
      (other) =>
        other.id !== lesson.id &&
        other.weekday === lesson.weekday &&
        other.group_id === lesson.group_id &&
        (other.start_time !== lesson.start_time || other.end_time !== lesson.end_time)
    )
    if (conflict) return { lesson, conflict }
  }
  return null
}

/**
 * A lesson that overlaps every parity (`both`, or unset, which the backend stores as `both`)
 * plus another lesson of the same group and weekday with a different time span. Moving the
 * first onto the second's exact span must conflict whatever the week parity is.
 */
export function selectConflictPair(lessons) {
  return findConflictPair(lessons, () => true)
}

/**
 * The same pair, restricted to a lesson whose subject is unique on its weekday, so the
 * dialog title and the mobile details button name address exactly that lesson.
 */
export function selectUiConflictPair(lessons) {
  return findConflictPair(
    lessons,
    (lesson, candidates) =>
      typeof lesson.subject === "string" &&
      lesson.subject.trim() !== "" &&
      candidates.filter(
        (other) =>
          other.weekday === lesson.weekday &&
          other.group_id === lesson.group_id &&
          other.subject === lesson.subject
      ).length === 1
  )
}

/** The schema-valid partial update that moves the lesson onto the conflicting span. */
export function conflictingTimesPatch(conflict) {
  return { start_time: conflict.start_time, end_time: conflict.end_time }
}

/** The HH:MM a person types into the edit dialog to reach this backend instant. */
export function utcClockTime(value) {
  const instant = utcInstant(value)
  if (instant === null) return null
  const date = new Date(instant)
  const pad = (part) => String(part).padStart(2, "0")
  return `${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}`
}

/** Only a localized RFC 7807 problem with status 409 counts as the real conflict answer. */
export function isLocalizedConflictProblem(status, contentType, body, language) {
  return (
    status === 409 &&
    typeof contentType === "string" &&
    contentType.includes("application/problem+json") &&
    body !== null &&
    typeof body === "object" &&
    body.status === 409 &&
    Object.hasOwn(SCHEDULE_CONFLICT_DETAIL, language) &&
    body.detail === SCHEDULE_CONFLICT_DETAIL[language]
  )
}

/** Whether a PATCH body holds only ScheduleUpdate fields, so the schema cannot refuse it. */
export function onlyScheduleUpdateFields(body) {
  return (
    body !== null &&
    typeof body === "object" &&
    !Array.isArray(body) &&
    Object.keys(body).length > 0 &&
    Object.keys(body).every((field) => SCHEDULE_UPDATE_FIELDS.includes(field))
  )
}

function sameEditableValue(field, original, current) {
  if (field === "start_time" || field === "end_time") {
    const left = utcInstant(original)
    return left !== null && left === utcInstant(current)
  }
  return (original ?? null) === (current ?? null)
}

/**
 * The PATCH that puts the edited lesson back exactly, or null when nothing differs. A
 * missing current row cannot be restored by PATCH, so it is reported as an error.
 */
export function lessonRestorePatch(original, current) {
  if (!lessonShape(original)) throw new TypeError("The original lesson is not a lesson row")
  if (!lessonShape(current) || current.id !== original.id) {
    throw new TypeError("The edited lesson is missing from the live schedule")
  }
  const changed = EDITABLE_LESSON_FIELDS.some(
    (field) => !sameEditableValue(field, original[field], current[field])
  )
  if (!changed) return null
  return Object.fromEntries(EDITABLE_LESSON_FIELDS.map((field) => [field, original[field] ?? null]))
}
