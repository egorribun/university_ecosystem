import type { EventTabKey } from "./types"

export type EventsTotalInput = {
  tab: EventTabKey
  /** True when category, date range or "upcoming" hide events the server counted. */
  narrowsClientSide: boolean
  /** Events left after the client-side filters. */
  visibleCount: number
  /** First-page `total` the server computed with the same server-side filters. */
  serverTotal: number | null | undefined
  /** Every page is loaded and no request for the first page is pending. */
  isComplete: boolean
}

const isCount = (value: number | null | undefined): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= 0

/**
 * Every event that matches the active filters, not only the loaded pages, for
 * the Events page header. `undefined` while the number is not known yet, so the
 * header never presents a partial count as the total.
 */
export const resolveEventsTotal = ({
  tab,
  narrowsClientSide,
  visibleCount,
  serverTotal,
  isComplete,
}: EventsTotalInput): number | undefined => {
  // "My events" is paged page-by-page and its API does not return a total.
  if (tab === "my") return undefined
  // A complete list is the exact answer, also for client-side filters.
  if (isComplete) return visibleCount
  // Client-side filters can only be counted once every page has loaded.
  if (narrowsClientSide) return undefined
  return isCount(serverTotal) ? Math.max(serverTotal, visibleCount) : undefined
}
