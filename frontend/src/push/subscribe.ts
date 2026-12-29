import {
  deleteSubscription,
  fetchSessionUserId,
  getVapidPublicKey,
  saveSubscription,
} from "@/api/notifications"
import { logError, logWarning } from "@/app/logger"
import { getConfirmedUserId, waitForConfirmedUserId } from "@/stores/authIdentity"
import { captureSessionEpoch } from "@/stores/sessionEpoch"
import { useAuthStore } from "@/stores/useAuthStore"
import { StorageItem, pushConsentStorage, pushOwnerStorage, pushSubStorage } from "@/utils/storage"
import { PUSH_TOPICS_KEY, prunePushTopicsStorage } from "@/utils/accountLocalData"
import { PushSubscribeTimeoutError, type PushConnectOptions } from "./pushConnect"
import { installPushSubscriptionChangeListener } from "./subscriptionChange"

const SUBSCRIPTION_EXPIRY_THRESHOLD_MS = 3 * 24 * 60 * 60 * 1000 // 3 days
const PERSIST_MAX_ATTEMPTS = 3
const PERSIST_BASE_DELAY_MS = 500
const PUSH_TOPICS_STORAGE_VERSION = 2
// Logout must not hang on a slow push unbind; the server remains authoritative.
const PUSH_RELEASE_TIMEOUT_MS = 3_000

const pushTopicsStorage = new StorageItem<unknown>(PUSH_TOPICS_KEY)

const SERVICE_WORKER_READY_TIMEOUT_MS = 2000
let cachedVapidPublicKey: string | null | undefined
let vapidPublicKeyPromise: Promise<string | null> | null = null

type NormalizedTopics = string[] | undefined

type MaybeUserId = string | number | null | undefined

function normalizeUserId(input: MaybeUserId): string | null {
  if (typeof input !== "string" && typeof input !== "number") return null
  const normalized = String(input).trim()
  return normalized ? normalized : null
}

function normalizeTopics(input: unknown): string[] | undefined {
  if (!Array.isArray(input)) return undefined
  const normalized: string[] = []
  const seen = new Set<string>()
  for (const entry of input) {
    if (entry == null) continue
    const trimmed = entry.toString().trim()
    if (!trimmed || seen.has(trimmed)) continue
    seen.add(trimmed)
    normalized.push(trimmed)
  }
  normalized.sort()
  return normalized
}

function readActiveUserId(): string | null {
  return getConfirmedUserId(useAuthStore.getState())
}

type StoredTopicsPayload = Record<string, unknown>

/** A versioned object payload; a legacy topic array or a primitive is not. */
function storedPayload(value: unknown): StoredTopicsPayload | null {
  return typeof value === "object" && !Array.isArray(value) ? (value as StoredTopicsPayload) : null
}

/** The shared selection of a payload; `topics` is its legacy name. */
function storedSharedTopics(stored: StoredTopicsPayload): string[] | undefined {
  return normalizeTopics(stored.shared !== undefined ? stored.shared : stored.topics)
}

/** The normalized per-account selections of a payload, optionally without one account. */
function storedPerUserTopics(
  stored: StoredTopicsPayload | null,
  withoutUserId?: string | null
): Record<string, string[]> {
  const entries: Record<string, string[]> = {}
  for (const [key, value] of Object.entries(stored?.perUser ?? {})) {
    const topics = normalizeTopics(value)
    if (topics !== undefined && key !== withoutUserId) entries[key] = topics
  }
  return entries
}

export function parseStoredTopics(
  raw: unknown,
  options?: { userId?: MaybeUserId }
): NormalizedTopics {
  const userId = normalizeUserId(options?.userId) ?? readActiveUserId()
  // Legacy writers stored the payload as a JSON string.
  let parsed = raw
  if (typeof raw === "string") {
    try {
      parsed = JSON.parse(raw)
    } catch {
      // Not JSON: unusable like any other non-payload value.
    }
  }

  if (Array.isArray(parsed)) {
    return normalizeTopics(parsed)
  }
  const stored = storedPayload(parsed)
  if (!stored) return undefined

  if (userId) {
    const perUser = stored.perUser as Record<string, unknown> | null | undefined
    const userTopics = normalizeTopics(perUser?.[userId])
    if (userTopics !== undefined) {
      return userTopics
    }
  }
  return storedSharedTopics(stored)
}

export function getPersistedTopics(options?: { userId?: MaybeUserId }): string[] | undefined {
  return parseStoredTopics(pushTopicsStorage.get(), options)
}

function buildTopicsPayload(
  nextTopics: string[] | null | undefined,
  stored: unknown,
  userId: string | null
): StoredTopicsPayload | null {
  const existing = storedPayload(stored)

  if (nextTopics == null) {
    // Clearing keeps the other accounts' selections and, when an account
    // clears its own, the shared selection.
    const perUser = storedPerUserTopics(existing, userId)
    const shared = userId && existing ? storedSharedTopics(existing) : undefined
    const hasPerUser = Object.keys(perUser).length > 0
    if (!hasPerUser && shared === undefined) {
      return null
    }
    // An undefined `shared` is not serialized.
    return {
      version: PUSH_TOPICS_STORAGE_VERSION,
      ...(hasPerUser ? { perUser } : {}),
      shared,
    }
  }

  const normalizedTopics = normalizeTopics(nextTopics) ?? []
  const perUser = storedPerUserTopics(existing)

  if (userId) {
    return {
      version: PUSH_TOPICS_STORAGE_VERSION,
      // A legacy topic array is the shared selection.
      shared: existing ? storedSharedTopics(existing) : normalizeTopics(stored),
      perUser: { ...perUser, [userId]: normalizedTopics },
    }
  }

  return {
    version: PUSH_TOPICS_STORAGE_VERSION,
    ...(Object.keys(perUser).length > 0 ? { perUser } : {}),
    shared: normalizedTopics,
  }
}

export function setPersistedTopics(
  topics: string[] | null | undefined,
  options?: { userId?: MaybeUserId }
): void {
  const userId = normalizeUserId(options?.userId) ?? readActiveUserId()
  const payload = buildTopicsPayload(topics, pushTopicsStorage.get(), userId)

  if (payload === null) {
    pushTopicsStorage.remove()
    return
  }
  try {
    pushTopicsStorage.set(payload)
  } catch {
    // A failed write only loses the local mirror of the server preference.
  }
}

function sleep(ms: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, ms))
}

function pushIdentityError(): Error {
  const error = new Error("Push identity is not confirmed for this account")
  error.name = "PushIdentityUnconfirmedError"
  return error
}

// saveSubscription rethrows a sanitized error that keeps only the HTTP status.
function httpStatus(error: unknown): unknown {
  return (error as { response?: { status?: unknown } } | null)?.response?.status
}

async function persistSubscriptionWithBackoff(
  payload: Parameters<typeof saveSubscription>[0],
  owner: string,
  topics: string[] | undefined,
  stillAuthorized: () => boolean
): Promise<void> {
  // Add jitter to reduce the probability of thundering herd
  const jitter = () => Math.random() * PERSIST_BASE_DELAY_MS
  // Keep retry cardinality finite even if a mutation removes a branch body:
  // at most PERSIST_MAX_ATTEMPTS server writes are ever attempted.
  const attempts = Array.from({ length: PERSIST_MAX_ATTEMPTS }, (_, index) => index + 1)

  for (const attempt of attempts) {
    // Queued or retried writes may start after authorization changed.
    if (!stillAuthorized()) return
    if (readActiveUserId() !== owner) throw pushIdentityError()
    let response: Awaited<ReturnType<typeof saveSubscription>>
    try {
      response = await saveSubscription(payload, topics)
    } catch (error) {
      if (!stillAuthorized()) return
      const status = httpStatus(error)
      if (status === 409) {
        // The API returns 409 only after its own recovery attempts fail.
        // It does not establish ownership of this endpoint for this user.
        logWarning("Subscription conflict (409), server state unconfirmed")
        throw error
      }
      if (status === 429) {
        // 429 means too many requests - stop immediately, don't retry
        logWarning("Rate limited (429), stopping retries")
        throw error
      }
      if (attempt >= PERSIST_MAX_ATTEMPTS) {
        logError("Failed to persist push subscription", error)
        throw error
      }
      const delay = Math.min(30000, 2 ** (attempt - 1) * PERSIST_BASE_DELAY_MS) + jitter()
      await sleep(delay)
      continue
    }
    // The response is only meaningful while still authorized for the account that sent it.
    if (!stillAuthorized()) return
    if (readActiveUserId() !== owner) throw pushIdentityError()
    pushSubStorage.set(payload)
    pushOwnerStorage.set(owner)
    // Implicit writes follow the server-side canonical preference and must
    // not overwrite the local mirror of an explicit choice.
    if (topics) {
      setPersistedTopics(response.topics ?? topics)
    }
    return
  }
}

export function hasPushConsent(): boolean {
  return pushConsentStorage.get() === "granted"
}

export function setPushConsent(consented: boolean, options?: { explicit?: boolean }): void {
  if (consented) {
    pushConsentStorage.set("granted")
  } else if (options?.explicit) {
    pushConsentStorage.set("denied")
  } else {
    pushConsentStorage.remove()
  }
}

/**
 * Recovers push consent from browser state when localStorage was cleared.
 * If Notification.permission is 'granted' and the browser still has an active
 * push subscription, re-binds it to the confirmed account (without choosing
 * topics) and restores the consent flag only after the server accepted it.
 *
 * @returns true if consent was recovered
 */
export async function recoverPushConsentFromBrowser(
  registration?: ServiceWorkerRegistration,
  owner?: string
): Promise<boolean> {
  if (!isPushSupported()) return false

  // Already have consent, or the user explicitly turned push off here.
  if (hasPushConsent() || pushConsentStorage.get() === "denied") return false

  // Browser permission not granted, can't recover
  if (Notification.permission !== "granted") return false

  const expectedOwner = owner ?? readActiveUserId()
  if (!expectedOwner || readActiveUserId() !== expectedOwner) return false

  // Check if browser still has an active push subscription
  const reg = await resolveServiceWorkerRegistration(registration)
  if (!reg) return false
  if (readActiveUserId() !== expectedOwner) return false

  try {
    if (!(await reg.pushManager.getSubscription())) return false
    if (readActiveUserId() !== expectedOwner) return false
    // A browser subscription alone does not prove that the authenticated
    // account owns it on the server. Recover consent only after persistence.
    if (!(await ensurePushSubscription({ registration: reg, owner, preserveOptOut: true }))) {
      return false
    }
  } catch (error) {
    logWarning("Failed to re-sync recovered push subscription", error)
    return false
  }

  const activeOwner = readActiveUserId()
  if (
    pushConsentStorage.get() === "denied" ||
    activeOwner !== expectedOwner ||
    (owner !== undefined
      ? pushOwnerStorage.get() !== owner
      : pushOwnerStorage.get() !== null && pushOwnerStorage.get() !== activeOwner)
  ) {
    return false
  }

  setPushConsent(true)
  return true
}

export async function resolveServiceWorkerRegistration(
  registration?: ServiceWorkerRegistration
): Promise<ServiceWorkerRegistration | null> {
  if (registration) return registration
  // Lighthouse uses a synthetic authenticated build and deliberately skips
  // the normal service-worker bootstrap in `main.tsx`.  Push preferences are
  // mounted by a deferred overlay, however, and their subscription probe can
  // otherwise fall through to `registerServiceWorker()` after the readiness
  // timeout.  Registering a worker in an audit profile triggers a
  // controllerchange reload, so Lighthouse measures a second document and
  // spends the navigation budget on a reload instead of the requested route.
  // Keep the audit profile side-effect free; this literal is tree-shaken from
  // normal bundles, which retain the full push flow.
  if (import.meta.env.VITE_LHCI === "true") return null
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) {
    return null
  }

  try {
    const existing = await navigator.serviceWorker.getRegistration()
    if (existing) return existing
  } catch (error) {
    logWarning("Failed to get existing service worker registration", error)
  }

  let readinessTimeoutId: ReturnType<typeof setTimeout> | undefined
  try {
    const readyPromise = navigator.serviceWorker.ready
      .then((reg) => reg)
      .catch((error) => {
        logWarning("Service worker ready promise rejected", error)
        return null
      })

    const timeout = new Promise<ServiceWorkerRegistration | null>((resolve) => {
      readinessTimeoutId = setTimeout(() => resolve(null), SERVICE_WORKER_READY_TIMEOUT_MS)
    })

    const resolved = await Promise.race([readyPromise, timeout])
    // `ready` settles once per document: after a sign-out removed the
    // registration it still answers with that one, which has no worker left.
    if (resolved?.active) return resolved
  } catch (error) {
    logWarning("Failed to await service worker readiness", error)
  } finally {
    clearTimeout(readinessTimeoutId)
  }

  // Registration is production-only, as in `main.tsx`: only a build has a
  // `/sw.js` to register.
  if (import.meta.env.PROD) {
    try {
      const { registerServiceWorker } = await import("./register-sw")
      const registered = await registerServiceWorker()
      if (registered) {
        installPushSubscriptionChangeListener(
          navigator.serviceWorker,
          registered,
          syncPushForConfirmedIdentity
        )
        return registered
      }
    } catch (error) {
      logWarning("Failed to auto-register service worker", error)
    }
  }

  try {
    return (await navigator.serviceWorker.getRegistration()) ?? null
  } catch (error) {
    logWarning("Failed to get service worker registration after timeout", error)
    return null
  }
}

export async function resolveVapidPublicKey(): Promise<string | null> {
  if (cachedVapidPublicKey !== undefined) {
    return cachedVapidPublicKey
  }

  const rawKey = import.meta.env.VITE_VAPID_PUBLIC_KEY
  if (typeof rawKey === "string") {
    const normalized = rawKey.trim()
    if (normalized) {
      cachedVapidPublicKey = normalized
      return cachedVapidPublicKey
    }
  }

  if (vapidPublicKeyPromise) {
    return vapidPublicKeyPromise
  }

  const pending = (async () => {
    try {
      const serverKey = await getVapidPublicKey()
      cachedVapidPublicKey = serverKey ?? null
      if (!cachedVapidPublicKey && import.meta.env.DEV) {
        logWarning("VAPID public key is not configured on the server")
      }
      return cachedVapidPublicKey
    } catch (error) {
      logWarning("Failed to fetch VAPID public key", error)
      return null
    } finally {
      vapidPublicKeyPromise = null
    }
  })()

  vapidPublicKeyPromise = pending
  return pending
}

export function urlBase64ToUint8Array(base64String: string) {
  // atob() implements forgiving-base64, which accepts unpadded input, so only
  // the URL-safe alphabet needs mapping.
  const rawData = atob(base64String.replace(/-/g, "+").replace(/_/g, "/"))
  return Uint8Array.from([...rawData], (character) => character.charCodeAt(0))
}

type EnsurePushSubscriptionOptions = {
  registration?: ServiceWorkerRegistration
  vapidPublicKey?: string
  topics?: string[]
  requestPermission?: boolean
  /** Abort unless this account is still the confirmed one. */
  owner?: string
  /** Keep an explicit opt-out and owner binding intact while recovering consent. */
  preserveOptOut?: boolean
  /** A worker notice must re-read the browser and must not restore consent. */
  subscriptionChange?: boolean
  isCurrentSession?: () => boolean
  /** Bound the browser's registration and retry it once; unbounded when omitted. */
  connect?: PushConnectOptions
  /** The server no longer has this endpoint: only a new subscription works again. */
  droppedEndpoint?: string
}

type EnsureTask = {
  owner: string
  exclusive: boolean
  promise: Promise<PushSubscription | null>
}

// Tail of the serialized sync queue. Only implicit syncs for the same owner
// may share one run; explicit topic updates, subscription changes and other
// accounts always wait for the previous run and then perform their own read.
let ensureTail: EnsureTask | null = null

type ApplicationServerKey = ReturnType<typeof urlBase64ToUint8Array>

// A browser registration request cannot be cancelled, so one that outlived its
// timeout stays outstanding, and a browser may refuse a second request while
// one is still pending. A retry therefore joins the outstanding request
// instead of issuing another one.
const outstandingBrowserRequests = new WeakMap<
  ServiceWorkerRegistration,
  Promise<PushSubscription>
>()

function requestBrowserSubscription(
  reg: ServiceWorkerRegistration,
  applicationServerKey: ApplicationServerKey
): Promise<PushSubscription> {
  const outstanding = outstandingBrowserRequests.get(reg)
  if (outstanding) return outstanding
  const request = reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey })
  outstandingBrowserRequests.set(reg, request)
  const settled = () => {
    outstandingBrowserRequests.delete(reg)
  }
  request.then(settled, settled)
  return request
}

function withinTimeout(request: Promise<PushSubscription>, timeoutMs: number) {
  return new Promise<PushSubscription>((resolve, reject) => {
    const timer = setTimeout(() => reject(new PushSubscribeTimeoutError()), timeoutMs)
    request.then(
      (subscription) => {
        clearTimeout(timer)
        resolve(subscription)
      },
      (error: unknown) => {
        clearTimeout(timer)
        reject(error)
      }
    )
  })
}

/**
 * Registers with the browser's push service. With `connect`, each of two
 * attempts waits at most `connect.timeoutMs`; the second runs after the first
 * timed out and rejects with PushSubscribeTimeoutError if it times out too.
 */
async function subscribeInBrowser(
  reg: ServiceWorkerRegistration,
  applicationServerKey: ApplicationServerKey,
  connect?: PushConnectOptions
): Promise<PushSubscription> {
  if (!connect) return requestBrowserSubscription(reg, applicationServerKey)
  try {
    return await withinTimeout(
      requestBrowserSubscription(reg, applicationServerKey),
      connect.timeoutMs
    )
  } catch (error) {
    if (!(error instanceof PushSubscribeTimeoutError)) throw error
  }
  logWarning("Push registration timed out, retrying once")
  connect.onRetry?.()
  // The request that outlived the first attempt may have finished by now.
  const finished = await reg.pushManager.getSubscription()
  if (finished) return finished
  return withinTimeout(requestBrowserSubscription(reg, applicationServerKey), connect.timeoutMs)
}

export async function ensurePushSubscription(
  options?: EnsurePushSubscriptionOptions
): Promise<PushSubscription | null> {
  if (!isPushSupported()) return null

  // Fail closed: never persist without a confirmed authenticated identity,
  // nor for a different account than the caller verified.
  const owner = readActiveUserId()
  if (!owner || (options?.owner !== undefined && options.owner !== owner)) return null

  const exclusive =
    options?.topics !== undefined ||
    options?.subscriptionChange === true ||
    options?.preserveOptOut === true ||
    options?.droppedEndpoint !== undefined
  const previous = ensureTail
  if (previous?.owner === owner && !previous.exclusive && !exclusive) {
    return previous.promise
  }

  const task: EnsureTask = {
    owner,
    exclusive,
    // Wait for the previous run to settle, whatever its outcome.
    promise: Promise.allSettled([previous?.promise]).then(() =>
      runEnsurePushSubscription(owner, options)
    ),
  }
  ensureTail = task
  const release = () => {
    if (ensureTail === task) ensureTail = null
  }
  task.promise.then(release, release)
  return task.promise
}

async function runEnsurePushSubscription(
  owner: string,
  options?: EnsurePushSubscriptionOptions
): Promise<PushSubscription | null> {
  const topics = options?.topics
  const stillAuthorized = () => {
    if (options?.subscriptionChange) {
      return (
        options.isCurrentSession?.() === true &&
        readActiveUserId() === owner &&
        pushOwnerStorage.get() === owner &&
        hasPushConsent()
      )
    }
    if (options?.preserveOptOut) {
      if (pushConsentStorage.get() === "denied") return false
      if (readActiveUserId() !== owner) return false
      if (options.owner !== undefined) {
        return pushOwnerStorage.get() === owner
      }
      return pushOwnerStorage.get() === null || pushOwnerStorage.get() === owner
    }
    if (options?.owner !== undefined) {
      return readActiveUserId() === owner
    }
    return true
  }
  if (!stillAuthorized()) return null
  const reg = await resolveServiceWorkerRegistration(options?.registration)
  if (!stillAuthorized()) return null

  if (!reg) {
    logWarning("Cannot ensure push subscription without service worker registration")
    return null
  }

  if (Notification.permission === "denied") {
    return null
  }

  if (Notification.permission === "default") {
    if (!options?.requestPermission) {
      return null
    }
    const perm = await Notification.requestPermission()
    if (perm !== "granted") {
      return null
    }
  }

  const resolvedKey = options?.vapidPublicKey ?? (await resolveVapidPublicKey())
  if (!stillAuthorized()) return null
  const key = (resolvedKey ?? "").trim()
  if (!key) {
    return null
  }

  const desiredKey = urlBase64ToUint8Array(key)

  let sub = await reg.pushManager.getSubscription()
  if (!stillAuthorized()) return null
  if (sub) {
    const existingKey = sub.options?.applicationServerKey
    const existingBytes = existingKey ? new Uint8Array(existingKey) : null
    const matches =
      !!existingBytes &&
      existingBytes.length === desiredKey.length &&
      existingBytes.every((value, index) => value === desiredKey[index])

    // Number(null) is 0: a subscription without an expiry never expires.
    const expiresAt = Number(sub.expirationTime)
    const isExpiringSoon =
      expiresAt > 0 && expiresAt - Date.now() < SUBSCRIPTION_EXPIRY_THRESHOLD_MS

    if (!matches || isExpiringSoon || sub.endpoint === options?.droppedEndpoint) {
      if (sub.endpoint === options?.droppedEndpoint) {
        pushSubStorage.remove()
      }
      try {
        await sub.unsubscribe()
      } catch (error) {
        if (import.meta.env.DEV) {
          logWarning("Failed to unsubscribe push subscription", error)
        }
      }
      sub = null
    }
  }

  if (!sub) {
    if (!stillAuthorized()) return null
    sub = await subscribeInBrowser(reg, desiredKey, options?.connect)
  }

  if (!stillAuthorized()) return null

  type Payload = Parameters<typeof saveSubscription>[0]
  const payload = sub.toJSON() as Payload

  // The owner marker keeps the unchanged-payload shortcut from skipping the
  // POST that re-binds an endpoint after an account change.
  const shouldPersist =
    topics !== undefined ||
    options?.droppedEndpoint === sub.endpoint ||
    pushOwnerStorage.get() !== owner ||
    JSON.stringify(pushSubStorage.get()) !== JSON.stringify(payload)

  if (shouldPersist) {
    try {
      await persistSubscriptionWithBackoff(payload, owner, topics, stillAuthorized)
      if (!stillAuthorized()) return null
    } catch (error) {
      logError("Failed to persist push subscription", error)
      throw error
    }
  }

  return sub
}

export function isPushSupported(): boolean {
  return (
    typeof window !== "undefined" &&
    "serviceWorker" in navigator &&
    "PushManager" in window &&
    typeof Notification !== "undefined"
  )
}

export async function getExistingPushSubscription(
  registration?: ServiceWorkerRegistration
): Promise<PushSubscription | null> {
  if (!isPushSupported()) return null
  const reg = await resolveServiceWorkerRegistration(registration)
  if (!reg) return null
  try {
    return await reg.pushManager.getSubscription()
  } catch {
    return null
  }
}

/**
 * Returns this browser's push subscription only for the account that enabled
 * push here (the owner marker). Another account signed in on the same browser
 * sees push as disabled and must opt in itself (ADR-041). Without a remembered
 * payload the server has not accepted this browser since the last sign-out or
 * sign-in, so push is not on.
 */
export async function getOwnedPushSubscription(
  userId: string | null,
  registration?: ServiceWorkerRegistration
): Promise<PushSubscription | null> {
  if (userId === null || pushOwnerStorage.get() !== userId) return null
  if (pushSubStorage.get() === null) return null
  return getExistingPushSubscription(registration)
}

type SoftSyncOptions = {
  registration?: ServiceWorkerRegistration
  owner?: string
  subscriptionChange?: boolean
  isCurrentSession?: () => boolean
}

export async function softSyncPushSubscription(
  options?: SoftSyncOptions
): Promise<PushSubscription | null> {
  if (!isPushSupported()) return null
  if (Notification.permission !== "granted") return null

  try {
    // Permission is already granted, so this never prompts.
    return await ensurePushSubscription(options)
  } catch (error) {
    logError("Failed to soft sync push subscription", error)
    return null
  }
}

type ConfirmedIdentitySyncOptions = {
  registration?: ServiceWorkerRegistration
  expectedUserId?: string
  timeoutMs?: number
  subscriptionChange?: boolean
}

/**
 * Re-binds this browser's push subscription once auth has confirmed a real
 * account (optionally a specific one). Never sends topics: the server applies
 * the account's canonical preference. Resolves null when nothing was synced.
 *
 * Browser permission and local consent belong to the account that enabled
 * push here (the owner marker). Another account signing in on this browser
 * must opt in explicitly; it never inherits the endpoint or the consent.
 */
export async function syncPushForConfirmedIdentity({
  registration,
  expectedUserId,
  timeoutMs,
  subscriptionChange,
}: ConfirmedIdentitySyncOptions = {}): Promise<PushSubscription | null> {
  if (registration && typeof navigator !== "undefined" && "serviceWorker" in navigator) {
    installPushSubscriptionChangeListener(
      navigator.serviceWorker,
      registration,
      syncPushForConfirmedIdentity
    )
  }
  const isCurrentSession = subscriptionChange ? captureSessionEpoch() : undefined
  const owner = await waitForConfirmedUserId({ expectedUserId, timeoutMs })
  if (!owner || (isCurrentSession && !isCurrentSession())) return null
  const browserOwner = pushOwnerStorage.get()
  if (browserOwner !== owner) {
    // Only a normal boot/login sync may retire a foreign account's binding;
    // a worker notice is not an authorization to alter it.
    if (browserOwner !== null && !subscriptionChange) {
      await retireForeignSubscription(registration, owner)
    }
    return null
  }
  // A cached profile does not prove which account the session cookie
  // belongs to; ids from authenticated responses (expectedUserId) do.
  if (expectedUserId === undefined) {
    const sessionOwner = await fetchSessionUserId().catch((error: unknown) => {
      logWarning("Push session check failed", error)
      return null
    })
    if (sessionOwner !== owner) return null
  }
  // A change notice is not a user opt-in. In particular, do not recover a
  // missing consent flag merely because a browser subscription still exists.
  if (subscriptionChange && !hasPushConsent()) return null
  // Only a completed sign-in passes the account id. The server drops a
  // browser's subscription when its earlier sign-in is ended for security, so
  // forget the remembered payload and register again.
  if (expectedUserId !== undefined) pushSubStorage.remove()
  await recoverPushConsentFromBrowser(registration, owner)
  if (!hasPushConsent()) return null
  return softSyncPushSubscription({ registration, owner, subscriptionChange, isCurrentSession })
}

/**
 * Another account enabled push on this browser and may still be bound to
 * this endpoint on the server (e.g. its session expired without logout).
 * Revoke the endpoint itself so its notifications stop arriving here.
 */
async function retireForeignSubscription(
  registration: ServiceWorkerRegistration | undefined,
  keepOwner: string | null
) {
  pushOwnerStorage.remove()
  pushSubStorage.remove()
  setPushConsent(false)
  prunePushTopicsStorage(keepOwner)
  const subscription = await getExistingPushSubscription(registration)
  await subscription?.unsubscribe().catch((error: unknown) => {
    logWarning("Failed to retire another account's push subscription", error)
  })
}

/**
 * Best-effort logout hook: detaches this browser endpoint from the current
 * account on the server while the session is still valid. The confirmed
 * sign-out that follows clears the site data, which removes the browser
 * subscription, the owner marker and the topic mirror, so push has to be
 * switched on again after the next sign-in (ADR-041). Never rejects and never
 * blocks longer than PUSH_RELEASE_TIMEOUT_MS.
 */
export async function releasePushServerBinding(): Promise<void> {
  // Forget the persisted payload so the next sync re-creates the server row.
  pushSubStorage.remove()
  if (!isPushSupported()) return

  const release = navigator.serviceWorker
    .getRegistration()
    .then((registration) => registration?.pushManager.getSubscription())
    .then(async (subscription) => {
      if (!subscription) return
      try {
        await deleteSubscription(subscription.endpoint)
      } catch {
        logWarning("Failed to release push subscription binding")
        // The server may still route this account's notifications here:
        // revoke the endpoint itself and keep the owner marker unless revoked.
        let revoked: boolean
        try {
          revoked = await subscription.unsubscribe()
        } catch {
          revoked = false
        }
        if (revoked) {
          pushOwnerStorage.remove()
        } else {
          logWarning("Failed to revoke push subscription in browser")
        }
      }
    })
    .catch(() => {
      logWarning("Failed to release push subscription binding")
    })
  let timer: ReturnType<typeof setTimeout> | undefined
  const guard = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, PUSH_RELEASE_TIMEOUT_MS)
  })
  await Promise.race([release, guard])
  clearTimeout(timer)
}
