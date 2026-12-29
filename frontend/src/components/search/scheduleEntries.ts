import {
  getEndTimeStr,
  getTimeStr,
  parseMinutes,
  type Lesson,
  type LessonParity,
} from "@/components/schedule/scheduleUtils"
import type { SearchEntry } from "./searchItems"

export interface LessonLabels {
  /** Weekday values in the order of the week, as the lessons name them. */
  weekdays: readonly string[]
  day: (weekday: string) => string
  type: (type?: string | null, display?: string | null) => string
  parity: (parity: LessonParity) => string
}

/**
 * The user's own lessons in the order of the week: a student's group timetable,
 * or the lessons linked to a teacher, which span groups and name theirs.
 */
export function getScheduleEntries(
  lessons: readonly Lesson[],
  labels: LessonLabels
): SearchEntry[] {
  return [...lessons]
    .sort(
      (a, b) =>
        labels.weekdays.indexOf(a.weekday) - labels.weekdays.indexOf(b.weekday) ||
        (parseMinutes(a.start_time) ?? 0) - (parseMinutes(b.start_time) ?? 0)
    )
    .map((lesson): SearchEntry => {
      const type = labels.type(lesson.lesson_type, lesson.lesson_type_display)
      // Include the lesson's group when known so opening the link switches back
      // even when the schedule page is showing another group.
      const groupId = lesson.group_id?.trim()
      const group = groupId ? `group=${encodeURIComponent(groupId)}&` : ""
      const summary = [
        labels.day(lesson.weekday),
        [getTimeStr(lesson), getEndTimeStr(lesson)].filter(Boolean).join("–"),
        lesson.group_name,
        lesson.room,
        lesson.teacher,
        type,
        lesson.parity === "both" ? "" : labels.parity(lesson.parity),
      ]
        .filter(Boolean)
        .join(" · ")
      return {
        key: `lesson:${lesson.id}`,
        kind: "lesson",
        title: lesson.subject || type,
        summary,
        url: `/schedule?${group}lesson=${encodeURIComponent(lesson.id)}`,
        keywords: summary,
      }
    })
}
