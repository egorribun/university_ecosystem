import { CancelledError, QueryClient, type QueryObserver } from "@tanstack/react-query"
import { get, set, del, keys } from "idb-keyval"
import type { PersistedClient, Persister } from "@tanstack/react-query-persist-client"
import { createSessionMutationCache } from "./sessionMutationCache"
import {
  captureSessionEpoch,
  invalidateSessionEpoch,
  getBrowserSessionGeneration,
  isCurrentBrowserSession,
} from "@/stores/sessionEpoch"
import { useAuthStore } from "@/stores/useAuthStore"
import { purgeOfflineDatabase } from "@/db/purge"
import { logError } from "@/app/logger"
import {
  clearAccountLocalStorage,
  LEGACY_BOOKMARKS_KEY,
  clearRetiredLocalStorage,
  isStaleLessonNoteKey,
} from "@/utils/accountLocalData"
import {
  ENCRYPTED_CACHE_PLACEHOLDER_USER_ID,
  SSR_STUB_USER_ID,
  getConfirmedUserId,
  waitForConfirmedUserId,
} from "@/stores/authIdentity"
import { shouldRetryQuery } from "@/api/hooks/queryRetry"
import { SEND_MESSAGE_MUTATION_KEY } from "@/hooks/sendMessageMutationKey"
import type { UserState } from "@/types/Auth"

const DEFAULT_STALE_MS = 5 * 60_000 // 5 minutes - standard freshness
const DEFAULT_CACHE_MS = 30 * 60_000 // 30 minutes - persistent window

const parseDuration = (value: string | undefined, fallback: number) => {
  if (!value) return fallback

  const parsed = Number.parseInt(String(value), 10)
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback

  return parsed
}

const staleTime = parseDuration(import.meta.env.VITE_QUERY_STALE_TIME_MS, DEFAULT_STALE_MS)
const gcTime = parseDuration(import.meta.env.VITE_QUERY_CACHE_TTL_MS, DEFAULT_CACHE_MS)

import type { PersistQueryClientOptions } from "@tanstack/react-query-persist-client"

const defaultOptions = {
  queries: {
    staleTime,
    gcTime,
    retry: shouldRetryQuery(1),
    refetchOnWindowFocus: true, // Refresh when user returns to tab
    refetchOnReconnect: "always",
    networkMode: "offlineFirst" as const,
  },
  mutations: {
    retry: 0,
    gcTime: 0,
    networkMode: "offlineFirst" as const,
  },
} as const

const browserClients = new Set<WeakRef<QueryClient>>()

export const createQueryClient = () => {
  const client = new QueryClient({
    defaultOptions,
    mutationCache: createSessionMutationCache(),
  })
  const cancel = client.cancelQueries.bind(client)
  client.cancelQueries = (...args) => {
    const owns = captureSessionEpoch()
    return cancel(...args).then(() => {
      // Every asynchronous optimistic callback in this app suspends here before
      // reading/writing its snapshot. Reject it if the account changed meanwhile.
      if (!owns()) throw new CancelledError({ silent: true })
    })
  }
  if (typeof window !== "undefined") browserClients.add(new WeakRef(client))
  return client
}

export const queryClient = createQueryClient()

// Limit IDB persist size.
// Without a guard, a large query cache (many chats + long event lists) triggers
// a QuotaExceededError that propagates as an unhandled rejection and crashes the
// app silently. Graceful degradation: skip persist when too large, clear when
// the quota is already exhausted.
//
// Reduced default from 50 MB to 20 MB.
// 50 MB is aggressive for mobile devices with limited storage. The responsive
// helper uses navigator.storage.estimate() to pick a device-appropriate limit.
const DEFAULT_IDB_QUOTA_BYTES = 20 * 1024 * 1024 // 20 MB
const MAX_IDB_QUOTA_BYTES = 50 * 1024 * 1024 // 50 MB cap

let _resolvedQuota: number | null = null

function isPositiveFiniteQuota(value: unknown): value is number {
  if (!Number.isFinite(value)) return false
  return (value as number) > 0
}

async function readStorageEstimate(): Promise<StorageEstimate | undefined> {
  if (typeof navigator === "undefined") return undefined

  const storage = navigator.storage
  if (storage === undefined) return undefined

  const estimate = storage.estimate
  if (typeof estimate !== "function") return undefined

  // Keep the synchronous guard operations outside this rejection handler so
  // only the browser API's asynchronous failure is degraded to the default
  // quota.  Using Promise.catch also keeps that contract explicit without a
  // redundant try/catch whose empty-body mutant would be equivalent.
  const pendingEstimate = estimate.call(storage)
  return await pendingEstimate.catch(() => undefined)
}

async function getIdbQuotaBytes(): Promise<number> {
  if (_resolvedQuota !== null) return _resolvedQuota
  const estimate = await readStorageEstimate()
  if (estimate !== undefined) {
    const availableQuota = estimate.quota
    if (isPositiveFiniteQuota(availableQuota)) {
      // Use at most 5% of available storage, capped at 50 MB
      _resolvedQuota = Math.min(Math.floor(availableQuota * 0.05), MAX_IDB_QUOTA_BYTES)
      return _resolvedQuota
    }
  }
  _resolvedQuota = DEFAULT_IDB_QUOTA_BYTES
  return _resolvedQuota
}

/**
 * Fast approximate UTF-16 JSON size estimator with early bailout once `limit`
 * is exceeded. Avoids allocating a full multi-megabyte JSON string on the main
 * thread solely to compare against the IndexedDB quota before `idb-keyval`
 * performs structured cloning.
 */
function estimateSerializedSize(value: unknown, limit: number): number {
  const seen = new WeakSet<object>()
  let total = 0
  const stack: unknown[] = [value]

  while (stack.length > 0 && total <= limit) {
    const current = stack.pop()
    if (current === null || current === undefined) {
      total += 4
      continue
    }
    const type = typeof current
    if (type === "string") {
      total += (current as string).length + 2
    } else if (type === "number") {
      total += Number.isFinite(current) ? String(current).length : 4
    } else if (type === "boolean") {
      total += current ? 4 : 5
    } else if (type === "object") {
      const obj = current as object
      if (seen.has(obj)) continue
      seen.add(obj)
      if (Array.isArray(obj)) {
        total += 2 + Math.max(0, obj.length - 1)
        for (let i = obj.length - 1; i >= 0; i--) {
          stack.push(obj[i])
        }
      } else {
        total += 2
        const entries = Object.entries(obj as Record<string, unknown>)
        let included = 0
        for (let i = entries.length - 1; i >= 0; i--) {
          const [k, v] = entries[i]!
          if (v === undefined || typeof v === "function" || typeof v === "symbol") continue
          total += k.length + 3 + (included > 0 ? 1 : 0)
          included += 1
          stack.push(v)
        }
      }
    }
  }
  return total
}

export function createIDBPersister(idbValidKey: IDBValidKey) {
  return {
    persistClient: async (client: PersistedClient) => {
      try {
        const quota = await getIdbQuotaBytes()
        const estimatedSize = estimateSerializedSize(client, quota)
        if (estimatedSize > quota) {
          // Length in JS is UTF-16 code units ≈ bytes for ASCII-heavy JSON.
          if (import.meta.env.DEV) {
            console.warn(
              `[IDBPersister] Cache too large (${(estimatedSize / 1024 / 1024).toFixed(1)} MB, quota ${(quota / 1024 / 1024).toFixed(0)} MB) — skipping IDB persist`
            )
          }
          return
        }
        await set(idbValidKey, client)
      } catch (err) {
        if (err instanceof DOMException && err.name === "QuotaExceededError") {
          // IndexedDB quota hit: wipe the cache so the app can continue.
          if (import.meta.env.DEV) {
            console.warn("[IDBPersister] IndexedDB quota exceeded — clearing persisted cache")
          }
          await del(idbValidKey)
        } else {
          throw err
        }
      }
    },
    restoreClient: async () => {
      return await get<PersistedClient>(idbValidKey)
    },
    removeClient: async () => {
      await del(idbValidKey)
    },
  } satisfies Persister
}

let cacheIdentity: string | null = null
let cacheEpoch = 0
let restoredClient: PersistedClient | undefined
let persistenceQueue: Promise<void> = Promise.resolve()
const cacheIdentityListeners = new Set<() => void>()

/** Subscribe render barriers to cache-owner changes after retired data is cleared. */
export function subscribeQueryCacheIdentity(listener: () => void) {
  cacheIdentityListeners.add(listener)
  return () => cacheIdentityListeners.delete(listener)
}

/** Read the committed owner used to namespace the browser query cache. */
export const getQueryCacheIdentity = (): string | null => cacheIdentity

/** Whether the current query cache has been committed for this auth owner. */
export const isQueryCacheIdentity = (owner: string | null): boolean => cacheIdentity === owner

/**
 * QueryClient.clear() destroys every query without telling its observers: the
 * in-flight request is aborted and a mounted observer keeps the destroyed query
 * in a pending/fetching state that nothing ever settles, so a list whose first
 * page was cancelled stays empty until its component happens to re-render.
 * Clear, then let the observers that are still mounted rebuild their query.
 *
 * The rebuild waits one task so that components React unmounts in the same
 * commit are gone first and an observer that already re-rendered onto a fresh
 * query is left alone. Pass `refetchLive: false` when the observers are about
 * to lose their session (sign-out): they must not request anything then.
 */
export function clearQueryClient(client: QueryClient, { refetchLive = true } = {}): void {
  const observers = new Set<QueryObserver>()
  if (refetchLive) {
    for (const query of client.getQueryCache().getAll()) {
      for (const observer of query.observers) observers.add(observer)
    }
  }
  client.clear()
  if (observers.size === 0) return
  setTimeout(() => {
    for (const observer of observers) {
      const destroyed = observer.getCurrentQuery()
      // Unmounted, or already re-rendered onto a query that lives in the cache.
      if (!observer.hasListeners() || client.getQueryCache().get(destroyed.queryHash) === destroyed)
        continue
      // The same call a render makes: it builds the replacement query and
      // fetches it when the observer is enabled and the new query is stale.
      observer.setOptions(observer.options)
    }
  }, 0)
}

const retireBrowserQueryState = (refetchLive: boolean) => {
  cacheEpoch += 1
  invalidateSessionEpoch()
  // PersistQueryClientProvider hydrates after awaiting restoreClient. Invalidate
  // the returned object too, closing the final restore-to-hydrate microtask gap.
  if (restoredClient) restoredClient.clientState = { queries: [], mutations: [] }
  restoredClient = undefined
  for (const reference of browserClients) {
    const client = reference.deref()
    if (client) clearQueryClient(client, { refetchLive })
    else browserClients.delete(reference)
  }
}

/**
 * Drops what the browser keeps at rest for an account that left, except what
 * belongs to the incoming owner: the account's localStorage data (recent
 * searches, bookmarks, the offline news list
 * snapshots, event registration flags and QR tokens), the persisted query
 * snapshots, the lesson notes in idb-keyval and the offline RxDB store. The idb-keyval removals are queued behind pending snapshot
 * writes so none can outlive them.
 *
 * At a sign-in no account ends here: only what another one could have left goes,
 * the RxDB store only when something of it was found, and the bookmarks saved
 * before accounts wait for this account to adopt them.
 */
function wipeOfflineAccountData(incomingOwner: string | null, signingIn: boolean): void {
  const found = clearAccountLocalStorage(
    incomingOwner,
    signingIn ? LEGACY_BOOKMARKS_KEY : undefined
  )
  if (typeof indexedDB === "undefined") return
  const keep = incomingOwner === null ? null : scopedKey(incomingOwner)
  const wipe = persistenceQueue.then(async () => {
    const stored = await keys()
    const stale = stored.filter(
      (key): key is string =>
        typeof key === "string" &&
        ((key !== keep && (key === LEGACY_SNAPSHOT_KEY || key.startsWith(SNAPSHOT_KEY_PREFIX))) ||
          isStaleLessonNoteKey(key, incomingOwner))
    )
    if (signingIn && (found || stale.length > 0)) void purgeOfflineDatabase()
    await Promise.all(stale.map((key) => del(key)))
  })
  persistenceQueue = wipe.catch((error: unknown) => {
    logError("[offline] Removing the persisted account data failed", error)
  })
  if (!signingIn) void purgeOfflineDatabase()
}

const updateQueryCacheIdentity = (
  owner: string | null,
  beforeNotify: (() => void) | undefined,
  retireUnchangedIdentity: boolean
): boolean => {
  if (owner === cacheIdentity && !retireUnchangedIdentity) {
    beforeNotify?.()
    return false
  }
  const previousOwner = cacheIdentity
  // Signing out ends the session the mounted observers fetch under.
  const signedOut = owner === null && previousOwner !== null
  cacheIdentity = owner
  retireBrowserQueryState(!signedOut)
  // An account keeps only its own entries. With nobody left, erase only on an
  // answer (sign-out, expiry, 401): an unanswered visit erases nothing.
  if (owner !== null || !useAuthStore.getState().sessionUnknown) {
    wipeOfflineAccountData(owner, previousOwner === null && owner !== null)
  }
  beforeNotify?.()
  for (const listener of cacheIdentityListeners) listener()
  return true
}

/** Publish the identity before rendering a new profile or clearing its caches. */
export function setQueryCacheIdentity(owner: string | null, beforeNotify?: () => void): boolean {
  return updateQueryCacheIdentity(owner, beforeNotify, false)
}

const isBootstrapUser = (user: UserState): boolean => {
  const id: unknown = user?.id
  return id === SSR_STUB_USER_ID || id === ENCRYPTED_CACHE_PLACEHOLDER_USER_ID || id === -1
}

useAuthStore.subscribe((state, previousState) => {
  // A refresh may mark an already-confirmed account loading temporarily.
  if (state.loading && state.user?.id === cacheIdentity) return
  const owner = getConfirmedUserId(state)
  // A role-only SSR hint or encrypted-cache placeholder is not a settled
  // signed-out result. Preserve its request snapshot only in the current
  // browser generation; owner changes still retire prior-account data below.
  const currentBootstrap = isBootstrapUser(state.user) && isCurrentBrowserSession()
  const previousBootstrap = isBootstrapUser(previousState.user)
  const settledWithoutOwner =
    !state.loading &&
    owner === null &&
    !currentBootstrap &&
    (previousState.loading ||
      previousBootstrap ||
      // A later answer, such as another tab's sign-out, settles an open visit.
      (previousState.sessionUnknown && !state.sessionUnknown))
  // The profile commit may already have published an explicit signed-out
  // marker before its passive store bridge runs. Retire all private state, but
  // preserve that null marker only on clients which already committed it.
  const signedOutClients: QueryClient[] = []
  const profileKey = ["users", "me"] as const
  if (settledWithoutOwner && state.user === null) {
    for (const reference of browserClients) {
      const client = reference.deref()
      if (client?.getQueryData(profileKey) === null) signedOutClients.push(client)
    }
  }
  const publishSignedOutSnapshots =
    signedOutClients.length > 0
      ? () => {
          for (const client of signedOutClients) client.setQueryData(profileKey, null)
        }
      : undefined
  updateQueryCacheIdentity(owner, publishSignedOutSnapshots, settledWithoutOwner)
})

const SNAPSHOT_KEY_PREFIX = "reactQuery:v2:"
const LEGACY_SNAPSHOT_KEY = "reactQuery"
const scopedKey = (owner: string) => `${SNAPSHOT_KEY_PREFIX}${encodeURIComponent(owner)}`
// Reject malformed snapshots before filtering, owner checks, or restore.
const isObjectRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const hasPersistedClientShape = (value: unknown): value is PersistedClient => {
  if (
    !isObjectRecord(value) ||
    typeof value.timestamp !== "number" ||
    !Number.isFinite(value.timestamp) ||
    typeof value.buster !== "string" ||
    !isObjectRecord(value.clientState)
  )
    return false

  const { queries, mutations } = value.clientState
  return (
    Array.isArray(queries) &&
    Array.isArray(mutations) &&
    queries.every(
      (query) =>
        isObjectRecord(query) &&
        typeof query.queryHash === "string" &&
        Array.isArray(query.queryKey) &&
        typeof query.dehydratedAt === "number" &&
        Number.isFinite(query.dehydratedAt) &&
        isObjectRecord(query.state) &&
        (query.meta === undefined || isObjectRecord(query.meta))
    ) &&
    mutations.every(
      (mutation) =>
        isObjectRecord(mutation) &&
        (mutation.mutationKey === undefined || Array.isArray(mutation.mutationKey)) &&
        isObjectRecord(mutation.state) &&
        (mutation.meta === undefined || isObjectRecord(mutation.meta))
    )
  )
}
const isCurrentUserProfileKey = (queryKey: readonly unknown[]) =>
  queryKey.length === 2 && queryKey[0] === "users" && queryKey[1] === "me"
const isCurrentUserProfileQuery = (query: PersistedClient["clientState"]["queries"][number]) =>
  isCurrentUserProfileKey(query.queryKey)

// When a profile witness is present, validate it before removing it. New
// snapshots omit the profile, so their owner is established by the confirmed
// auth identity and the exact per-owner storage namespace instead.
const belongsToOwner = (client: PersistedClient, owner: string) => {
  const profiles = client.clientState.queries.filter(isCurrentUserProfileQuery)
  if (profiles.length > 1) return false

  const profile = profiles[0]
  if (!profile) return true
  const data = profile.state.data as { id?: unknown } | undefined
  return data?.id === owner
}

const withoutSensitiveQueries = (client: PersistedClient): PersistedClient => ({
  ...client,
  clientState: {
    ...client.clientState,
    queries: client.clientState.queries.filter(
      (query) =>
        query.meta?.persist !== false &&
        !isCurrentUserProfileQuery(query) &&
        // Older snapshots predate the notification hook's persist:false flag.
        // Remove that exact private list from disk and hydration on upgrade.
        !(
          query.queryKey.length === 2 &&
          query.queryKey[0] === "notifications" &&
          query.queryKey[1] === "list"
        ) &&
        // Older snapshots predate the admin factories' persist:false flag. Admin
        // lists hold other people's e-mails, IPs and user agents.
        query.queryKey[0] !== "admin" &&
        // Releases up to 1.0.1 persisted the track the removed Spotify integration played.
        query.queryKey[0] !== "spotify"
    ),
  },
})

const withoutNonPersistentMutations = (client: PersistedClient): PersistedClient => ({
  ...client,
  clientState: {
    ...client.clientState,
    mutations: client.clientState.mutations.filter((mutation) => {
      if (mutation.meta?.persist === false) return false
      const key = mutation.mutationKey
      return !(
        key !== undefined &&
        key.length === SEND_MESSAGE_MUTATION_KEY.length &&
        SEND_MESSAGE_MUTATION_KEY.every((segment, index) => key[index] === segment)
      )
    }),
  },
})

const isExactNewsListQueryKey = (queryKey: readonly unknown[]): boolean => {
  if (queryKey.length !== 3) return false
  if (queryKey[0] !== "news") return false
  if (queryKey[1] !== "list" && queryKey[1] !== "anonymous-list") return false

  const filters = queryKey[2]
  if (!isObjectRecord(filters)) return false
  return (
    typeof filters.language === "string" &&
    typeof filters.limit === "number" &&
    Number.isInteger(filters.limit) &&
    filters.limit >= 1
  )
}

const isOptionalString = (value: unknown): boolean =>
  value === undefined || value === null || typeof value === "string"

const hasSafeNewsListInfiniteData = (value: unknown): boolean => {
  if (!isObjectRecord(value)) return false
  const { pages, pageParams } = value
  if (!Array.isArray(pages) || !Array.isArray(pageParams) || pages.length !== pageParams.length)
    return false
  if (
    !Array.from(pageParams).every(
      (pageParam) => pageParam === null || typeof pageParam === "string"
    )
  )
    return false

  return Array.from(pages).every(
    (page) =>
      isObjectRecord(page) &&
      Array.isArray(page.items) &&
      isOptionalString(page.cursor) &&
      isOptionalString(page.next_cursor) &&
      (page.has_more === undefined || typeof page.has_more === "boolean")
  )
}

const withoutMalformedNewsListQueries = (client: PersistedClient): PersistedClient => ({
  ...client,
  clientState: {
    ...client.clientState,
    queries: client.clientState.queries.filter(
      (query) =>
        !isExactNewsListQueryKey(query.queryKey) || hasSafeNewsListInfiniteData(query.state.data)
    ),
  },
})

const sanitizePersistedClient = (client: PersistedClient): PersistedClient =>
  withoutMalformedNewsListQueries(withoutSensitiveQueries(client))
const ownerFromStorageKey = (key: string): string | undefined => {
  // sanitizeStoredSnapshots filters to this prefix before calling the helper.
  try {
    const owner = decodeURIComponent(key.slice(SNAPSHOT_KEY_PREFIX.length))
    return owner.length > 0 && scopedKey(owner) === key ? owner : undefined
  } catch {
    return undefined
  }
}

/** Migrate every legacy v2 account snapshot in parallel before any one is hydrated. */
async function sanitizeStoredSnapshots(owns: () => boolean): Promise<void> {
  const migration = persistenceQueue.then(async () => {
    const allKeys = await keys()
    if (!owns()) return
    const v2Keys = allKeys.filter(
      (key): key is string => typeof key === "string" && key.startsWith(SNAPSHOT_KEY_PREFIX)
    )
    await Promise.all(
      v2Keys.map(async (key) => {
        if (!owns()) return
        const owner = ownerFromStorageKey(key)
        if (!owner) {
          await del(key)
          return
        }
        const saved = await get<PersistedClient>(key)
        if (!owns() || saved === undefined) return
        if (!hasPersistedClientShape(saved) || !belongsToOwner(saved, owner)) {
          await del(key)
          return
        }
        const sanitized = sanitizePersistedClient(saved)
        if (sanitized.clientState.queries.length !== saved.clientState.queries.length) {
          await set(key, sanitized)
        }
      })
    )
  })
  persistenceQueue = migration.catch(() => undefined)
  await migration
}

/** The production persister never reads the legacy shared reactQuery key. */
export const idbPersister: Persister = {
  async persistClient(client) {
    const owner = cacheIdentity
    const epoch = cacheEpoch
    const session = captureSessionEpoch()
    if (!owner || !getBrowserSessionGeneration() || !hasPersistedClientShape(client)) return
    // Check an available profile witness before filtering it out. The current
    // cache identity and per-owner namespace bind new profile-free snapshots.
    if (!belongsToOwner(client, owner)) return
    const persistableClient = withoutNonPersistentMutations(withoutSensitiveQueries(client))
    const key = scopedKey(owner)
    const owns = () => session() && cacheIdentity === owner && cacheEpoch === epoch
    const write = persistenceQueue.then(async () => {
      if (!owns()) return
      await createIDBPersister(key).persistClient(persistableClient)
      if (!owns()) await del(key)
    })
    persistenceQueue = write.catch(() => undefined)
    await write
  },
  async restoreClient() {
    // Runs on every start, signed in or not.
    clearRetiredLocalStorage()
    await del(LEGACY_SNAPSHOT_KEY)
    // Auth bootstrap fetchQuery is imperative and can resolve while the query
    // provider waits. Anonymous/cold workers must not hydrate account data.
    const owner = await waitForConfirmedUserId()
    if (!owner || !getBrowserSessionGeneration() || cacheIdentity !== owner) return undefined
    const epoch = cacheEpoch
    const session = captureSessionEpoch()
    const owns = () => session() && cacheIdentity === owner && cacheEpoch === epoch
    await sanitizeStoredSnapshots(owns)
    if (!owns()) return undefined
    const saved = await get<PersistedClient>(scopedKey(owner))
    if (!owns() || !saved || !hasPersistedClientShape(saved) || !belongsToOwner(saved, owner))
      return undefined
    const sanitized = sanitizePersistedClient(saved)
    if (sanitized.clientState.queries.length !== saved.clientState.queries.length) {
      const write = persistenceQueue.then(async () => {
        if (owns()) await set(scopedKey(owner), sanitized)
      })
      persistenceQueue = write.catch(() => undefined)
      await write
      if (!owns()) return undefined
    }
    // Keep the stored legacy snapshot intact; only the hydration view excludes
    // mutations that explicitly opted out of persistence.
    restoredClient = withoutNonPersistentMutations(sanitized)
    return restoredClient
  },
  async removeClient() {
    const owner = cacheIdentity
    await del(LEGACY_SNAPSHOT_KEY)
    if (owner) {
      const removal = persistenceQueue.then(() => del(scopedKey(owner)))
      persistenceQueue = removal.catch(() => undefined)
      await removal
    }
  },
}

const PERSIST_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000 // 7 days
const APP_VERSION_BUSTER = import.meta.env.VITE_APP_RELEASE || "1.0.0"

export const persistOptions: Omit<PersistQueryClientOptions, "queryClient"> = {
  persister: idbPersister,
  maxAge: PERSIST_MAX_AGE_MS,
  buster: APP_VERSION_BUSTER,
  dehydrateOptions: {
    shouldDehydrateQuery: (query) =>
      query.state.status === "success" &&
      query.meta?.persist !== false &&
      !isCurrentUserProfileKey(query.queryKey),
    shouldDehydrateMutation: (mutation) =>
      mutation.options.meta?.persist !== false &&
      (mutation.state.isPaused || mutation.state.status === "pending"),
  },
}
