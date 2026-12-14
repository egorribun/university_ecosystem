import * as v from "valibot"

import { SHARED_RECENT_SEARCHES_KEY, recentSearchesKey } from "./accountLocalData"

const MAX_RECENT = 5
const RecentSearchesSchema = v.array(v.string())

/**
 * One account's latest queries. What the shared key holds cannot be attributed
 * to an account, so it is deleted rather than adopted. Storage may be missing
 * or blocked (private browsing), which reads as no history.
 */
export function readRecentSearches(owner: string | null): string[] {
  if (owner === null) return []
  try {
    localStorage.removeItem(SHARED_RECENT_SEARCHES_KEY)
    const raw = localStorage.getItem(recentSearchesKey(owner))
    if (!raw) return []
    const parsed = v.safeParse(RecentSearchesSchema, JSON.parse(raw))
    return parsed.success ? parsed.output.slice(0, MAX_RECENT) : []
  } catch {
    return []
  }
}

export function saveRecentSearch(owner: string | null, query: string): void {
  if (owner === null) return
  try {
    const recent = readRecentSearches(owner).filter((entry) => entry !== query)
    recent.unshift(query)
    localStorage.setItem(recentSearchesKey(owner), JSON.stringify(recent.slice(0, MAX_RECENT)))
  } catch {
    // Storage is full or blocked: the history is optional.
  }
}
