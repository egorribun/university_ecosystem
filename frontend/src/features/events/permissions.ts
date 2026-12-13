type EventViewer = { id?: unknown; role?: unknown } | null | undefined

/**
 * Mirrors the backend `event#edit` and `event#delete` permissions: an admin
 * may change any event, anyone else only an event they created.
 */
export function canManageEvent(user: EventViewer, createdBy: unknown): boolean {
  if (!user) return false
  if (user.role === "admin") return true
  return typeof createdBy === "string" && createdBy !== "" && user.id === createdBy
}
