/**
 * Tracks the confirmed push recipient identity across auth store updates and
 * cross-tab session-generation rotations so consumers only react to push
 * events belonging to the currently signed-in account.
 */

import { getConfirmedUserId } from "@/stores/authIdentity"
import { useAuthStore } from "@/stores/useAuthStore"

type PushAuthSnapshot = Parameters<typeof getConfirmedUserId>[0]

export type PushIdentitySnapshot = { userId: string | null; revision: number }

const SESSION_GENERATION_STORAGE_KEY = "ecosystem.session.generation.v1"

let currentUserId: string | null = null
let currentIdentitySnapshot: PushIdentitySnapshot = { userId: null, revision: 0 }
let unsubscribeAuth: (() => void) | null = null
const identitySubscribers = new Set<() => void>()
let sessionStorageListener: ((event: StorageEvent) => void) | null = null

/**
 * Keep an already-confirmed identity through a transient loading state only
 * while the same real browser session and user id remain present. A new
 * identity is never trusted until getConfirmedUserId accepts the settled
 * store snapshot.
 */
export function resolvePushUserId(
  snapshot: PushAuthSnapshot,
  previousUserId: string | null
): string | null {
  const confirmedUserId = getConfirmedUserId(snapshot)
  if (confirmedUserId !== null) return confirmedUserId
  // A settled snapshot that was not confirmed above is not confirmed here either; only the
  // loading flag is lifted, so the user and the browser session must still vouch for the id.
  return getConfirmedUserId({ user: snapshot.user, loading: false }) === previousUserId
    ? previousUserId
    : null
}

const syncCurrentUserId = (notifySubscribers = false): string | null => {
  const nextUserId = resolvePushUserId(useAuthStore.getState(), currentUserId)
  if (nextUserId !== currentUserId) {
    currentUserId = nextUserId
    currentIdentitySnapshot = {
      userId: nextUserId,
      revision: currentIdentitySnapshot.revision + 1,
    }
    if (notifySubscribers) {
      for (const subscriber of [...identitySubscribers]) subscriber()
    }
  }
  return currentUserId
}

const ensureSessionGenerationTracking = (): void => {
  if (typeof window === "undefined" || sessionStorageListener !== null) return
  const listener = (event: StorageEvent) => {
    if (event.key !== SESSION_GENERATION_STORAGE_KEY && event.key !== null) return
    syncCurrentUserId(true)
  }
  sessionStorageListener = listener
  window.addEventListener("storage", listener)
}

const ensureIdentityTracking = (): void => {
  if (unsubscribeAuth === null) {
    syncCurrentUserId()
    unsubscribeAuth = useAuthStore.subscribe(() => {
      syncCurrentUserId(true)
    })
  }
  ensureSessionGenerationTracking()
}

/** Subscribe to confirmed identity transitions from auth state or another tab. */
export const subscribeToPushIdentity = (subscriber: () => void): (() => void) => {
  ensureIdentityTracking()
  identitySubscribers.add(subscriber)
  return () => {
    identitySubscribers.delete(subscriber)
  }
}

/** Read the current confirmed identity and its transition revision. */
export const getCurrentPushIdentitySnapshot = (): PushIdentitySnapshot => {
  ensureIdentityTracking()
  syncCurrentUserId()
  return currentIdentitySnapshot
}

/** Read the account currently permitted to receive service-worker messages. */
export const getCurrentPushUserId = (): string | null => getCurrentPushIdentitySnapshot().userId
