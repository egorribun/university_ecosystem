export type ConflictLanguage = "ru" | "en"

export interface LiveLesson {
  id: string
  group_id?: string
  weekday: string
  start_time: string
  end_time: string
  parity?: string | null
}

export interface ConflictPair {
  lesson: LiveLesson
  conflict: LiveLesson
}

export declare const SCHEDULE_CONFLICT_DETAIL: Readonly<Record<ConflictLanguage, string>>
export declare function selectConflictPair(lessons: unknown): ConflictPair | null
export declare function conflictingTimesPatch(conflict: LiveLesson): {
  start_time: string
  end_time: string
}
export declare function isLocalizedConflictProblem(
  status: number,
  contentType: string | undefined,
  body: unknown,
  language: ConflictLanguage
): boolean
