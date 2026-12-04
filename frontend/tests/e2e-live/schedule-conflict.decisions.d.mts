export type ConflictLanguage = "ru" | "en"

export interface LiveLesson {
  id: string
  group_id?: string
  weekday: string
  start_time: string
  end_time: string
  parity?: string | null
  subject?: string | null
  teacher?: string | null
  room?: string | null
  lesson_type?: string | null
}

export interface ConflictPair {
  lesson: LiveLesson
  conflict: LiveLesson
}

export type EditableLessonField =
  "subject" | "teacher" | "room" | "lesson_type" | "start_time" | "end_time" | "parity"

export declare const SCHEDULE_CONFLICT_DETAIL: Readonly<Record<ConflictLanguage, string>>
export declare const SCHEDULE_UPDATE_FIELDS: readonly string[]
export declare const EDITABLE_LESSON_FIELDS: readonly EditableLessonField[]
export declare function selectConflictPair(lessons: unknown): ConflictPair | null
export declare function selectUiConflictPair(lessons: unknown): ConflictPair | null
export declare function conflictingTimesPatch(conflict: LiveLesson): {
  start_time: string
  end_time: string
}
export declare function utcClockTime(value: unknown): string | null
export declare function isLocalizedConflictProblem(
  status: number,
  contentType: string | undefined,
  body: unknown,
  language: ConflictLanguage
): boolean
export declare function onlyScheduleUpdateFields(body: unknown): boolean
export declare function lessonRestorePatch(
  original: LiveLesson,
  current: LiveLesson | undefined
): Record<EditableLessonField, string | null> | null
