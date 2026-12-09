/**
 * Parses a cache version from a number or string input.
 * Handles numeric timestamps and string dates.
 */
export function parseCacheVersion(input: unknown): number | undefined {
  if (typeof input === "number") return Number.isFinite(input) ? input : undefined
  if (typeof input === "string") {
    const trimmed = input.trim()
    if (!trimmed) return undefined
    const numeric = Number(trimmed)
    if (Number.isFinite(numeric)) return numeric
    const parsed = Date.parse(trimmed)
    if (!Number.isNaN(parsed)) return parsed
  }
  return undefined
}
