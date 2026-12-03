// Decisions the live schedule-conflict acceptance applies to real lessons and responses. The
// spec and its contract import the same functions, so neither can drift apart.

/** Backend errors.schedule.conflict, selected by the request's Accept-Language. */
export const SCHEDULE_CONFLICT_DETAIL = Object.freeze({
  ru: "Запись расписания конфликтует с существующим событием",
  en: "Schedule entry conflicts with an existing event",
})

function lessonShape(lesson) {
  return (
    lesson !== null &&
    typeof lesson === "object" &&
    typeof lesson.id === "string" &&
    lesson.id.length > 0 &&
    typeof lesson.weekday === "string" &&
    lesson.weekday.length > 0 &&
    typeof lesson.start_time === "string" &&
    typeof lesson.end_time === "string" &&
    Number.isFinite(Date.parse(lesson.start_time)) &&
    Number.isFinite(Date.parse(lesson.end_time)) &&
    Date.parse(lesson.start_time) < Date.parse(lesson.end_time)
  )
}

/**
 * A lesson that overlaps every parity (`both`, or unset, which the backend stores as `both`)
 * plus another lesson of the same group and weekday with a different time span. Moving the
 * first onto the second's exact span must conflict whatever the week parity is.
 */
export function selectConflictPair(lessons) {
  if (!Array.isArray(lessons)) return null
  const candidates = lessons.filter(lessonShape)
  for (const lesson of candidates) {
    if (lesson.parity !== undefined && lesson.parity !== null && lesson.parity !== "both") continue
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

/** The schema-valid partial update that moves the lesson onto the conflicting span. */
export function conflictingTimesPatch(conflict) {
  return { start_time: conflict.start_time, end_time: conflict.end_time }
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
