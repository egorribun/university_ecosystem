/// <reference lib="webworker" />
declare const self: ServiceWorkerGlobalScope
import { openDB, type DBSchema, type IDBPDatabase } from "idb"
import { SERVICE_WORKER_MESSAGE_TYPES } from "../constants/serviceWorkerMessages"
import type { WorkboxPlugin } from "workbox-core"
import { CacheExpiration, ExpirationPlugin } from "workbox-expiration"
import { registerRoute } from "workbox-routing"
import { NetworkFirst } from "workbox-strategies"

const API_CACHE = "api-cache"
const API_CACHE_EXPIRATION = { maxEntries: 100, maxAgeSeconds: 60 * 60 }
const EXPIRATION_DB_NAME = "workbox-expiration"
const EXPIRATION_STORE_NAME = "cache-entries"
const LEGACY_OFFLINE_DB_NAME = "notification-interactions"
const LEGACY_CACHE_NAMES = new Set([
  API_CACHE,
  "api-news-cache",
  "api-news-interactions",
  "api-events-cache",
  "media-public",
])

interface WorkboxExpirationSchema extends DBSchema {
  "cache-entries": {
    key: string
    value: {
      id: string
      url: string
      cacheName: string
      timestamp: number
    }
    indexes: {
      cacheName: string
      timestamp: number
    }
  }
}

function isLegacyCacheName(name: string): boolean {
  return LEGACY_CACHE_NAMES.has(name)
}

function isRetiredSessionCacheName(name: string): boolean {
  return (
    (isLegacyCacheName(name) ||
      name.startsWith(`${API_CACHE}:`) ||
      name.startsWith("media-private:")) &&
    // A newer login may already own a fresh scope while this purge is pending.
    (!currentSessionScope || !name.endsWith(`:${currentSessionScope}`))
  )
}

async function sweepExpirationMetadata(shouldPurge: (cacheName: string) => boolean): Promise<void> {
  let db: IDBPDatabase<WorkboxExpirationSchema> | undefined
  try {
    db = await openDB<WorkboxExpirationSchema>(EXPIRATION_DB_NAME, 1, {
      upgrade(database) {
        const store = database.createObjectStore(EXPIRATION_STORE_NAME, { keyPath: "id" })
        store.createIndex("cacheName", "cacheName", { unique: false })
        store.createIndex("timestamp", "timestamp", { unique: false })
      },
    })
    const tx = db.transaction(EXPIRATION_STORE_NAME, "readwrite")
    const rows = await tx.store.getAll()
    for (const row of rows) {
      if (shouldPurge(row.cacheName)) await tx.store.delete(row.id)
    }
    await tx.done
  } catch {
    // Missing or blocked IndexedDB must not fail cache purges or 401 delivery.
  } finally {
    db?.close()
  }
}

function isResponseDateFresh(response: Response): boolean {
  const dateHeader = response.headers.get("date")
  if (!dateHeader) return true
  const parsedTime = new Date(dateHeader).getTime()
  if (Number.isNaN(parsedTime)) return true
  return parsedTime >= Date.now() - API_CACHE_EXPIRATION.maxAgeSeconds * 1000
}

function sessionExpirationPlugin(cacheName: string, ownsNow: () => boolean): ExpirationPlugin {
  const plugin = new ExpirationPlugin(API_CACHE_EXPIRATION)
  const expiration = new CacheExpiration(cacheName, API_CACHE_EXPIRATION)
  plugin.cachedResponseWillBeUsed = async ({ event, request, cachedResponse }) => {
    if (!cachedResponse) return null
    const isFresh = isResponseDateFresh(cachedResponse)
    const updateDone = (async () => {
      try {
        if (isFresh && ownsNow()) await expiration.updateTimestamp(request.url)
        if (ownsNow()) await expiration.expireEntries()
      } catch {
        // Missing or blocked IndexedDB must not turn a cache hit into an unhandled rejection.
      } finally {
        if (!ownsNow()) await deleteCacheAndMetadata(cacheName)
      }
    })()
    event.waitUntil(updateDone)
    return isFresh ? cachedResponse : null
  }
  return plugin
}

async function deleteCacheAndMetadata(name: string): Promise<void> {
  await caches.delete(name)
  try {
    await new CacheExpiration(name, API_CACHE_EXPIRATION).delete()
  } catch {
    // Cache deletion already removed the stored responses; missing or blocked
    // IndexedDB must not fail the purge or block 401 delivery.
  }
}
/** How long a page may take to re-derive its key before a suspension fails closed. */
export const SESSION_SUSPENSION_LIMIT_MS = 4_000
let currentSessionHash: string | null = null
let currentSessionScope: string | null = null
let sessionEpoch = 0
// Ownership of in-flight responses. Every transition takes a never-used value,
// except an exact resume of a suspended session, which keeps its old one.
let sessionLineage = 0
let lineageCounter = 0

type Suspension = {
  scope: string
  lineage: number
  waiters: Array<() => void>
  timer: ReturnType<typeof setTimeout>
}
let suspension: Suspension | null = null

type IdentityWindow = { waiters: Array<() => void>; timer: ReturnType<typeof setTimeout> }
// A suspension announces that the page will publish its identity again. The window
// ends at the next transition (that identity, a clear or another suspension) or at
// the limit, whichever comes first.
let identityWindow: IdentityWindow | null = null

function endSuspension() {
  const ending = suspension
  if (!ending) return
  suspension = null
  clearTimeout(ending.timer)
  for (const wake of ending.waiters) wake()
}

function closeIdentityWindow() {
  const closing = identityWindow
  if (!closing) return
  identityWindow = null
  clearTimeout(closing.timer)
  for (const wake of closing.waiters) wake()
}

/** Resolves true after an open suspension identity window ends; false when no window is open. */
export async function waitForIdentityWindow(): Promise<boolean> {
  const open = identityWindow
  if (!open) return false
  await new Promise<void>((wake) => open.waiters.push(wake))
  return true
}

/** Captures the active session scope and lineage for response fencing. */
export function captureSessionFence(): { scope: string | null; lineage: number } {
  return { scope: currentSessionScope, lineage: sessionLineage }
}

/** A fresh scope on every identity transition fences writes from an older session,
 * including a logout/login to the same account and a cold worker restart. */
export function setSessionHash(hash: string | null, restoredScope?: string) {
  const next = typeof hash === "string" && hash.trim() && hash.length <= 128 ? hash : null
  const scope =
    restoredScope && next && restoredScope.startsWith(`${next}:`) && restoredScope.length <= 256
      ? restoredScope
      : undefined
  if (next === currentSessionHash && (!scope || scope === currentSessionScope)) return
  // A scope always starts with its hash, so an equal scope is the same session.
  const resumedLineage = suspension && suspension.scope === scope ? suspension.lineage : null
  sessionEpoch += 1
  sessionLineage = resumedLineage ?? ++lineageCounter
  currentSessionHash = next
  currentSessionScope = next ? (scope ?? `${next}:${crypto.randomUUID()}`) : null
  endSuspension()
  closeIdentityWindow()
}

/** True when a request captured under `scope`/`lineage` still owns the session.
 * While that exact session is suspended for a page bootstrap, wait for the outcome. */
export async function ownsSession(scope: string | null, lineage: number): Promise<boolean> {
  if (currentSessionScope === scope && sessionLineage === lineage) return true
  const pending = suspension
  if (!pending || pending.scope !== scope || pending.lineage !== lineage) return false
  await new Promise<void>((wake) => pending.waiters.push(wake))
  // A lineage belongs to one scope, so it alone tells whether that scope is back.
  return sessionLineage === lineage
}

/** A restarted worker has no trusted identity. Ask the requesting, controlled
 * window for its still-live in-memory session; never restore identity from disk. */
export async function ensureSessionIdentity(event?: Event): Promise<boolean> {
  const clientId = (event as FetchEvent | undefined)?.clientId
  if (!clientId || typeof self.clients?.get !== "function") return false
  const epoch = sessionEpoch
  const client = await self.clients.get(clientId)
  if (!client || client.type !== "window" || epoch !== sessionEpoch) return false
  const channel = new MessageChannel()
  let timer: ReturnType<typeof setTimeout> | undefined
  return new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), 1000)
    channel.port1.onmessage = ({ data }) => {
      if (
        epoch === sessionEpoch &&
        data &&
        typeof data.sessionHash === "string" &&
        typeof data.sessionScope === "string" &&
        data.sessionScope.startsWith(`${data.sessionHash}:`)
      ) {
        setSessionHash(data.sessionHash, data.sessionScope)
        resolve(currentSessionScope === data.sessionScope)
      } else resolve(false)
    }
    try {
      client.postMessage({ type: SERVICE_WORKER_MESSAGE_TYPES.REQUEST_API_SESSION_CACHE_KEY }, [
        channel.port2,
      ])
    } catch {
      resolve(false)
    }
  }).finally(() => {
    clearTimeout(timer)
    channel.port1.close()
    channel.port2.close()
  })
}

export async function purgeLegacyCaches() {
  const names = await caches.keys()
  await Promise.all(names.filter(isLegacyCacheName).map((name) => deleteCacheAndMetadata(name)))
  await sweepExpirationMetadata(isLegacyCacheName)
}

/**
 * Deletes the retired offline-queue database once without delaying or failing
 * service-worker startup, including when another tab holds the database open.
 */
export function purgeLegacyOfflineDatabase(): Promise<void> {
  if (typeof indexedDB === "undefined" || typeof indexedDB.deleteDatabase !== "function") {
    return Promise.resolve()
  }
  return new Promise<void>((resolve) => {
    const finish = () => resolve()
    try {
      const request = indexedDB.deleteDatabase(LEGACY_OFFLINE_DB_NAME)
      request.onsuccess = finish
      request.onerror = finish
      request.onblocked = finish
    } catch {
      finish()
    }
  })
}

export function getSessionHash() {
  return currentSessionHash
}

export function getSessionCacheScope() {
  return currentSessionScope
}

export function isOnline(): boolean {
  return navigator.onLine
}

export function allowsStorage(response: Response): boolean {
  return (
    response.status === 200 &&
    !/\b(?:no-store|no-cache)\b/i.test(response.headers.get("Cache-Control") ?? "")
  )
}

/** Applies to every private response, including events, attendance
 * and news interactions. Cookies (especially HttpOnly cookies) are not identity. */
function sessionCachePlugin(
  scope: string,
  cacheName: string,
  ownsNow: () => boolean
): WorkboxPlugin {
  const lineage = sessionLineage
  return {
    cacheWillUpdate: async ({ response }) =>
      ownsNow() && allowsStorage(response) ? response : null,
    cachedResponseWillBeUsed: async ({ cachedResponse }) =>
      ownsNow() && cachedResponse && allowsStorage(cachedResponse) ? cachedResponse : null,
    cacheDidUpdate: async () => {
      // cache.put is asynchronous: a logout may finish while it is writing.
      if (!ownsNow()) await deleteCacheAndMetadata(cacheName)
    },
    fetchDidSucceed: async ({ response, request }) => {
      if (!(await ownsSession(scope, lineage))) return Response.error()
      if (response.status === 401) {
        await clearSessionCaches()
      } else if (!allowsStorage(response)) {
        // A new no-store response also invalidates a previously cacheable copy.
        const cache = await caches.open(cacheName)
        await cache.delete(request)
      }
      return response
    },
  }
}

// The public image proxy rejects private attachments on the server. Keep its
// no-cache revalidation and bypass the generic image CacheFirst route.
function isPublicImageProxy(url: URL, request: Request): boolean {
  return (
    request.method === "GET" &&
    url.pathname.startsWith("/api/v1/img/") &&
    url.origin === self.location.origin
  )
}

function isUncachedPrivateApiPath(pathname: string): boolean {
  return (
    pathname === "/api/v1/search" ||
    pathname === "/api/v1/search/" ||
    pathname === "/api/v1/users" ||
    pathname.startsWith("/api/v1/users/") ||
    pathname === "/api/v1/admin" ||
    pathname.startsWith("/api/v1/admin/") ||
    pathname === "/api/v1/push/admin" ||
    pathname.startsWith("/api/v1/push/admin/") ||
    /^\/api\/v1\/chats\/[^/]+\/attachments\//.test(pathname) ||
    /^\/api\/v1\/events\/[^/]+\/files\//.test(pathname)
  )
}

export function initApiCaching() {
  registerRoute(
    ({ url, request }) =>
      isPublicImageProxy(url, request) ||
      (url.pathname.startsWith("/api/") &&
        !url.pathname.includes("/public/") &&
        // The app fetches this public bootstrap config with no-store; a
        // re-established private session must not fence that request.
        !(url.pathname === "/api/v1/campus/config" && url.origin === self.location.origin) &&
        // Authentication probes must reach the server without SW interception.
        !url.pathname.includes("/users/me") &&
        !url.pathname.includes("/auth/") &&
        !url.pathname.includes("/csrf") &&
        request.method === "GET"),
    async ({ request, event }) => {
      if (isPublicImageProxy(new URL(request.url), request)) return fetch(request)
      let confirmed = await ensureSessionIdentity(event)
      if (!confirmed && (await waitForIdentityWindow())) {
        // While a page re-derives its key, wait (at most once, within the same limit)
        // for the identity it publishes instead of fetching into a fenced response.
        // Scope and lineage are captured only afterwards, after a fresh confirmation.
        confirmed = await ensureSessionIdentity(event)
      }
      const lineage = sessionLineage
      const scope = currentSessionScope
      // Fail closed until this worker receives a confirmed session identity.
      // Private searches, admin/user PII routes, and private file downloads are
      // never cached and bypass the 6s strategy timeout.
      if (
        !confirmed ||
        !scope ||
        isUncachedPrivateApiPath(new URL(request.url).pathname) ||
        request.cache === "no-store" ||
        /\bno-store\b/i.test(String(request.headers.get("Cache-Control")))
      ) {
        // Bypassing storage must not bypass the session response fence or stale-cache invalidation.
        const response = await fetch(request)
        if (!(await ownsSession(scope, lineage))) return Response.error()
        if (confirmed && scope) {
          if (response.status === 401) {
            await clearSessionCaches()
          } else if (!allowsStorage(response)) {
            const cache = await caches.open(`${API_CACHE}:${scope}`)
            await cache.delete(request)
          }
        }
        return response
      }
      const cacheName = `${API_CACHE}:${scope}`
      // Storage never waits: a suspended namespace is neither read nor written.
      const ownsNow = () => sessionLineage === lineage
      const strategy = new NetworkFirst({
        cacheName,
        networkTimeoutSeconds: 5,
        plugins: [
          sessionCachePlugin(scope, cacheName, ownsNow),
          sessionExpirationPlugin(cacheName, ownsNow),
          {
            cacheDidUpdate: async () => {
              // ExpirationPlugin updates IndexedDB after plugins[0]; clean up if
              // logout landed while the write was still running.
              if (!ownsNow()) await deleteCacheAndMetadata(cacheName)
            },
          },
        ],
      })
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        const response = await Promise.race([
          strategy.handle({ request, event }),
          new Promise<Response>((resolve) => {
            timer = setTimeout(
              () =>
                resolve(
                  new Response(JSON.stringify({ error: "sw_timeout" }), {
                    status: 504,
                    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
                  })
                ),
              6000
            )
          }),
        ])
        return (await ownsSession(scope, lineage)) ||
          (response.status === 401 && currentSessionScope === null)
          ? response
          : Response.error()
      } finally {
        clearTimeout(timer)
      }
    }
  )
}

/** Purge legacy unscoped copies as well as retired session namespaces. Identity
 * is reset synchronously, before the first IndexedDB/CacheStorage await. */
export async function clearSessionCaches() {
  sessionEpoch += 1
  sessionLineage = ++lineageCounter
  endSuspension()
  closeIdentityWindow()
  setSessionHash(null)
  const cacheNames = await caches.keys()
  await Promise.all(
    cacheNames.filter(isRetiredSessionCacheName).map((name) => deleteCacheAndMetadata(name))
  )
  await sweepExpirationMetadata(isRetiredSessionCacheName)
}

/** A page re-deriving its session key closes the current namespace exactly like a
 * clear (identity reset, storage purge). Only an exact restore of the same hash and
 * scope, with no other transition first and within the limit, lets responses already
 * in flight for that session through; anything else rejects them as before. */
export async function suspendSessionCaches() {
  const scope = currentSessionScope
  const lineage = sessionLineage
  const purge = clearSessionCaches()
  // Opened even without an established session: a first key is announced the same way.
  // Any end of this window clears the timer, so the timer only ever ends this one.
  identityWindow = {
    waiters: [],
    timer: setTimeout(closeIdentityWindow, SESSION_SUSPENSION_LIMIT_MS),
  }
  if (scope) {
    // Any end of this suspension clears the timer, so it only ever ends this one.
    suspension = {
      scope,
      lineage,
      waiters: [],
      timer: setTimeout(endSuspension, SESSION_SUSPENSION_LIMIT_MS),
    }
  }
  await purge
}
