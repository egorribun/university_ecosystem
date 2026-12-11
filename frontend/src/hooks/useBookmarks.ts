import { useCallback, useEffect, useSyncExternalStore } from "react"
import * as v from "valibot"
import { useAuthStore } from "@/stores/useAuthStore"

const STORAGE_KEY_PREFIX = "news:bookmarks"
const CHANNEL_NAME = "ecosystem.news.bookmarks"
const EMPTY_SERVER_SNAPSHOT = new Set<string>()

const BookmarkIdSchema = v.pipe(v.string(), v.minLength(1))
const ScopeSchema = v.pipe(v.string(), v.minLength(1))
const ClockSchema = v.pipe(v.number(), v.safeInteger(), v.minValue(0))
const ActorSchema = v.pipe(v.string(), v.regex(/^[A-Za-z0-9_-]{1,128}$/))

const BookmarkRecordSchema = v.object({
  bookmarked: v.boolean(),
  clock: ClockSchema,
  actor: ActorSchema,
})
const StoredBookmarkStateSchema = v.object({
  version: v.literal(2),
  items: v.record(BookmarkIdSchema, BookmarkRecordSchema),
})
const LegacyBookmarkListSchema = v.array(BookmarkIdSchema)
const BookmarkOperationSchema = v.object({
  type: v.literal("bookmark-state"),
  scope: v.optional(v.nullable(ScopeSchema)),
  id: BookmarkIdSchema,
  bookmarked: v.boolean(),
  clock: ClockSchema,
  actor: ActorSchema,
})

type BookmarkRecord = v.InferOutput<typeof BookmarkRecordSchema>
type BookmarkOperation = v.InferOutput<typeof BookmarkOperationSchema>

function readActiveScope(): string | null {
  const { user, loading } = useAuthStore.getState()
  return user && !loading ? user.id : null
}

function storageKeyForScope(scope: string | null): string {
  return scope ? `${STORAGE_KEY_PREFIX}:${scope}` : STORAGE_KEY_PREFIX
}

/* ── External store for cross-tab sync ── */
let activeScope: string | null = readActiveScope()
let bookmarkRecords: Map<string, BookmarkRecord> = loadScopeRecords(activeScope)
let bookmarkSet = createBookmarkSet(bookmarkRecords)
let lamportClock = highestClock(bookmarkRecords)
let listeners: Array<() => void> = []

function createActorId(): string {
  try {
    const id = globalThis.crypto?.randomUUID?.()
    if (id) return id
  } catch {
    // Some browser contexts do not expose randomUUID.
  }
  return `tab-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`
}

const actorId = createActorId()

function decodeStoredRecords(value: unknown): Map<string, BookmarkRecord> {
  const legacy = v.safeParse(LegacyBookmarkListSchema, value)
  if (legacy.success) {
    return new Map(legacy.output.map((id) => [id, { bookmarked: true, clock: 0, actor: "legacy" }]))
  }

  const stored = v.safeParse(StoredBookmarkStateSchema, value)
  if (!stored.success) return new Map()
  return new Map(Object.entries(stored.output.items))
}

function loadFromStorage(scope: string | null = activeScope): Map<string, BookmarkRecord> {
  try {
    if (typeof localStorage === "undefined") return new Map()
    const raw = localStorage.getItem(storageKeyForScope(scope))
    return raw ? decodeStoredRecords(JSON.parse(raw) as unknown) : new Map()
  } catch {
    return new Map()
  }
}

/**
 * Load a scope's records. Bookmarks saved before per-account scoping live under
 * the bare prefix: the first signed-in account adopts them once, and the legacy
 * key is removed only after the merged state is stored.
 */
function loadScopeRecords(scope: string | null): Map<string, BookmarkRecord> {
  const records = loadFromStorage(scope)
  if (!scope) return records
  try {
    if (localStorage.getItem(STORAGE_KEY_PREFIX) === null) return records
    const merged = mergeRecords(records, loadFromStorage(null))
    localStorage.setItem(
      storageKeyForScope(scope),
      JSON.stringify({ version: 2, items: Object.fromEntries(merged) })
    )
    localStorage.removeItem(STORAGE_KEY_PREFIX)
    return merged
  } catch {
    // Storage unavailable or full: keep the legacy key for a later attempt.
    return records
  }
}

function recordsEqual(
  left: ReadonlyMap<string, BookmarkRecord>,
  right: ReadonlyMap<string, BookmarkRecord>
): boolean {
  if (left.size !== right.size) return false
  for (const [id, leftRecord] of left) {
    const rightRecord = right.get(id)
    if (
      !rightRecord ||
      leftRecord.bookmarked !== rightRecord.bookmarked ||
      leftRecord.clock !== rightRecord.clock ||
      leftRecord.actor !== rightRecord.actor
    ) {
      return false
    }
  }
  return true
}

function compareRecords(left: BookmarkRecord, right: BookmarkRecord): number {
  if (left.clock !== right.clock) return left.clock > right.clock ? 1 : -1
  if (left.actor !== right.actor) return left.actor > right.actor ? 1 : -1
  if (left.bookmarked !== right.bookmarked) return left.bookmarked ? 1 : -1
  return 0
}

function mergeRecords(
  ...sources: ReadonlyMap<string, BookmarkRecord>[]
): Map<string, BookmarkRecord> {
  const merged = new Map<string, BookmarkRecord>()
  for (const source of sources) {
    for (const [id, candidate] of source) {
      const current = merged.get(id)
      if (!current || compareRecords(candidate, current) > 0) merged.set(id, candidate)
    }
  }
  return merged
}

function createBookmarkSet(records: ReadonlyMap<string, BookmarkRecord>): Set<string> {
  return new Set([...records].filter(([, record]) => record.bookmarked).map(([id]) => id))
}

function highestClock(records: ReadonlyMap<string, BookmarkRecord>): number {
  let highest = 0
  for (const record of records.values()) highest = Math.max(highest, record.clock)
  return highest
}

function replaceRecords(next: Map<string, BookmarkRecord>): boolean {
  if (recordsEqual(bookmarkRecords, next)) return false
  bookmarkRecords = next
  bookmarkSet = createBookmarkSet(next)
  lamportClock = Math.max(lamportClock, highestClock(next))
  return true
}

const MAX_BOOKMARK_TOMBSTONES = 500

function pruneTombstones(records: Map<string, BookmarkRecord>): Map<string, BookmarkRecord> {
  const tombstones: Array<[string, BookmarkRecord]> = []
  for (const entry of records.entries()) {
    if (!entry[1].bookmarked) tombstones.push(entry)
  }
  if (tombstones.length <= MAX_BOOKMARK_TOMBSTONES) return records
  tombstones.sort((a, b) => a[1].clock - b[1].clock)
  const excess = tombstones.length - MAX_BOOKMARK_TOMBSTONES
  const pruned = new Map(records)
  for (let i = 0; i < excess; i++) {
    pruned.delete(tombstones[i]![0])
  }
  return pruned
}

function writeBookmarkRecords(): void {
  const bounded = pruneTombstones(bookmarkRecords)
  if (bounded !== bookmarkRecords) {
    replaceRecords(bounded)
  }
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(
        storageKeyForScope(activeScope),
        JSON.stringify({ version: 2, items: Object.fromEntries(bookmarkRecords) })
      )
    }
  } catch {
    // RZ-31-03: Safari private browsing guard
  }
}

function persistMergedState(): boolean {
  const changed = replaceRecords(
    pruneTombstones(mergeRecords(bookmarkRecords, loadFromStorage(activeScope)))
  )
  lamportClock = Math.max(lamportClock, highestClock(bookmarkRecords))
  writeBookmarkRecords()
  return changed
}

function resetForScope(nextScope: string | null) {
  activeScope = nextScope
  bookmarkRecords = loadScopeRecords(nextScope)
  bookmarkSet = createBookmarkSet(bookmarkRecords)
  lamportClock = highestClock(bookmarkRecords)
  emitChange()
}

function handleStorageEvent(event: StorageEvent) {
  if (event.key !== null && event.key !== storageKeyForScope(activeScope)) return
  resetForScope(activeScope)
}

useAuthStore.subscribe(() => {
  const nextScope = readActiveScope()
  if (nextScope !== activeScope) {
    resetForScope(nextScope)
  }
})

function emitChange() {
  for (const listener of listeners) listener()
}

function getSnapshot(): Set<string> {
  return bookmarkSet
}

function getServerSnapshot(): Set<string> {
  return EMPTY_SERVER_SNAPSHOT
}

function subscribe(listener: () => void): () => void {
  if (listeners.length === 0) {
    window.addEventListener("storage", handleStorageEvent)
    ensureChannel()
  }
  listeners.push(listener)
  return () => {
    listeners = listeners.filter((l) => l !== listener)
    if (listeners.length === 0) {
      window.removeEventListener("storage", handleStorageEvent)
      if (channel) {
        try {
          channel.close()
        } catch {
          // Ignore close errors in restricted environments.
        }
        channel = null
      }
    }
  }
}

/* ── BroadcastChannel cross-tab sync ── */
let channel: BroadcastChannel | null = null

function applyOperation(operation: BookmarkOperation) {
  if ((operation.scope ?? null) !== activeScope) return
  lamportClock = Math.max(lamportClock, operation.clock)
  const incoming = new Map<string, BookmarkRecord>([
    [
      operation.id,
      { bookmarked: operation.bookmarked, clock: operation.clock, actor: operation.actor },
    ],
  ])
  const changed = replaceRecords(
    mergeRecords(bookmarkRecords, loadFromStorage(activeScope), incoming)
  )
  const persistedChange = persistMergedState()
  if (changed || persistedChange) emitChange()
}

function ensureChannel() {
  if (channel) return
  try {
    channel = new BroadcastChannel(CHANNEL_NAME)
    channel.onmessage = (event: MessageEvent<unknown>) => {
      const parsed = v.safeParse(BookmarkOperationSchema, event.data)
      if (parsed.success) applyOperation(parsed.output)
    }
  } catch {
    // BroadcastChannel not supported — degrade gracefully
  }
}

function broadcastUpdate(operation: BookmarkOperation) {
  channel?.postMessage(operation)
}

function toggleBookmarkState(id: string) {
  if (!v.safeParse(BookmarkIdSchema, id).success) return

  // Merge the latest durable state once before computing the new desired value,
  // avoiding redundant localStorage reads/writes per click.
  const mergedDurableState = replaceRecords(
    mergeRecords(bookmarkRecords, loadFromStorage(activeScope))
  )
  const highestObservedClock = Math.max(lamportClock, highestClock(bookmarkRecords))
  if (highestObservedClock >= Number.MAX_SAFE_INTEGER) {
    if (mergedDurableState) {
      writeBookmarkRecords()
      emitChange()
    }
    return
  }
  const operation: BookmarkOperation = {
    type: "bookmark-state",
    scope: activeScope,
    id,
    bookmarked: !bookmarkSet.has(id),
    clock: highestObservedClock + 1,
    actor: actorId,
  }
  lamportClock = operation.clock
  replaceRecords(
    pruneTombstones(
      mergeRecords(
        bookmarkRecords,
        new Map([
          [id, { bookmarked: operation.bookmarked, clock: operation.clock, actor: actorId }],
        ])
      )
    )
  )
  writeBookmarkRecords()
  broadcastUpdate(operation)
  emitChange()
}

export function toggleNewsBookmark(id: string): void {
  toggleBookmarkState(id)
}

/**
 * Granular selector hook so individual cards subscribe only to their own
 * bookmark membership instead of re-rendering every card in a feed.
 */
export function useIsBookmarked(id: string): boolean {
  useEffect(() => {
    ensureChannel()
  }, [])

  return useSyncExternalStore(
    subscribe,
    () => bookmarkSet.has(id),
    () => false
  )
}

/**
 * Hook for managing news bookmarks.
 * Persisted in localStorage with cross-tab sync via per-bookmark operations.
 */
export function useBookmarks() {
  useEffect(() => {
    ensureChannel()
  }, [])

  const bookmarks = useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot)

  const isBookmarked = useCallback((id: string) => bookmarks.has(id), [bookmarks])
  const toggleBookmark = useCallback((id: string) => toggleBookmarkState(id), [])

  const bookmarkCount = bookmarks.size

  return { bookmarks, isBookmarked, toggleBookmark, bookmarkCount } as const
}
