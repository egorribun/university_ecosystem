/**
 * Browser storage that holds one account's own data, and the wipe that removes it.
 *
 * Every key is built here so the writers and the wipe cannot drift apart. The
 * wipe runs whenever an account ends in this browser (sign-out, expiry, a forced
 * 401, another tab's sign-out or a switch to another account); only the data of
 * the account that stays is kept.
 */

// localStorage
const RECENT_SEARCHES_KEY = "ue:recent-searches"
const BOOKMARKS_KEY = "news:bookmarks"
const NEWS_LIST_ACCOUNT_PREFIX = "news:list:account:"
const EVENTS_LIST_ACCOUNT_PREFIX = "events:list:account:"
const PUSH_EDUCATION_DISMISS_PREFIX = "ecosystem.push.education.dismissedAt:"
const EVENT_REGISTRATION_PREFIX = "event:reg:"
const EVENT_QR_PREFIX = "event:qr:"
export const PUSH_TOPICS_KEY = "push:last_topics"
const PUSH_TOPICS_VERSION = 2
// What removed features stored (releases up to 1.0.1): the last Spotify track and
// the buffers of the live push pop-ups. Nothing writes these now, so they are
// dropped on start and by every account wipe.
const RETIRED_KEY_PREFIXES = ["spotify:now-playing:last", "livePushToastBuffer"]

/** The key every account shared before recent searches were stored per account. */
export const SHARED_RECENT_SEARCHES_KEY = RECENT_SEARCHES_KEY
export const recentSearchesKey = (owner: string) =>
  `${RECENT_SEARCHES_KEY}:${encodeURIComponent(owner)}`

/** Bookmarks saved before they were scoped to an account live under the bare key. */
export const bookmarksKey = (scope: string | null) =>
  scope ? `${BOOKMARKS_KEY}:${scope}` : BOOKMARKS_KEY
export const LEGACY_BOOKMARKS_KEY = BOOKMARKS_KEY

/**
 * The offline snapshot of the news list one account last saw, one entry per
 * language. It holds that account's `is_liked` flags, and its key carries the id.
 * `encodeURIComponent` leaves no ":" in the owner segment, so one owner's keys
 * can never start with another owner's prefix.
 */
const newsListOwnerPrefix = (owner: string) =>
  `${NEWS_LIST_ACCOUNT_PREFIX}${encodeURIComponent(owner)}:`
export const newsListKey = (owner: string, language: string) =>
  `${newsListOwnerPrefix(owner)}${language}`

const eventsListOwnerPrefix = (owner: string) =>
  `${EVENTS_LIST_ACCOUNT_PREFIX}${encodeURIComponent(owner)}:`
export const eventsListLegacyKey = (owner: string, language: string, activity: string) =>
  `${eventsListOwnerPrefix(owner)}${language}:${activity}`

export const pushEducationDismissKey = (userId: string | number) =>
  `${PUSH_EDUCATION_DISMISS_PREFIX}${userId}`

export const eventRegistrationKey = (eventId: string, userId: number | string) =>
  `${EVENT_REGISTRATION_PREFIX}${eventId}:${userId}`

// idb-keyval (retired lesson notes; prefix retained so sign-out still wipes older entries)
const LESSON_NOTE_PREFIX = "schedule:notes:"

// sessionStorage
const CHAT_REPLAY_CHECKPOINT_PREFIX = "university.chat.replay.v2:"

export const chatReplayCheckpointKey = (owner: string) =>
  `${CHAT_REPLAY_CHECKPOINT_PREFIX}${encodeURIComponent(owner)}`

type LocalFamily = {
  prefix: string
  /** Whether `key` belongs to `owner`, the account that stays. */
  isOwnedBy: (key: string, owner: string) => boolean
}

const LOCAL_STORAGE_FAMILIES: readonly LocalFamily[] = [
  { prefix: RECENT_SEARCHES_KEY, isOwnedBy: (key, owner) => key === recentSearchesKey(owner) },
  { prefix: BOOKMARKS_KEY, isOwnedBy: (key, owner) => key === bookmarksKey(owner) },
  ...RETIRED_KEY_PREFIXES.map((prefix) => ({ prefix, isOwnedBy: () => false })),
  {
    prefix: NEWS_LIST_ACCOUNT_PREFIX,
    isOwnedBy: (key, owner) => key.startsWith(newsListOwnerPrefix(owner)),
  },
  {
    prefix: EVENTS_LIST_ACCOUNT_PREFIX,
    isOwnedBy: (key, owner) => key.startsWith(eventsListOwnerPrefix(owner)),
  },
  {
    prefix: PUSH_EDUCATION_DISMISS_PREFIX,
    isOwnedBy: (key, owner) => key === pushEducationDismissKey(owner),
  },
  { prefix: EVENT_REGISTRATION_PREFIX, isOwnedBy: (key, owner) => key.endsWith(`:${owner}`) },
  { prefix: EVENT_QR_PREFIX, isOwnedBy: (key, owner) => key.endsWith(`:${owner}`) },
]

/**
 * Prunes `push:last_topics` so only `keepOwner`'s entry remains, dropping
 * shared and other accounts' selections. Removes the key when nobody stays or
 * when the stored payload is unreadable, legacy, or lacks `keepOwner`.
 * Returns whether the stored value was modified or removed.
 */
export function prunePushTopicsStorage(keepOwner: string | null): boolean {
  try {
    const raw = localStorage.getItem(PUSH_TOPICS_KEY)
    if (raw === null) return false
    if (keepOwner === null) {
      localStorage.removeItem(PUSH_TOPICS_KEY)
      return true
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      localStorage.removeItem(PUSH_TOPICS_KEY)
      return true
    }
    if (!parsed) {
      localStorage.removeItem(PUSH_TOPICS_KEY)
      return true
    }
    const record = parsed as Record<string, unknown>
    const perUser = record.perUser
    if (!perUser || typeof perUser !== "object" || Array.isArray(perUser)) {
      localStorage.removeItem(PUSH_TOPICS_KEY)
      return true
    }
    const perUserMap = perUser as Record<string, unknown>
    if (!Object.prototype.hasOwnProperty.call(perUserMap, keepOwner)) {
      localStorage.removeItem(PUSH_TOPICS_KEY)
      return true
    }
    if (Object.keys(perUserMap).length === 1 && !("shared" in record) && !("topics" in record)) {
      return false
    }
    localStorage.setItem(
      PUSH_TOPICS_KEY,
      JSON.stringify({
        version: PUSH_TOPICS_VERSION,
        perUser: { [keepOwner]: perUserMap[keepOwner] },
      })
    )
    return true
  } catch {
    // Storage is blocked: there is nothing stored to prune.
    return false
  }
}

/**
 * Deletes every account's own data from localStorage except `keepOwner`'s:
 * recent searches, bookmarks, retired feature entries (the last Spotify track
 * and live push pop-up buffers), the offline news list snapshots (every
 * language), legacy events snapshots, push education dismissals, event
 * registration flags with their QR tokens, and other accounts' or shared push
 * topics. `keepKey` stays too.
 * Returns whether anything was found to delete.
 * Idempotent, and a blocked storage is a no-op.
 */
export function clearAccountLocalStorage(keepOwner: string | null, keepKey?: string): boolean {
  try {
    const stale: string[] = []
    const keys = Array.from({ length: localStorage.length }, (_, index) => localStorage.key(index))
    for (const key of keys) {
      if (key === null || key === keepKey) continue
      const family = LOCAL_STORAGE_FAMILIES.find(({ prefix }) => key.startsWith(prefix))
      if (family && !(keepOwner !== null && family.isOwnedBy(key, keepOwner))) stale.push(key)
    }
    for (const key of stale) localStorage.removeItem(key)
    const prunedTopics = prunePushTopicsStorage(keepOwner)
    return stale.length > 0 || prunedTopics
  } catch {
    // Storage is blocked: there is nothing stored to clear.
    return false
  }
}

/**
 * Deletes every account's chat replay checkpoints from sessionStorage except
 * `keepOwner`'s. Returns whether anything was found to delete.
 * Idempotent, and a blocked or absent storage is a no-op.
 */
export function clearAccountSessionStorage(keepOwner: string | null): boolean {
  try {
    const keepKey = keepOwner === null ? null : chatReplayCheckpointKey(keepOwner)
    const stale: string[] = []
    const keys = Array.from({ length: sessionStorage.length }, (_, index) =>
      sessionStorage.key(index)
    )
    for (const key of keys) {
      if (key !== null && key.startsWith(CHAT_REPLAY_CHECKPOINT_PREFIX) && key !== keepKey) {
        stale.push(key)
      }
    }
    for (const key of stale) sessionStorage.removeItem(key)
    return stale.length > 0
  } catch {
    // Storage is blocked or unavailable: there is nothing stored to clear.
    return false
  }
}

/** Drops what a removed feature left in localStorage. A blocked storage is a no-op. */
export function clearRetiredLocalStorage(): void {
  try {
    const keys = Array.from({ length: localStorage.length }, (_, index) => localStorage.key(index))
    for (const key of keys) {
      if (key !== null && RETIRED_KEY_PREFIXES.some((prefix) => key.startsWith(prefix))) {
        localStorage.removeItem(key)
      }
    }
  } catch {
    // Storage is blocked: there is nothing stored to clear.
  }
}

/**
 * Whether an idb-keyval key is a lesson note that must go: any note, current or
 * from before notes were scoped to an account, except `keepOwner`'s.
 */
export function isStaleLessonNoteKey(key: IDBValidKey, keepOwner: string | null): boolean {
  if (typeof key !== "string" || !key.startsWith(LESSON_NOTE_PREFIX)) return false
  if (keepOwner === null) return true
  const ownerPrefix = JSON.stringify([keepOwner]).slice(0, -1)
  return !key.startsWith(`${LESSON_NOTE_PREFIX}v2:${ownerPrefix},`)
}
