/**
 * @fileoverview Background user-profile fetch + cache-versioned localStorage.
 *
 * Owns three concerns that AuthContext delegates here:
 *
 * 1. **Background sync** — on mount + on auth-state change, fetches
 *    ``/me/profile`` via TanStack Query and pushes the result into the
 *    Zustand auth store (``useAuthStore.setState``).
 * 2. **Versioned local cache** — profile snapshot is persisted to
 *    ``localStorage`` under ``ecosystem.profile.cache.v{N}`` so the UI
 *    can render immediately on cold load. ``PROFILE_CACHE_SCHEMA_VERSION``
 *    is bumped whenever the shape changes — older keys
 *    (``LEGACY_PROFILE_CACHE_KEYS``) are evicted on upgrade so stale PII
 *    cannot linger.
 * 3. **VITE_LHCI bypass** — when ``import.meta.env.VITE_LHCI === "true"``
 *    the hook synthesises a mock user (``id: "lhci-mock-user"``) so
 *    Lighthouse can score authenticated routes without a real backend.
 *    This branch is tree-shaken from prod builds (``VITE_LHCI`` is
 *    rewritten to ``"false"`` at build time).
 *
 * Cache TTL: 5 minutes — refetch happens in the background; the cached
 * snapshot serves the first paint.
 */
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react"
import { CancelledError, isCancelledError, useQueryClient } from "@tanstack/react-query"
import { isAxiosError, isCancel } from "axios"
import { hmac } from "@noble/hashes/hmac.js"
import { sha256 } from "@noble/hashes/sha2.js"

import api, { resetEtagCache, type ApiRequestConfig } from "@/api/client"
import { clearCachesOnLogout } from "@/api/interceptors/etagCache"
import { currentUserQueryOptions } from "@/api/hooks/users"
import type { User } from "@/types/User"
import type { UserRole } from "@/api/generated"
import type { PendingMfaState, SetUserArg, UserState } from "@/types/Auth"
import { clearLegacyAccessToken } from "./legacyTokenCleanup"
import { startProfileBootstrap } from "./profileBootstrapActivity"
import { logError, logWarning } from "@/app/logger"
import { extractApiError } from "@/utils/error"
import { isLhciSignedOutPath, isLhciSignedOutRender } from "@/utils/lhciAuth"
import {
  captureSessionEpoch,
  invalidateSessionEpoch,
  getBrowserSessionGeneration,
  getSessionEpoch,
  acceptBrowserSessionGeneration,
} from "@/stores/sessionEpoch"
import { useAuthStore } from "@/stores/useAuthStore"
import { markLogoutUnconfirmed, markSignedOut } from "@/stores/logoutNoticeStore"
import { getConfirmedUserId } from "@/stores/authIdentity"
import { clearQueryClient, getQueryCacheIdentity, setQueryCacheIdentity } from "@/app/queryClient"
import type { SessionSigningKeyUpdateOptions } from "./useSessionCrypto"
import {
  ENCRYPTED_CACHE_PLACEHOLDER_USER_ID,
  LHCI_USER_ID_PREFIX,
  SSR_STUB_USER_ID,
} from "@/stores/authIdentity"

const PROFILE_CACHE_BASE_KEY = "ecosystem.profile.cache"
// (2026-03-18): Bumped from v7 → v8 to force-evict any previously
// cached entries that contained PII fields (email, role, profile_detail,
// education_path). On first load after upgrade, migrateProfileCache() will
// remove the v7 entry so no sensitive data remains in localStorage.
export const PROFILE_CACHE_SCHEMA_VERSION = 8
export const PROFILE_CACHE_STORAGE_KEY = `${PROFILE_CACHE_BASE_KEY}.v${PROFILE_CACHE_SCHEMA_VERSION}`
const PROFILE_CACHE_VERSION_KEY = `${PROFILE_CACHE_BASE_KEY}.version`
const getLegacyProfileCacheKeys = (): readonly string[] => [
  "ecosystem.profile.cache.v1",
  "ecosystem.profile.cache.v4",
  "ecosystem.profile.cache.v5",
  "ecosystem.profile.cache.v7", //: v7 may contain PII (email, role) — evict on upgrade
]
const PROFILE_CACHE_TTL_MS = 5 * 60 * 1000
const PROFILE_BROADCAST_CHANNEL = "ecosystem.profile.sync"
const PROFILE_CACHE_HEADER = "X-Profile-Cache-Envelope"

type ProfileSyncState = {
  user: UserState
  revision: number | null
  persist: boolean
  cancelCurrentUserQuery: boolean
}

type ProcessedProfileCommit = {
  revision: number
  user: UserState
  persist: boolean
  cancelCurrentUserQuery: boolean
}

export const currentUserQueryKey = ["users", "me"] as const
const CURRENT_USER_BOOTSTRAP_QUERY_KEY = ["auth", "bootstrap", "current-user"] as const

/** Return whether a storage event can invalidate the profile cache. */
/** Keep the local unauthorized broadcast policy explicit and directly testable. */
export function shouldBroadcastProfileUnauthorized(broadcast: boolean): boolean {
  return broadcast
}

/** Return whether profile-cache effects are running in a browser runtime. */
export const isProfileSyncBrowserRuntime = (): boolean =>
  typeof window !== "undefined" &&
  typeof window.document !== "undefined" &&
  typeof window.location !== "undefined"

/**
 * Read cache presence without allowing storage failures to escape the auth
 * bootstrap.  The strict boolean return keeps the auto-fetch state machine
 * deterministic in privacy-mode browsers where the storage accessor throws.
 */
export const readProfileCachePresence = (): boolean => {
  try {
    const storage = getLocalStorage()
    return storage ? Boolean(storage.getItem(PROFILE_CACHE_STORAGE_KEY)) : false
  } catch {
    return false
  }
}

export type AutoFetchState = {
  userState: UserState
  hasCache: boolean
  initializing: boolean
  attempted: boolean
}

/** Return whether the cold-start path should expose its loading state. */
export const shouldBeginAutoFetch = ({
  userState,
  hasCache,
  initializing,
  attempted,
}: AutoFetchState): boolean =>
  userState === null && hasCache === false && initializing === false && attempted === false

/** Return whether an already-attempted, settled fetch should be skipped. */
export const shouldSkipAutoFetch = ({
  attempted,
  initializing,
}: Pick<AutoFetchState, "attempted" | "initializing">): boolean =>
  attempted === true && initializing === false

/** Combine the initial bootstrap and explicit auth-operation loading flags. */
export const resolveAuthLoading = (initializing: boolean, authOperation: boolean): boolean =>
  initializing || authOperation

// Only non-PII fields may be stored here.
// NEVER add: email, phone, role, permissions, address, pending_email.
// Fields email and role were removed (2026-03-18).
// profile_detail and education_path omitted — they contain contact/academic PII
// (telegram, department, institute, program, track).
// See: OWASP WSTG-SESS-09 — sensitive data in localStorage.
export type CachedUserSnapshot = Pick<
  User,
  "id" | "full_name" | "group_id" | "avatar_url" | "cover_url" | "is_active" | "spotify_connected"
> &
  Partial<
    Pick<User, "mfa_required" | "mfa_default_method" | "mfa_last_verified_at" | "totp_enrollments">
  > & {
    preferences?: User["preferences"]
  }

type CachedProfileEnvelope = {
  version: number
  expiresAt: number
  data: CachedUserSnapshot | string // Can be encrypted string or plain object
  signature: string
}

export type CacheSignaturePayload = Pick<CachedProfileEnvelope, "version" | "expiresAt" | "data">

type ProfileBroadcastMessage =
  // The flags are optional so receivers of either version accept the other's message.
  | { type: "unauthorized"; unconfirmed?: true; signedOut?: true }
  | { type: "mfa-pending"; payload: PendingMfaState }
  | { type: "mfa-cleared" }

type UpdatePendingMfa = (value: PendingMfaState | null, options?: { broadcast?: boolean }) => void

export type HandleUnauthorizedOptions = {
  broadcast?: boolean
  persist?: boolean
  /**
   * Purge the service worker's session caches. Every tab of the origin shares
   * them, so a tab that leaves only itself keeps them for the session's owner.
   */
  purgeWorkerCache?: boolean
  /** The server never confirmed this sign-out; sibling tabs say so as well. */
  unconfirmed?: boolean
  /**
   * The user chose to sign out, so sibling tabs leave for the plain login page
   * as well. A session that expired or was refused keeps its return page.
   */
  signedOut?: boolean
}

const keepWorkerCacheOptions = { purgeWorkerCache: false } as const

type ProfileBroadcastOptions = {
  enabled?: boolean
}

/**
 * Build the only pending-MFA messages that may cross the tab boundary.
 * Keeping the transition policy pure makes disabled/duplicate transitions
 * deterministic and prevents the hook's ref-backed callback from growing a
 * mutation-test-sensitive branch with observable side effects.
 */
export const buildPendingMfaBroadcast = (
  previous: PendingMfaState | null,
  value: PendingMfaState | null,
  broadcast = true
): ProfileBroadcastMessage | null => {
  if (!broadcast || (!previous && !value)) return null
  return value ? { type: "mfa-pending", payload: value } : { type: "mfa-cleared" }
}

const noBroadcastOptions = { broadcast: false } as const
const noPersistenceOptions = { persist: false } as const
const remoteUnauthorizedOptions = { broadcast: false, persist: false } as const

// The channel this tab listens on, shared by every mounted hook. A channel never
// receives its own messages, so what is posted through it reaches other tabs only.
let tabProfileChannel: BroadcastChannel | null = null
let tabProfileListeners = 0

const listenForProfileEvents = (listener: EventListener): (() => void) => {
  const channel = (tabProfileChannel ??= new BroadcastChannel(PROFILE_BROADCAST_CHANNEL))
  channel.addEventListener("message", listener)
  tabProfileListeners += 1
  return () => {
    channel.removeEventListener("message", listener)
    tabProfileListeners -= 1
    if (tabProfileListeners > 0) return
    channel.close()
    tabProfileChannel = null
  }
}

/**
 * Tell the other tabs about a profile/auth event. The sender has already applied
 * it: a tab that heard itself would repeat the event one task later and could
 * cancel whatever it started in between, such as the next sign-in. Keeping
 * this at module scope gives callers a stable event primitive and avoids a
 * meaningless empty React dependency list that mutation testing cannot
 * distinguish from equivalent dependency values.
 */
export const broadcastProfileEvent = (
  message: ProfileBroadcastMessage,
  options: ProfileBroadcastOptions = {}
): void => {
  if (options.enabled === false) return
  if (!isProfileSyncBrowserRuntime()) return
  if (!("BroadcastChannel" in window)) return
  try {
    if (tabProfileChannel) {
      tabProfileChannel.postMessage(message)
      return
    }
    // Nothing listens here (not mounted), so a short-lived channel is enough.
    const channel = new BroadcastChannel(PROFILE_BROADCAST_CHANNEL)
    channel.postMessage(message)
    channel.close()
  } catch (_error) {
    if (import.meta.env.DEV) {
      logWarning("Failed to broadcast profile event", { error: _error })
    }
  }
}

/**
 * Resolve browser storage once at a trust boundary.  SSR has no storage and
 * Safari private browsing may throw while evaluating the accessor itself;
 * callers treat either case as an unavailable cache rather than propagating
 * a platform exception into auth state transitions.
 */
const getLocalStorage = (): Storage | undefined => {
  try {
    return globalThis.localStorage as Storage | undefined
  } catch {
    // Storage access can fail before a Storage object exists (for example in
    // Safari private browsing). Keep the diagnostic generic so browser errors
    // and platform details never cross the logging boundary.
    try {
      logWarning("profile_cache.storage_unavailable")
    } catch {
      // Diagnostics are best-effort and must not abort auth bootstrap.
    }
    return undefined
  }
}

/** @internal — cache headers accept only printable ASCII code units. */
export const isAscii = (value: string): boolean => {
  for (const character of value) {
    if (character.charCodeAt(0) > 0x7f) {
      return false
    }
  }

  return true
}

/** @internal — structural comparison used to avoid redundant profile updates. */
export const areDeepEqual = (a: unknown, b: unknown): boolean => {
  if (a === b) return true
  if (typeof a !== "object" || a === null || typeof b !== "object" || b === null) return false
  const keysA = Object.keys(a)
  const keysB = Object.keys(b)
  if (keysA.length !== keysB.length) return false
  for (const key of keysA) {
    if (!keysB.includes(key)) return false
    if (!areDeepEqual((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key]))
      return false
  }
  return true
}

/** @internal — runtime-boundary predicate shared by cache decoding paths. */
export const isCachedSnapshotObject = (value: unknown): value is CachedUserSnapshot =>
  value !== null && typeof value === "object" && !Array.isArray(value)

export const createOptimisticUser = (snapshot: CachedUserSnapshot): User => {
  // Cache data crosses a runtime trust boundary. Keep this helper defensive
  // so a future parser call cannot construct an optimistic user from a
  // primitive or null value.
  if (!isCachedSnapshotObject(snapshot)) {
    throw new TypeError("Profile cache snapshot must be an object")
  }

  return {
    id: snapshot.id,
    // Email and role are not cached; provide safe defaults for optimistic render.
    // The authoritative values arrive from the /users/me API response shortly after mount.
    email: "",
    full_name: snapshot.full_name ?? null,
    role: "student",
    group_id: snapshot.group_id ?? null,
    avatar_url: snapshot.avatar_url ?? null,
    cover_url: snapshot.cover_url ?? null,
    spotify_connected: snapshot.spotify_connected ?? false,
    // Profile_detail and education_path are not cached (contain PII).
    profile_detail: undefined,
    education_path: undefined,
    preferences: snapshot.preferences ?? null,
    is_active: false,
    mfa_required: Boolean(snapshot.mfa_required),
    mfa_default_method: snapshot.mfa_default_method ?? null,
    mfa_last_verified_at: snapshot.mfa_last_verified_at ?? null,
    totp_enrollments: snapshot.totp_enrollments ?? [],
    recovery_codes_left: 0,
    avatar_url_optimized: null,
    cover_url_optimized: null,
  }
}

/** Why a stored profile envelope was removed; reported with `profile_cache.cleared`. */
type ProfileCacheClearReason =
  | "parse_error"
  | "invalid_signature"
  | "expired"
  | "version_mismatch"
  | "invalid_data"
  | "invalid_header"
  | "header_rejected"
  | "missing_signing_key"
  | "user_cleared"
  | "unauthorized"

/**
 * Report whether a profile envelope is stored. A store that cannot be read
 * cannot prove that it is empty, so removal is still attempted.
 */
const hasStoredProfileCache = (storage: Storage): boolean => {
  try {
    return storage.getItem(PROFILE_CACHE_STORAGE_KEY) !== null
  } catch {
    return true
  }
}

const clearProfileCacheStorage = (reason: ProfileCacheClearReason) => {
  const storage = getLocalStorage()
  // Nothing to invalidate: skip the removal and its diagnostic, which would
  // otherwise be reported on every signed-out or key-less bootstrap.
  if (!storage || !hasStoredProfileCache(storage)) return

  // Clear the cache before emitting the diagnostic.  The test strict-console
  // guard (and a misconfigured telemetry sink in production) may throw from
  // the logger; cache invalidation is a security boundary and must still be
  // completed when reporting fails.
  try {
    storage.removeItem(PROFILE_CACHE_STORAGE_KEY)
    storage.removeItem(PROFILE_CACHE_VERSION_KEY)
  } catch {
    /* ignore */
  }

  try {
    logWarning("profile_cache.cleared", { reason })
  } catch {
    // Diagnostics are best-effort and must never abort auth bootstrap.
  }
}

const readCachedEnvelope = (): CachedProfileEnvelope | undefined => {
  const storage = getLocalStorage()
  if (!storage) return undefined

  let raw: string | null
  try {
    raw = storage.getItem(PROFILE_CACHE_STORAGE_KEY)
  } catch {
    try {
      logWarning("profile_cache.storage_unavailable")
    } catch {
      // Diagnostics are best-effort and must not abort auth bootstrap.
    }
    return undefined
  }
  if (!raw) return undefined

  try {
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== "object") {
      clearProfileCacheStorage("parse_error")
      return undefined
    }
    return parsed as CachedProfileEnvelope
  } catch {
    clearProfileCacheStorage("parse_error")
    return undefined
  }
}

/**
 * Read the cache envelope header without assuming that browser storage is
 * available.  Safari private browsing can throw while resolving the storage
 * accessor itself, while SSR has no storage object at all; both cases are a
 * normal cache miss and must not reach the request layer as an error.
 */
export const getCachedEnvelopeHeader = (): string | null => {
  const storage = getLocalStorage()
  if (!storage) return null
  const getItem = storage.getItem
  try {
    return getItem.call(storage, PROFILE_CACHE_STORAGE_KEY)
  } catch {
    return null
  }
}

const getCrypto = () => {
  if (typeof window !== "undefined" && window.crypto && window.crypto.subtle) {
    return window.crypto.subtle
  }
  return null
}

const importKey = async (password: string) => {
  const subtle = getCrypto()
  if (!subtle) return null
  const enc = new TextEncoder()
  return subtle.importKey("raw", enc.encode(password), { name: "PBKDF2" }, false, ["deriveKey"])
}

const deriveKey = async (keyMaterial: CryptoKey, salt: Uint8Array) => {
  const subtle = getCrypto()
  if (!subtle) return null
  return subtle.deriveKey(
    {
      name: "PBKDF2",
      salt: salt as BufferSource,
      iterations: 600000,
      hash: "SHA-256",
    },
    keyMaterial,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"]
  )
}

/** Convert a Uint8Array to a base64 string without using spread arguments.
 * btoa(String.fromCharCode(...array)) risks a stack overflow for arrays > ~65k bytes.
 * This loop-based version avoids the call-stack issue entirely.
 */
const uint8ToBase64 = (bytes: Uint8Array): string => {
  let binary = ""
  for (const byte of bytes) {
    binary += String.fromCharCode(byte)
  }
  return btoa(binary)
}

/** Constant-time string comparison — avoids early-exit timing leaks in the sync path.
 * Both strings must have equal length; the function always iterates the full length.
 */
const timingSafeEqual = (a: string, b: string): boolean => {
  if (a.length !== b.length) return false
  let result = 0
  // Iterate the string's UTF-16 code-unit indexes through a bounded native
  // iterator.  This keeps the comparison constant-time for equal-length
  // inputs without an update operator that a mutation can turn into an
  // unbounded `i--` loop.
  for (const i of a.split("").keys()) {
    result |= a.charCodeAt(i) ^ b.charCodeAt(i)
  }
  return result === 0
}

/** Constant-time HMAC-SHA256 verification using Web Crypto subtle.verify.
 * Preferred over re-computing the HMAC and comparing with === or timingSafeEqual,
 * because crypto.subtle.verify is mandated by the W3C spec to be constant-time.
 */
/** @internal — exported only for the cache crypto mutation contract. */
export const verifyHmacAsync = async (
  payload: CacheSignaturePayload,
  signature: string,
  signingKey: string
): Promise<boolean> => {
  const subtle = getCrypto()
  if (!subtle) return false

  // Bind the capability before entering the operation catch.  The explicit
  // guard above is the unsupported-runtime contract; once a SubtleCrypto
  // capability is present, any primitive failure is normalized to `false`.
  // Keeping this access outside the catch also prevents a future guard
  // regression from silently re-entering the crypto path with `null`.
  const importKey = subtle.importKey.bind(subtle)
  try {
    const enc = new TextEncoder()
    const key = await importKey(
      "raw",
      enc.encode(signingKey),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["verify"]
    )
    const sigBytes = Uint8Array.from(atob(signature), (c) => c.charCodeAt(0))
    const result = await subtle.verify("HMAC", key, sigBytes, enc.encode(JSON.stringify(payload)))
    return result
  } catch (_e) {
    return false
  }
}

export const encryptData = async (
  data: CachedUserSnapshot,
  signingKey: string
): Promise<string | null> => {
  const subtle = getCrypto()
  if (!subtle) return null
  try {
    const keyMaterial = await importKey(signingKey)
    if (!keyMaterial) return null

    const salt = window.crypto.getRandomValues(new Uint8Array(16))
    const key = await deriveKey(keyMaterial, salt)
    if (!key) return null

    const iv = window.crypto.getRandomValues(new Uint8Array(12))
    const encodedData = new TextEncoder().encode(JSON.stringify(data))

    const ciphertext = await subtle.encrypt({ name: "AES-GCM", iv }, key, encodedData)

    // Format: hex(salt):hex(iv):base64(ciphertext)
    const saltHex = Array.from(salt)
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("")
    const ivHex = Array.from(iv)
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("")
    const ciphertextBase64 = uint8ToBase64(new Uint8Array(ciphertext))

    return `${saltHex}:${ivHex}:${ciphertextBase64}`
  } catch (e) {
    logError("Encryption failed", { error: e })
    return null
  }
}

/** @internal — exported for direct asynchronous cache-crypto contracts. */
export const decryptData = async (
  encryptedString: string,
  signingKey: string
): Promise<CachedUserSnapshot | null> => {
  const subtle = getCrypto()
  if (!subtle) return null
  try {
    const parts = encryptedString.split(":")
    if (parts.length !== 3) return null
    const [saltHex, ivHex, ciphertextBase64] = parts as [string, string, string]

    const saltMatch = saltHex.match(/.{1,2}/g)
    const ivMatch = ivHex.match(/.{1,2}/g)
    if (!saltMatch || !ivMatch) return null
    const salt = new Uint8Array(saltMatch.map((byte) => parseInt(byte, 16)))
    const iv = new Uint8Array(ivMatch.map((byte) => parseInt(byte, 16)))
    const ciphertext = Uint8Array.from(atob(ciphertextBase64), (c) => c.charCodeAt(0))

    const keyMaterial = await importKey(signingKey)
    if (!keyMaterial) return null
    const key = await deriveKey(keyMaterial, salt)
    if (!key) return null

    const decrypted = await subtle.decrypt({ name: "AES-GCM", iv }, key, ciphertext)
    const decoded = new TextDecoder().decode(decrypted)
    return JSON.parse(decoded) as CachedUserSnapshot
  } catch (_e) {
    // Decryption failed (wrong key or tampering). Keep diagnostics generic so
    // encrypted cache material never reaches logs or telemetry. Diagnostics
    // are best-effort and must never prevent the caller from clearing cache.
    try {
      logWarning("profile_cache.decryption_failed")
    } catch {
      // Ignore logger/console failures at this security boundary.
    }
    return null
  }
}

// HMAC Signature using noble hashes (consistent with sync version and works in JSDOM)
export const signPayload = async (
  payload: CacheSignaturePayload,
  signingKey: string
): Promise<string> => {
  try {
    const enc = new TextEncoder()
    const signatureBytes = hmac(sha256, enc.encode(signingKey), enc.encode(JSON.stringify(payload)))
    return uint8ToBase64(signatureBytes)
  } catch {
    return ""
  }
}

const verifySignatureSync = (
  payload: CacheSignaturePayload,
  signature: string,
  signingKey: string
): boolean => {
  try {
    const enc = new TextEncoder()
    const signatureBytes = hmac(sha256, enc.encode(signingKey), enc.encode(JSON.stringify(payload)))
    const expected = uint8ToBase64(signatureBytes)
    return timingSafeEqual(signature, expected)
  } catch {
    // Do not expose the verifier exception or any cache material. Diagnostics
    // are best-effort and must not abort synchronous auth bootstrap.
    try {
      logWarning("profile_cache.signature_verification_failed")
    } catch {
      // Ignore logger/console failures at this security boundary.
    }
    return false
  }
}

/** @internal — exported for direct asynchronous cache-boundary contracts. */
export const readCachedUserAsync = async (
  signingKey: string | null,
  isCurrent: () => boolean = () => true
): Promise<User | undefined> => {
  if (!signingKey) {
    clearProfileCacheStorage("missing_signing_key")
    return undefined
  }
  const generation = getBrowserSessionGeneration()
  const candidate = readCachedEnvelope()
  if (!candidate) return undefined
  if (candidate.version !== PROFILE_CACHE_SCHEMA_VERSION) {
    clearProfileCacheStorage("version_mismatch")
    return undefined
  }
  if (
    typeof candidate.expiresAt !== "number" ||
    !candidate.data ||
    typeof candidate.signature !== "string"
  ) {
    clearProfileCacheStorage("invalid_data")
    return undefined
  }
  if (candidate.expiresAt <= Date.now()) {
    clearProfileCacheStorage("expired")
    return undefined
  }

  const clearCandidate = (reason: "invalid_signature" | "invalid_data") => {
    // Validation may finish after a fresher profile was applied. Delete only
    // the exact invalid envelope inspected by this read, never its successor.
    if (generation !== getBrowserSessionGeneration()) return
    try {
      const raw = getCachedEnvelopeHeader()
      if (raw && JSON.stringify(JSON.parse(raw)) === JSON.stringify(candidate))
        clearProfileCacheStorage(reason)
    } catch {
      /* a newer or unavailable cache belongs to its current owner */
    }
  }

  // Verify signature — use crypto.subtle.verify for constant-time HMAC comparison.
  const payload: CacheSignaturePayload = {
    version: candidate.version,
    expiresAt: candidate.expiresAt,
    data: candidate.data,
  }
  const signatureValid = await verifyHmacAsync(payload, candidate.signature, signingKey)
  if (!signatureValid) {
    clearCandidate("invalid_signature")
    return undefined
  }

  let snapshotData: CachedUserSnapshot | null = null
  if (typeof candidate.data === "string") {
    snapshotData = await decryptData(candidate.data, signingKey)
  } else if (isCachedSnapshotObject(candidate.data)) {
    // Legacy V3 support for unencrypted object data
    snapshotData = candidate.data
  }

  if (!snapshotData || typeof snapshotData.id !== "string") {
    clearCandidate("invalid_data")
    return undefined
  }
  if (!isCurrent()) return undefined
  return createOptimisticUser(snapshotData)
}

/** @internal — exported for cache persistence mutation contracts. */
export const persistUserToCacheAsync = async (
  value: User | null,
  signingKey: string | null,
  isMounted?: () => boolean
) => {
  const storage = getLocalStorage()
  if (!storage) return
  try {
    if (value != null && signingKey) {
      // Allowlist filter — only non-PII fields are persisted to localStorage.
      // NEVER add: email, role, phone, address, permissions, profile_detail, education_path.
      // See: OWASP WSTG-SESS-09 — sensitive data in localStorage.
      const snapshot: CachedUserSnapshot = {
        id: value.id,
        full_name: value.full_name,
        group_id: value.group_id,
        avatar_url: value.avatar_url,
        cover_url: value.cover_url,
        spotify_connected: value.spotify_connected,
        preferences: value.preferences,
        is_active: value.is_active,
        mfa_required: value.mfa_required,
        mfa_default_method: value.mfa_default_method,
        mfa_last_verified_at: value.mfa_last_verified_at,
        totp_enrollments: value.totp_enrollments ?? [],
      }

      const encryptedData = await encryptData(snapshot, signingKey)
      if (!encryptedData) return
      if (isMounted && !isMounted()) return

      const payload: CacheSignaturePayload = {
        version: PROFILE_CACHE_SCHEMA_VERSION,
        expiresAt: Date.now() + PROFILE_CACHE_TTL_MS,
        data: encryptedData,
      }

      const signature = await signPayload(payload, signingKey)
      if (isMounted && !isMounted()) return

      const envelope: CachedProfileEnvelope = {
        ...payload,
        signature,
      }
      storage.setItem(PROFILE_CACHE_STORAGE_KEY, JSON.stringify(envelope))
      storage.setItem(PROFILE_CACHE_VERSION_KEY, String(PROFILE_CACHE_SCHEMA_VERSION))
    } else {
      clearProfileCacheStorage(value == null ? "user_cleared" : "missing_signing_key")
    }
  } catch {
    /* ignore */
  }
}

/** @internal — exported for cache migration mutation contracts. */
export const shouldEvictDynamicProfileCacheKey = (storedVersion: string | null): boolean =>
  storedVersion !== null && storedVersion !== ""

export const migrateProfileCache = () => {
  clearLegacyAccessToken()
  const storage = getLocalStorage()
  if (!storage) {
    try {
      logWarning("profile_cache.storage_unavailable")
    } catch {
      // Diagnostics are best-effort and must not abort cache migration.
    }
    return
  }

  try {
    const storedVersion = storage.getItem(PROFILE_CACHE_VERSION_KEY)
    if (storedVersion !== String(PROFILE_CACHE_SCHEMA_VERSION)) {
      for (const legacyKey of getLegacyProfileCacheKeys()) {
        storage.removeItem(legacyKey)
      }
      if (shouldEvictDynamicProfileCacheKey(storedVersion)) {
        storage.removeItem(`${PROFILE_CACHE_BASE_KEY}.v${storedVersion}`)
      }
      storage.removeItem(PROFILE_CACHE_STORAGE_KEY)
      storage.setItem(PROFILE_CACHE_VERSION_KEY, String(PROFILE_CACHE_SCHEMA_VERSION))
    }
  } catch {
    /* ignore */
  }
}

type FetchCurrentUserOptions = {
  signal?: AbortSignal
}

export const fetchCurrentUser = async ({ signal }: FetchCurrentUserOptions = {}) => {
  const cachedEnvelope = getCachedEnvelopeHeader()
  let headers: Record<string, string> | undefined
  if (cachedEnvelope) {
    if (isAscii(cachedEnvelope)) {
      headers = { [PROFILE_CACHE_HEADER]: cachedEnvelope }
    } else {
      clearProfileCacheStorage("invalid_header")
    }
  }
  try {
    const response = await api.get<User>("/users/me", {
      signal,
      headers,
      skipRateLimitQueue: true,
    } as ApiRequestConfig)
    return response.data
  } catch (error) {
    if (cachedEnvelope && isAxiosError(error) && !signal?.aborted && error.response) {
      // If the cached envelope causes the request to fail (even with a 500),
      // drop it and retry once without the header to recover gracefully.
      clearProfileCacheStorage("header_rejected")
      const retry = await api.get<User>("/users/me", {
        signal,
        skipRateLimitQueue: true,
      } as ApiRequestConfig)
      return retry.data
    }
    throw error
  }
}

/**
 * AuthContext-side profile state machine. Owns the cached user
 * snapshot, the ``loading`` / ``pendingMfa`` flags, and the
 * authoritative ``handleUnauthorized`` + ``setUser`` actions.
 *
 * Lifecycle on mount:
 *  1. Synchronous bootstrap from ``localStorage``
 *     ``verifySignatureSync`` (HMAC-SHA256 via @noble/hashes,
 *     constant-time compare) on the ``CachedProfileEnvelope``. If
 *     the v3 plaintext shape is present, it short-circuits to a
 *     fully populated ``User``; v4+ encrypted shapes return a
 *     placeholder with ``id: "-1"`` until the async init completes.
 *  2. Async init effect — ``readCachedUserAsync`` runs
 *     ``crypto.subtle.verify`` (constant-time) + AES-GCM decrypt of
 *     the encrypted snapshot. Replaces the placeholder with the
 *     real cached user.
 *  3. ``fetchCurrentUser({ signal })`` — calls ``/users/me`` with
 *     the previous envelope as ``X-Profile-Cache-Envelope`` header
 *     for backend-side cache validation. On 401 invokes
 *     ``handleUnauthorized``; any other error logs and leaves the
 *     cached state intact.
 *  4. ``VITE_LHCI=true`` short-circuit synthesises a mock user
 *     (``id: "lhci-mock-user"``) so Lighthouse can score
 *     authenticated routes. Tree-shaken from prod builds.
 *
 * Cross-tab sync: ``window.addEventListener("storage", …)`` mirrors
 * cache mutations + ``BroadcastChannel("ecosystem.profile.sync")``
 * propagates ``unauthorized`` / ``mfa-pending`` / ``mfa-cleared``
 * events between tabs.
 *
 * Auth-store mirror: every change pushes ``user`` / ``loading`` /
 * ``pendingMfa`` / ``authOperation`` into ``useAuthStore`` via
 * ``setState``. Components that just need to read auth state
 * subscribe to the store directly rather than threading the hook
 * return through context.
 *
 * @param updateSessionSigningKey - Provided by ``useSessionCrypto``;
 *   called from ``handleUnauthorized`` to clear the session key.
 * @param sessionSigningKeyRef - Live ref to the current key, read by
 *   the encrypted-cache verify/decrypt path without re-rendering.
 * @param sessionSigningKeyPromiseRef - Live ref to the in-flight
 *   key fetch promise, cleared on logout so the next call retries.
 * @param isCurrentSigningSession - Confirms that the live signing key still owns
 *   the browser generation after asynchronous key acquisition.
 * @param ensureSessionSigningKey - Lazy fetcher; called after
 *   ``/users/me`` succeeds to make sure subsequent signed mutations
 *   have a key to use.
 * @returns ``user`` snapshot + ``setUser`` setter, the combined
 *   ``loading`` flag (initialising OR mid-auth-op), the pending
 *   MFA challenge object, and the actions
 *   (``updatePendingMfa``, ``handleUnauthorized``,
 *   ``setAuthOperation``).
 */
export type SsrAuthHint = {
  isAuth: boolean
  user: { role: string } | null
}

// Runtime UserRole validation for ssrAuthHint.user.role
// (typed as `string` per SsrAuthState shape). Invalid roles fall back to
// "student" — same defensive pattern as ssrAuth.ts validateJwt.
const coerceUserRole = (role: string): UserRole => {
  const KNOWN_USER_ROLES: ReadonlyArray<UserRole> = [
    "student",
    "teacher",
    "admin",
    "superuser",
    "anonymous",
  ]
  return (KNOWN_USER_ROLES as ReadonlyArray<string>).includes(role) ? (role as UserRole) : "student"
}

export const buildSsrStubUser = (role: string): User => ({
  // Role-only stub for server-side render. Full user
  // (name/avatar/email) hydrates from /users/me query cache after
  // Loader.ensureQueryData populates it. Empty fields are safe
  // defaults: Navbar renders with placeholder, Profile menu shows
  // role-based options. No PII surfaces in SSR HTML.
  id: SSR_STUB_USER_ID,
  email: "",
  full_name: "",
  role: coerceUserRole(role),
  group_id: null,
  avatar_url: null,
  cover_url: null,
  spotify_connected: false,
  profile_detail: undefined,
  education_path: undefined,
  preferences: undefined,
  is_active: true,
  mfa_required: false,
  mfa_default_method: null,
  mfa_last_verified_at: null,
  totp_enrollments: [],
  recovery_codes_left: 0,
  avatar_url_optimized: null,
  cover_url_optimized: null,
})

/**
 * Build the deterministic identity used by Lighthouse's authenticated
 * preview.  Keeping this in the shared state bootstrap (rather than only in
 * an effect) makes the first client render agree with the SSR response and
 * prevents the audit from measuring an anonymous/skeleton frame first.
 */
export const buildLhciMockUser = (): User => ({
  id: "lhci-mock-user",
  email: "",
  full_name: "LHCI Test User",
  role: "student",
  group_id: null,
  avatar_url: null,
  cover_url: null,
  spotify_connected: false,
  profile_detail: undefined,
  education_path: undefined,
  preferences: null,
  is_active: true,
  mfa_required: false,
  mfa_default_method: null,
  mfa_last_verified_at: null,
  totp_enrollments: [],
  recovery_codes_left: 0,
  avatar_url_optimized: null,
  cover_url_optimized: null,
})

/**
 * Pure helper for SSR initial userState resolution.
 * Returns the SSR stub User if the hint indicates an authenticated
 * server-side render; otherwise null. Extracted from useProfileSync's
 * useState initFn to enable direct unit testing without window-mocking
 * (jsdom always defines window in test env).
 */
export const resolveSsrInitialUserState = (hint: SsrAuthHint | undefined): UserState => {
  if (hint?.isAuth && hint.user) {
    return buildSsrStubUser(hint.user.role)
  }
  return null
}

/**
 * Pure helper for SSR initial `initializing` flag.
 * Returns false when SSR hint resolved an authenticated user (init
 * complete); true otherwise (client-side init useEffect will resolve).
 */
export const resolveSsrInitialInitializing = (hint: SsrAuthHint | undefined): boolean => {
  return !hint?.isAuth
}

type InitialUserStateOptions = {
  lhci: boolean
  isServer: boolean
  signingKey: string | null
  ssrAuthHint?: SsrAuthHint
}

type InitialUserStateWithoutLhciOptions = Omit<InitialUserStateOptions, "lhci">

/**
 * Resolve the first non-LHCI client/server user snapshot without React
 * effects. The no-LHCI seam is what lets the production initializer retain a
 * compile-time LHCI guard while sharing every cache/SSR branch with tests.
 */
const resolveInitialUserStateWithoutLhci = ({
  isServer,
  signingKey,
  ssrAuthHint,
}: InitialUserStateWithoutLhciOptions): UserState => {
  if (isServer) return resolveSsrInitialUserState(ssrAuthHint)

  const ssrUser = resolveSsrInitialUserState(ssrAuthHint)
  if (ssrUser !== null) return ssrUser
  if (!signingKey) return null

  const candidate = readCachedEnvelope()
  if (!candidate) return null
  if (candidate.version !== PROFILE_CACHE_SCHEMA_VERSION) return null
  if (candidate.expiresAt <= Date.now()) return null

  const payload: CacheSignaturePayload = {
    version: candidate.version,
    expiresAt: candidate.expiresAt,
    data: candidate.data,
  }

  if (!verifySignatureSync(payload, candidate.signature, signingKey)) return null
  if (typeof candidate.data !== "string") {
    if (!isCachedSnapshotObject(candidate.data) || typeof candidate.data.id !== "string") {
      clearProfileCacheStorage("invalid_data")
      return null
    }
    return createOptimisticUser(candidate.data)
  }

  // v4+ encrypted data cannot be decrypted synchronously.  Return a minimal
  // placeholder until the async init effect verifies and decrypts the cache.
  return {
    id: ENCRYPTED_CACHE_PLACEHOLDER_USER_ID,
    email: "",
    full_name: "",
    role: "student",
    group_id: null,
    avatar_url: null,
    cover_url: null,
    spotify_connected: false,
    profile_detail: undefined,
    education_path: undefined,
    preferences: undefined,
    is_active: false,
    mfa_required: false,
    mfa_default_method: null,
    mfa_last_verified_at: null,
    totp_enrollments: [],
    recovery_codes_left: 0,
    avatar_url_optimized: null,
    cover_url_optimized: null,
  } as User
}

/** Public contract wrapper retained for direct LHCI and cache branch tests. */
export const resolveInitialUserState = (options: InitialUserStateOptions): UserState => {
  if (options.lhci) return buildLhciMockUser()
  return resolveInitialUserStateWithoutLhci(options)
}

type InitializingStateOptions = {
  lhci: boolean
  isServer: boolean
  ssrAuthHint?: SsrAuthHint
  userState: UserState
}

type InitializingStateWithoutLhciOptions = Omit<InitializingStateOptions, "lhci">

/** Resolve the initial loading flag alongside `resolveInitialUserState`. */
const resolveInitialInitializingStateWithoutLhci = ({
  isServer,
  ssrAuthHint,
  userState,
}: InitializingStateWithoutLhciOptions): boolean => {
  if (isServer) return resolveSsrInitialInitializing(ssrAuthHint)
  // A synthetic Lighthouse identity is intentionally not an authoritative
  // profile snapshot. If the compile-time LHCI guard is removed or the runtime
  // flag changes after the first render, bootstrap must expose loading rather
  // than treating that audit-only user as settled application state.
  if (userState?.id?.startsWith(LHCI_USER_ID_PREFIX)) return true
  if (userState !== null) return false
  return true
}

export const resolveInitialInitializingState = (options: InitializingStateOptions): boolean => {
  if (options.lhci) return false
  return resolveInitialInitializingStateWithoutLhci(options)
}

export const useProfileSync = (
  updateSessionSigningKey: (key: string | null, options?: SessionSigningKeyUpdateOptions) => void,
  sessionSigningKeyRef: React.MutableRefObject<string | null>,
  sessionSigningKeyPromiseRef: React.MutableRefObject<Promise<string | null> | null>,
  ensureSessionSigningKey: () => Promise<string | null>,
  ssrAuthHint?: SsrAuthHint | undefined,
  isCurrentSigningSession?: () => boolean
) => {
  const queryClient = useQueryClient()
  const bootstrapQueryScope = useId()
  // Select the synchronous client commit boundary at render time so SSR uses
  // a passive effect while browser commits publish auth/cache ownership before
  // the next paint.
  const useProfileCommitEffect = typeof window === "undefined" ? useEffect : useLayoutEffect
  const [profileSyncState, setProfileSyncState] = useState<ProfileSyncState>(() => {
    let initialUser: UserState
    // Keep this guard directly in the React initializer. Vite/Rolldown can
    // then substitute the compile-time flag and remove the LHCI-only mock
    // identity from ordinary E2E/production bundles.
    if (import.meta.env.VITE_LHCI === "true") {
      initialUser = isLhciSignedOutRender(globalThis.window?.location?.pathname, ssrAuthHint)
        ? null
        : buildLhciMockUser()
    } else {
      // Keep all non-LHCI decisions in the pure, directly-tested resolver so
      // SSR, hydration, signing-key and cache behavior cannot drift between the
      // hook and its standalone contract surface.
      initialUser = resolveInitialUserStateWithoutLhci({
        isServer: typeof window === "undefined",
        signingKey: sessionSigningKeyRef.current,
        ssrAuthHint,
      })
    }
    return {
      user: initialUser,
      revision: null,
      persist: false,
      cancelCurrentUserQuery: false,
    }
  })
  const [committedUserState, setCommittedUserState] = useState<UserState>(
    () => profileSyncState.user
  )
  const [pendingMfaState, setPendingMfaState] = useState<PendingMfaState | null>(null)
  const cachedUserRef = useRef<UserState>(profileSyncState.user)
  const userStateRef = useRef<UserState>(profileSyncState.user)
  const committedUserRef = useRef<UserState>(profileSyncState.user)
  const processedProfileCommitRef = useRef<ProcessedProfileCommit | null>(null)
  // This is the last profile revision that actually committed to React.
  const profileRevisionRef = useRef(0)
  // Allocates stable action IDs without treating a suspended update as committed.
  const profileRevisionSequenceRef = useRef(0)
  const profileEpochRef = useRef(0)
  const profileRequestRevisionRef = useRef(0)
  const userState = profileSyncState.user
  const pendingMfaRef = useRef<PendingMfaState | null>(pendingMfaState)
  const [bootstrapPending, setBootstrapPending] = useState(true)
  // The resolved initial user already captures the SSR hint, LHCI identity
  // and cache state. A null snapshot is the only state that needs the
  // browser bootstrap; authenticated SSR/LHCI/cache snapshots are ready.
  const [initializing, setInitializing] = useState<boolean>(() => {
    // Keep the LHCI loading branch compile-time visible as well. Rolldown can
    // eliminate this synthetic-auth path from ordinary bundles while the
    // non-LHCI resolver remains the single SSR/hydration contract.
    if (import.meta.env.VITE_LHCI === "true") return false
    return resolveInitialInitializingStateWithoutLhci({
      // The user initializer above already resolved the SSR hint. Passing a
      // stable non-server marker here makes the loading decision depend on the
      // resolved user snapshot instead of evaluating the same environment
      // boundary twice.
      isServer: false,
      ssrAuthHint: undefined,
      userState,
    })
  })
  const [authOperation, setAuthOperation] = useState(false)
  // `activeRequestRef` (AbortController for the /users/me
  // fetch) was removed alongside the controller pattern in the auto-fetch
  // effect. Cancellation is now handled exclusively via
  // `queryClient.cancelQueries({ queryKey: currentUserQueryKey })`
  // introduced alongside the controller, now the sole path.
  // .
  // Keep a synchronous attempted marker as the first duplicate guard. React
  // effects may be re-entered before their loading-state ref is committed
  // (for example when a callback dependency changes during cache restore), so
  // the stateful `initializing` flag alone cannot make an in-flight request
  // idempotent.
  const autoFetchAttemptedRef = useRef(false)
  const profileBootstrapActivityRef = useRef<ReturnType<typeof startProfileBootstrap> | null>(null)
  // Keep the latest loading state available to the effect without adding the
  // state setter to its dependency cycle. A render-time ref assignment is
  // intentional here: the auto-fetch guard must observe the value before any
  // effect from the same render can be re-entered.
  const initializingRef = useRef(initializing)
  initializingRef.current = initializing
  const mountedRef = useRef<boolean | undefined>(undefined)

  const applyUserState = useCallback(
    (
      value: SetUserArg,
      {
        persist,
        cancelCurrentUserQuery = false,
        expectedRevision,
        forceCommit = false,
      }: {
        persist: boolean
        cancelCurrentUserQuery?: boolean
        expectedRevision?: number
        forceCommit?: boolean
      }
    ) => {
      // Allocate an action ID, but advance the committed revision only from the
      // layout effect below. A transition that suspends or is abandoned must not
      // invalidate cache reads owned by the still-committed profile.
      const revision = ++profileRevisionSequenceRef.current
      setProfileSyncState((previous: ProfileSyncState) => {
        if (expectedRevision !== undefined && (previous.revision ?? 0) !== expectedRevision) {
          return previous
        }
        const next =
          typeof value === "function"
            ? (value as (prev: UserState) => UserState)(previous.user)
            : value
        const normalized: UserState = next ?? null
        // Cache restoration can rerun while a profile transition is suspended.
        // If it resolves to the already committed snapshot, keep it a true no-op
        // so it cannot advance the revision or retire that pending transition.
        if (
          !forceCommit &&
          expectedRevision !== undefined &&
          areDeepEqual(normalized, previous.user)
        ) {
          return previous
        }
        return { user: normalized, revision, persist, cancelCurrentUserQuery }
      })
    },
    []
  )

  useEffect(() => {
    // React StrictMode replays effect setup after its development-only
    // cleanup. Restore the live marker before every setup so the second
    // pass is not treated as an unmounted component.
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    let active = true
    const init = async () => {
      if (!isProfileSyncBrowserRuntime()) return
      migrateProfileCache()

      // Read from the ref for initialization
      const signingKey = sessionSigningKeyRef.current
      const epoch = profileEpochRef.current
      const generation = getBrowserSessionGeneration()
      const revision = profileRevisionRef.current
      if (signingKey) {
        const isCurrent = () =>
          active &&
          epoch === profileEpochRef.current &&
          generation === getBrowserSessionGeneration() &&
          revision === profileRevisionRef.current &&
          signingKey === sessionSigningKeyRef.current
        const cached = await readCachedUserAsync(signingKey, isCurrent)
        if (isCurrent() && cached) {
          // An unchanged bootstrap must not retire a newer cross-tab cache read.
          if (!areDeepEqual(cached, userStateRef.current)) {
            applyUserState(cached, {
              persist: false,
              expectedRevision: revision,
            })
          }
          // A verified cache snapshot is safe to render immediately.  The
          // auto-fetch effect continues in the background, while this
          // transition prevents route guards from treating the restored
          // profile as an unauthenticated cold start.
          setInitializing(false)
        }
      }
    }
    init()
    return () => {
      active = false
    }
  }, [applyUserState, sessionSigningKeyRef])

  // A ref-backed event function keeps the public callback identity stable
  // while reading the latest pending-MFA ref and React setter. Unlike a
  // useCallback dependency list, this has no semantically inert array that
  // can be mutated without changing observable behavior.
  const updatePendingMfaRef = useRef<UpdatePendingMfa | null>(null)
  if (updatePendingMfaRef.current === null) {
    updatePendingMfaRef.current = (value, { broadcast = true } = {}) => {
      const previous = pendingMfaRef.current
      pendingMfaRef.current = value
      setPendingMfaState(value)
      const message = buildPendingMfaBroadcast(previous, value, broadcast)
      if (message) broadcastProfileEvent(message)
    }
  }
  const updatePendingMfa = updatePendingMfaRef.current!

  const setUser = useCallback(
    (value: SetUserArg) => {
      // Cache/network effects are deferred until this state is actually
      // committed. A transition that suspends or is abandoned must leave the
      // current owner's request and cache untouched.
      applyUserState(value, { persist: true, cancelCurrentUserQuery: true })
    },
    [applyUserState]
  )

  const clearProfile = useCallback(
    ({ persist }: { persist: boolean }) => {
      // An authoritative local 401 invalidates the shared browser cache before
      // cross-tab listeners can enqueue their non-persisting logout updates.
      if (persist) clearProfileCacheStorage("unauthorized")
      profileRequestRevisionRef.current += 1
      // Replace AbortController.abort() with
      // queryClient.cancelQueries. Was: `controller?.abort()` cancelling
      // the activeRequestRef-tracked controller. Now: the bridged
      // fetchQuery's internal signal receives the cancellation via
      // queryClient + axios interceptor → request rejects with
      // CanceledError, swallowed by the auto-fetch catch block (isCancel
      // guard).
      invalidateSessionEpoch()
      profileEpochRef.current += 1
      queryClient.cancelQueries({ queryKey: currentUserQueryKey }).catch(() => undefined)
      queryClient
        .cancelQueries({
          queryKey: [...CURRENT_USER_BOOTSTRAP_QUERY_KEY, bootstrapQueryScope],
        })
        .catch(() => undefined)
      setQueryCacheIdentity(null)
      clearQueryClient(queryClient, { refetchLive: false })
      applyUserState(null, { persist: false })
      cachedUserRef.current = null
    },
    [applyUserState, bootstrapQueryScope, queryClient]
  )

  const handleUnauthorized = useCallback(
    ({
      broadcast = true,
      persist = true,
      purgeWorkerCache = true,
      unconfirmed = false,
      signedOut = false,
    }: HandleUnauthorizedOptions = {}) => {
      // clearCachesOnLogout atomically increments the
      // session epoch AND clears both response/etag caches.  The epoch increment
      // races any in-flight async HMAC computations from the outgoing session,
      // ensuring they discard their results and cannot pollute the next session.
      // Must be called BEFORE updateSessionSigningKey(null) so that the epoch
      // change is visible to any awaiting HMAC tasks before the key is cleared.
      clearCachesOnLogout()
      resetEtagCache() // belt-and-suspenders: also clear module-level copies in client.ts
      clearLegacyAccessToken()
      // We need to clear session signing key too.
      // We need to call updateSessionSigningKey(null)
      // But we also need to clear the promise ref.
      sessionSigningKeyPromiseRef.current = null
      if (purgeWorkerCache) updateSessionSigningKey(null)
      else updateSessionSigningKey(null, keepWorkerCacheOptions)
      clearProfile({ persist })
      updatePendingMfa(null, { broadcast })
      setAuthOperation(false)
      setInitializing(false)
      if (shouldBroadcastProfileUnauthorized(broadcast)) {
        broadcastProfileEvent({
          type: "unauthorized",
          ...(unconfirmed ? { unconfirmed: true } : {}),
          ...(signedOut ? { signedOut: true } : {}),
        })
      }
    },
    [clearProfile, updatePendingMfa, updateSessionSigningKey, sessionSigningKeyPromiseRef]
  )

  useEffect(() => {
    useAuthStore.setState({
      user: userState,
      loading: resolveAuthLoading(initializing, authOperation),
      pendingMfa: pendingMfaState,
      authOperation,
      setUser,
      setLoading: setInitializing,
      setPendingMfa: setPendingMfaState,
      setAuthOperation,
    })
  }, [
    userState,
    initializing,
    authOperation,
    pendingMfaState,
    setUser,
    setInitializing,
    setPendingMfaState,
    setAuthOperation,
  ])

  useEffect(() => {
    const cachedUser = cachedUserRef.current
    if (cachedUser !== null) {
      // SSR and encrypted-cache identities are render-only placeholders.
      // Seeding either as fresh /users/me data makes fetchQuery() skip the
      // backend, so the persister never receives a confirmed real identity.
      if (
        cachedUser.id !== ENCRYPTED_CACHE_PLACEHOLDER_USER_ID &&
        cachedUser.id !== SSR_STUB_USER_ID
      ) {
        queryClient.setQueryData<UserState>(currentUserQueryKey, cachedUser)
      }
      cachedUserRef.current = null
    }
  }, [queryClient])

  useEffect(() => {
    // The LHCI identity is synthetic and must not be cleared by the normal
    // cross-tab cache synchronizer.  No browser cache is created for this
    // User, so running syncFromCache here would race the auth bootstrap
    // and replace the immediately-renderable user with null.
    if (import.meta.env.VITE_LHCI === "true") return
    if (!isProfileSyncBrowserRuntime()) return

    let active = true
    const syncFromCache = async () => {
      const key = sessionSigningKeyRef.current
      const revision = profileRevisionRef.current
      const actionSequence = profileRevisionSequenceRef.current
      const sessionEpoch = getSessionEpoch()
      const generation = getBrowserSessionGeneration()
      const ownsSession = captureSessionEpoch()
      const isLocallyCurrent = () =>
        active &&
        sessionEpoch === getSessionEpoch() &&
        generation === getBrowserSessionGeneration() &&
        actionSequence === profileRevisionSequenceRef.current &&
        revision === profileRevisionRef.current &&
        key === sessionSigningKeyRef.current
      const isCurrent = () =>
        active &&
        ownsSession() &&
        revision === profileRevisionRef.current &&
        key === sessionSigningKeyRef.current
      const clearCurrentProfile = () =>
        applyUserState(null, {
          ...noPersistenceOptions,
          expectedRevision: revision,
          forceCommit: true,
        })
      const cached = await readCachedUserAsync(key, isCurrent)
      const sessionIsCurrent = isCurrent()
      if (!sessionIsCurrent) {
        let storageUnavailable: boolean
        try {
          const storage = globalThis.localStorage
          if (!storage) {
            storageUnavailable = true
          } else {
            storage.getItem(PROFILE_CACHE_STORAGE_KEY)
            storageUnavailable = false
          }
        } catch {
          storageUnavailable = true
        }
        // Unavailable storage can only invalidate this still-current local owner;
        // it can never authorize restoring a positive snapshot from the read.
        if (!storageUnavailable || !isLocallyCurrent()) return
        // Cache deletion is a profile transition. Let the committed-state
        // effect publish null and retire the query data at one commit point.
        clearCurrentProfile()
        return
      }
      if (!isLocallyCurrent()) return
      if (!cached) {
        clearCurrentProfile()
        return
      }

      applyUserState(
        (prev) => {
          if (!prev) return cached
          // If we have a full user object, don't overwrite it with a skeleton from cache
          // Only update the fields that are actually in the cache snapshot.
          return {
            ...prev,
            id: cached.id,
            full_name: cached.full_name,
            avatar_url: cached.avatar_url,
            mfa_required: cached.mfa_required,
            mfa_default_method: cached.mfa_default_method,
            mfa_last_verified_at: cached.mfa_last_verified_at,
            // `createOptimisticUser` normalizes this field to an array, so the
            // fallback to the authoritative value was unreachable here.
            totp_enrollments: cached.totp_enrollments,
          }
        },
        { ...noPersistenceOptions, expectedRevision: revision }
      )
    }

    const onStorage = (event: StorageEvent) => {
      switch (event.key) {
        case PROFILE_CACHE_STORAGE_KEY:
        case PROFILE_CACHE_VERSION_KEY:
          syncFromCache()
          break
      }
    }

    window.addEventListener("storage", onStorage)

    let stopListening: (() => void) | null = null

    const onBroadcastMessage = (event: MessageEvent<ProfileBroadcastMessage>) => {
      const { data } = event
      if (!data || typeof data !== "object" || !("type" in data)) {
        return
      }

      if (data.type === "unauthorized") {
        // A sign-out chosen in another tab starts the next sign-in here afresh
        // too; an older sender omits the flag.
        if (data.signedOut === true) markSignedOut()
        handleUnauthorized(remoteUnauthorizedOptions)
        // The tabs share one cookie jar, so another tab's unconfirmed sign-out
        // leaves the same doubt here. An older sender omits the flag.
        if (data.unconfirmed === true) markLogoutUnconfirmed()
        return
      }

      if (data.type === "mfa-pending" && data.payload) {
        updatePendingMfa(data.payload, noBroadcastOptions)
        return
      }

      if (data.type === "mfa-cleared") {
        updatePendingMfa(null, noBroadcastOptions)
      }
    }

    if ("BroadcastChannel" in window) {
      try {
        stopListening = listenForProfileEvents(onBroadcastMessage as EventListener)
      } catch (_error) {
        if (import.meta.env.DEV) {
          logWarning("Failed to subscribe to profile broadcast channel", {
            error: _error,
          })
        }
      }
    }

    return () => {
      active = false
      window.removeEventListener("storage", onStorage)
      stopListening?.()
    }
  }, [applyUserState, handleUnauthorized, queryClient, sessionSigningKeyRef, updatePendingMfa])

  useProfileCommitEffect(() => {
    const { revision, persist, cancelCurrentUserQuery } = profileSyncState
    // Action IDs are allocated when updates are queued, but React may commit a
    // rebased transition after a later-numbered synchronous update. Allocation
    // order therefore does not determine the committed profile order.
    if (revision !== null) profileRevisionRef.current = revision

    const previousUser = committedUserRef.current
    userStateRef.current = userState
    committedUserRef.current = userState
    // Context consumers stay on the prior snapshot until this profile commit.
    // Queue the new snapshot before publishing its cache owner and profile.
    if (!areDeepEqual(committedUserState, userState)) setCommittedUserState(userState)
    const publishCommittedCacheOwner = (owner: string | null) => {
      const profileForCache =
        owner !== null ||
        userState === null ||
        userState.id === SSR_STUB_USER_ID ||
        userState.id === ENCRYPTED_CACHE_PLACEHOLDER_USER_ID ||
        userState.id.startsWith(LHCI_USER_ID_PREFIX)
          ? userState
          : null
      const cachedProfile = queryClient.getQueryData<UserState>(currentUserQueryKey)
      const cachedProfileId = cachedProfile?.id === undefined ? null : String(cachedProfile.id)
      const cachedPlaceholder =
        cachedProfileId === SSR_STUB_USER_ID ||
        cachedProfileId === ENCRYPTED_CACHE_PLACEHOLDER_USER_ID ||
        cachedProfileId?.startsWith(LHCI_USER_ID_PREFIX) === true
      const removeStaleProfile =
        cachedProfile != null && (owner === null ? !cachedPlaceholder : cachedProfileId !== owner)
      if (removeStaleProfile) {
        // A current-user query without a matching owner is stale by definition.
        // Remove only this exact marker query; public/sibling data is untouched.
        queryClient.removeQueries({
          queryKey: currentUserQueryKey,
          exact: true,
        })
      }
      const publishProfileSnapshot =
        revision !== null ||
        userState !== null ||
        (cachedProfile != null && cachedPlaceholder && !removeStaleProfile)
      return setQueryCacheIdentity(owner, () => {
        // An empty initial auth state has no profile snapshot to publish. Keeping
        // the query absent distinguishes it from an explicit committed logout.
        if (publishProfileSnapshot) {
          queryClient.setQueryData<UserState>(currentUserQueryKey, profileForCache)
        }
      })
    }

    if (revision === null) {
      publishCommittedCacheOwner(getConfirmedUserId({ user: userState, loading: false }))
      return
    }

    const processed = processedProfileCommitRef.current
    if (
      processed !== null &&
      processed.revision === revision &&
      processed.persist === persist &&
      processed.cancelCurrentUserQuery === cancelCurrentUserQuery &&
      areDeepEqual(processed.user, userState)
    ) {
      return
    }
    const committedProfile: ProcessedProfileCommit = {
      revision,
      user: userState,
      persist,
      cancelCurrentUserQuery,
    }
    processedProfileCommitRef.current = committedProfile

    if (cancelCurrentUserQuery) {
      profileRequestRevisionRef.current += 1
      // Retire only the exact current-profile request after the new profile
      // revision commits. TanStack cancellation prevents a late queryFn result
      // from entering the cache even when the underlying transport ignores its
      // AbortSignal; descendant and sibling queries remain in flight.
      void queryClient
        .cancelQueries({ queryKey: currentUserQueryKey, exact: true })
        .catch(() => undefined)
      void queryClient
        .cancelQueries({
          queryKey: [...CURRENT_USER_BOOTSTRAP_QUERY_KEY, bootstrapQueryScope],
        })
        .catch(() => undefined)
    }

    if (persist && userState !== null) acceptBrowserSessionGeneration()
    const owner = getConfirmedUserId({ user: userState, loading: false })
    const cacheOwnerWillChange = getQueryCacheIdentity() !== owner
    if (previousUser?.id !== userState?.id) {
      if (previousUser !== null) profileEpochRef.current += 1
      // When the owner changes, identity publication clears all registered
      // clients. For placeholder-only changes, clear this client before the
      // new current-user snapshot is published below.
      if (!cacheOwnerWillChange) clearQueryClient(queryClient)
    }
    publishCommittedCacheOwner(owner)
    if (persist) {
      const key = sessionSigningKeyRef.current
      const ownsPersistSession = captureSessionEpoch()
      persistUserToCacheAsync(
        userState,
        key,
        () =>
          mountedRef.current === true &&
          processedProfileCommitRef.current === committedProfile &&
          sessionSigningKeyRef.current === key &&
          ownsPersistSession()
      )
    }
  }, [bootstrapQueryScope, committedUserState, profileSyncState, queryClient, sessionSigningKeyRef])

  useEffect(() => {
    // LHCI auth mock. scripts/run-lhci.mjs builds with
    // VITE_LHCI=true and needs authenticated routes (/dashboard, /news,
    // /events, /schedule, /activity, /map) to render their real content
    // for Lighthouse a11y/perf scoring. Skip the /users/me API call and
    // populate the store with a synthetic user so _auth.tsx beforeLoad
    // sees isAuth=true. Tree-shakes in prod (CI builds without the flag).
    if (import.meta.env.VITE_LHCI === "true") {
      if (
        !isLhciSignedOutPath(window.location?.pathname ?? "/") &&
        userStateRef.current?.id !== "lhci-mock-user"
      ) {
        setUser(buildLhciMockUser())
      }
      setBootstrapPending(false)
      setInitializing(false)
      return
    }

    // Safari private browsing throws SecurityError on localStorage access.
    // Every other localStorage call in this file is wrapped — this was a missed spot.
    const hasCache = readProfileCachePresence()
    // The attempted marker is deliberately checked before the cold-start
    // predicate. It is synchronous and therefore remains authoritative while
    // the render-synchronized `initializingRef` reflects the current state.
    // This prevents a dependency-only rerender from cancelling/restarting an
    // in-flight query.
    if (autoFetchAttemptedRef.current) {
      const activity = profileBootstrapActivityRef.current
      if (!activity) return
      // StrictMode and effect dependency changes may replay setup while the
      // original bootstrap promise is still active. Restore only its lease.
      activity.resume()
      return () => activity.suspend()
    }
    if (
      shouldBeginAutoFetch({
        userState: userStateRef.current,
        hasCache,
        initializing: initializingRef.current,
        attempted: autoFetchAttemptedRef.current,
      })
    ) {
      setInitializing(true)
    }
    // Mark every fetch invocation, including the cold-start path that enters
    // while `initializing` is already true.  Without this assignment that
    // path remains indistinguishable from an unattempted fetch and a later
    // dependency-only rerender can issue a second `/users/me` request.
    autoFetchAttemptedRef.current = true
    const activity = startProfileBootstrap(queryClient)
    profileBootstrapActivityRef.current = activity
    // QueryClient.cancelQueries is the sole cancellation
    // mechanism: it fires the internal AbortSignal attached to the queryFn,
    // which the factory's queryFn → fetchCurrentUser → axios respects via the
    // standard `signal` config. Keep it after the duplicate guard so an
    // effect re-entry cannot cancel the request it is intentionally skipping;
    // explicit logout still cancels through clearProfile.
    // .
    queryClient.cancelQueries({ queryKey: currentUserQueryKey, exact: true }).catch(() => undefined)
    queryClient
      .cancelQueries({
        queryKey: [...CURRENT_USER_BOOTSTRAP_QUERY_KEY, bootstrapQueryScope],
      })
      .catch(() => undefined)
    const epoch = profileEpochRef.current
    const requestRevision = profileRequestRevisionRef.current
    let bootstrapQueryKey: readonly unknown[] | undefined
    let generation = getBrowserSessionGeneration()
    const ownsLocalProfile = () =>
      mountedRef.current === true &&
      profileEpochRef.current === epoch &&
      profileRequestRevisionRef.current === requestRevision
    const ownsProfile = () => ownsLocalProfile() && generation === getBrowserSessionGeneration()
    ;(async () => {
      try {
        // Confirmed owners share the canonical users/me cache with route loaders.
        // A cold bootstrap has no committed owner yet, so fetch to an ephemeral,
        // non-persisted key and publish users/me only from the committed effect.
        const currentUserOptions = currentUserQueryOptions()
        const currentIdentity = getConfirmedUserId({
          user: userStateRef.current,
          loading: false,
        })
        const expectedOwner = currentIdentity ?? getQueryCacheIdentity()
        const cachedProfile = queryClient.getQueryData<UserState>(currentUserQueryKey)
        if (
          cachedProfile !== undefined &&
          cachedProfile !== null &&
          expectedOwner !== String(cachedProfile.id)
        ) {
          queryClient.removeQueries({
            queryKey: currentUserQueryKey,
            exact: true,
          })
        }
        const fetchOwnedProfile = async (signal: AbortSignal): Promise<User> => {
          const fetched = await fetchCurrentUser({ signal })
          const latestIdentity = getConfirmedUserId({
            user: userStateRef.current,
            loading: false,
          })
          const latestOwner = latestIdentity ?? getQueryCacheIdentity()
          if (!ownsProfile() || (latestOwner !== null && latestOwner !== fetched.id)) {
            throw new CancelledError({ revert: true })
          }
          return fetched
        }
        let profile: User
        if (expectedOwner === null) {
          // A provider remount may reuse its useId at the same tree position;
          // the request token keeps an old finally from removing a new fetch.
          const requestBootstrapKey = [
            ...CURRENT_USER_BOOTSTRAP_QUERY_KEY,
            bootstrapQueryScope,
            crypto.randomUUID(),
            epoch,
            requestRevision,
          ] as const
          bootstrapQueryKey = requestBootstrapKey
          profile = await queryClient.fetchQuery({
            ...currentUserOptions,
            queryKey: requestBootstrapKey,
            staleTime: 0,
            retry: false,
            meta: { persist: false },
            queryFn: ({ signal }) => fetchOwnedProfile(signal),
          })
        } else {
          profile = await queryClient.fetchQuery({
            ...currentUserOptions,
            retry: false,
            queryFn: ({ signal }) => fetchOwnedProfile(signal),
          })
        }
        // An unmounted provider must not start the signing-key request or
        // apply a profile: that work would outlive its owner.
        const resolvedIdentity = getConfirmedUserId({
          user: userStateRef.current,
          loading: false,
        })
        const resolvedCacheOwner = getQueryCacheIdentity()
        if (
          !ownsProfile() ||
          (resolvedIdentity !== null && resolvedIdentity !== profile.id) ||
          (resolvedCacheOwner !== null && resolvedCacheOwner !== profile.id)
        ) {
          return
        }
        let acquiredKey: string | null = null
        try {
          acquiredKey = await ensureSessionSigningKey()
        } catch (_error) {
          // Drop `!controller.signal.aborted` guard (the
          // controller was retired). ensureSessionSigningKey is its own
          // request not bound to the bridged fetchQuery's signal, so a
          // cancellation upstream doesn't propagate here anyway.
          if (import.meta.env.DEV) {
            logWarning("Failed to obtain session signing key", {
              error: _error,
            })
          }
        }
        // Only this owned key acquisition may establish a new browser generation.
        // A cached key from A must never bless a remote B transition.
        if (
          ownsLocalProfile() &&
          acquiredKey &&
          acquiredKey === sessionSigningKeyRef.current &&
          isCurrentSigningSession?.()
        ) {
          generation = getBrowserSessionGeneration()
        }
        const latestIdentity = getConfirmedUserId({
          user: userStateRef.current,
          loading: false,
        })
        if (!ownsProfile() || (latestIdentity !== null && latestIdentity !== profile.id)) return
        if (!areDeepEqual(userStateRef.current, profile)) {
          setUser(profile as User)
        }
      } catch (error) {
        // Replace `controller.signal.aborted` check with
        // axios's `isCancel`. queryClient.cancelQueries triggers the
        // internal signal → axios CanceledError (code "ERR_CANCELED") →
        // isCancel returns true. Silent skip preserves the previous
        // behaviour where a cancelled fetch did not log "Failed to fetch
        // current user" noise on logout / auto-fetch effect re-runs.
        if (isCancel(error) || isCancelledError(error) || !ownsProfile()) return null
        if (isAxiosError(error) && error.response?.status === 401) {
          handleUnauthorized()
          return
        }
        const apiError = extractApiError(error)
        logError("Failed to fetch current user", {
          message: apiError.message,
          status: apiError.status,
          details: apiError.details,
          traceId: apiError.traceId,
        })
      } finally {
        // Controller-tracked finally collapsed to
        // unconditional setInitializing(false). React's batching makes
        // back-to-back calls idempotent; if a cancellation fired upstream
        // the loading flag was already going to be reset by the next
        // auto-fetch effect run.
        activity.finish()
        profileBootstrapActivityRef.current = null
        if (bootstrapQueryKey) {
          queryClient.removeQueries({
            queryKey: bootstrapQueryKey,
            exact: true,
          })
        }
        setBootstrapPending(false)
        setInitializing(false)
      }
    })()
    // Drop this provider's lease on unmount, including a paused offline fetch.
    return () => activity.suspend()
    // `queryClient` added to deps because the bridged
    // auto-fetch now calls queryClient.cancelQueries + queryClient.fetchQuery.
    // The reference is stable via useQueryClient (Provider-level memoised),
    // so adding it does not re-fire the effect on every render.
  }, [
    bootstrapQueryScope,
    ensureSessionSigningKey,
    handleUnauthorized,
    setUser,
    queryClient,
    isCurrentSigningSession,
    sessionSigningKeyRef,
  ])

  return {
    user: userState,
    committedUser: committedUserState,
    setUser,
    bootstrapPending,
    loading: resolveAuthLoading(initializing, authOperation),
    pendingMfa: pendingMfaState,
    updatePendingMfa,
    handleUnauthorized,
    authOperation,
    setAuthOperation,
  }
}
