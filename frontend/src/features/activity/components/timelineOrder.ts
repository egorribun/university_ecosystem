/** Orders timeline entries newest first; entries whose date cannot be read go last. */
export function compareNewestFirst(a: { date: string }, b: { date: string }): number {
  const da = new Date(a.date).getTime()
  const db = new Date(b.date).getTime()
  if (Number.isNaN(da) && Number.isNaN(db)) return 0
  if (Number.isNaN(da)) return 1
  if (Number.isNaN(db)) return -1
  return db - da
}
