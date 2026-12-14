type LessonViewer = { id?: unknown; role?: unknown } | null | undefined

/** Staff who may add lessons to any group's timetable. */
export function canAddLesson(user: LessonViewer): boolean {
  return user?.role === "admin" || user?.role === "teacher"
}

/**
 * Mirrors the backend rule for changing or deleting a lesson: an admin may
 * change any lesson, a teacher only a lesson they created. Lessons without a
 * known creator (seeded or legacy rows) are admin-only.
 */
export function canManageLesson(user: LessonViewer, creatorId: unknown): boolean {
  if (!user) return false
  if (user.role === "admin") return true
  return (
    user.role === "teacher" &&
    typeof creatorId === "string" &&
    creatorId !== "" &&
    user.id === creatorId
  )
}
