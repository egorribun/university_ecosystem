import * as v from "valibot"

/** The key every account shared before searches were stored per account. */
const SHARED_KEY = "ue:recent-searches"
const KEY_PREFIX = `${SHARED_KEY}:`
const MAX_RECENT = 5
const RecentSearchesSchema = v.array(v.string())

const keyFor = (owner: string) => `${KEY_PREFIX}${encodeURIComponent(owner)}`

/**
 * One account's latest queries. What the shared key holds cannot be attributed
 * to an account, so it is deleted rather than adopted. Storage may be missing
 * or blocked (private browsing), which reads as no history.
 */
export function readRecentSearches(owner: string | null): string[] {
  if (owner === null) return []
  try {
    localStorage.removeItem(SHARED_KEY)
    const raw = localStorage.getItem(keyFor(owner))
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
    localStorage.setItem(keyFor(owner), JSON.stringify(recent.slice(0, MAX_RECENT)))
  } catch {
    // Storage is full or blocked: the history is optional.
  }
}

/** Deletes every account's recent searches except `keepOwner`'s, and the shared key. */
export function clearRecentSearches(keepOwner: string | null): void {
  try {
    const keep = keepOwner === null ? null : keyFor(keepOwner)
    const stale: string[] = []
    for (let index = 0; index < localStorage.length; index += 1) {
      const key = localStorage.key(index)
      if (key !== null && key !== keep && (key === SHARED_KEY || key.startsWith(KEY_PREFIX))) {
        stale.push(key)
      }
    }
    for (const key of stale) localStorage.removeItem(key)
  } catch {
    // Storage is blocked: there is nothing stored to clear.
  }
}
