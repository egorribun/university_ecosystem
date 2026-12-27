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
const EVENT_REGISTRATION_PREFIX = "event:reg:"
const EVENT_QR_PREFIX = "event:qr:"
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

export const eventRegistrationKey = (eventId: string, userId: number | string) =>
  `${EVENT_REGISTRATION_PREFIX}${eventId}:${userId}`
export const eventQrKey = (eventId: string, userId: number | string | undefined) =>
  `${EVENT_QR_PREFIX}${eventId}:${userId ?? "anon"}`

// idb-keyval
const LESSON_NOTE_PREFIX = "schedule:notes:"

/** One account's note for one lesson; the id is what the notes hook keys its state by. */
export const lessonNoteId = (owner: string, lesson: string) => JSON.stringify([owner, lesson])
/** Notes saved before they were scoped to an account were keyed by lesson alone. */
export const lessonNoteKey = (noteId: string) => `${LESSON_NOTE_PREFIX}v2:${noteId}`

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
  { prefix: EVENT_REGISTRATION_PREFIX, isOwnedBy: (key, owner) => key.endsWith(`:${owner}`) },
  { prefix: EVENT_QR_PREFIX, isOwnedBy: (key, owner) => key.endsWith(`:${owner}`) },
]

/**
 * Deletes every account's own data from localStorage except `keepOwner`'s:
 * recent searches, bookmarks, the offline news list snapshots (every language)
 * and event registration flags with their QR tokens.
 * Idempotent, and a blocked storage is a no-op.
 */
export function clearAccountLocalStorage(keepOwner: string | null): void {
  try {
    const stale: string[] = []
    const keys = Array.from({ length: localStorage.length }, (_, index) => localStorage.key(index))
    for (const key of keys) {
      if (key === null) continue
      const family = LOCAL_STORAGE_FAMILIES.find(({ prefix }) => key.startsWith(prefix))
      if (family && !(keepOwner !== null && family.isOwnedBy(key, keepOwner))) stale.push(key)
    }
    for (const key of stale) localStorage.removeItem(key)
  } catch {
    // Storage is blocked: there is nothing stored to clear.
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
  return !key.startsWith(lessonNoteKey(`${ownerPrefix},`))
}
