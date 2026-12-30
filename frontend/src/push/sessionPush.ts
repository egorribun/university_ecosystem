/**
 * Push at sign-in and at sign-out.
 *
 * The push code (`./subscribe`) is not part of the start bundle: it is fetched
 * when one of the two needs it. This module is part of it, so that both still
 * work when that fetch fails (offline, or the file is gone after a new release)
 * and push data is still dropped as ADR-041 says.
 */
import api from "@/api/client"
import { logWarning } from "@/app/logger"
import { waitForConfirmedUserId } from "@/stores/authIdentity"
import { prunePushTopicsStorage } from "@/utils/accountLocalData"
import { pushConsentStorage, pushOwnerStorage, pushSubStorage } from "@/utils/storage"

/** Neither a sign-in nor a sign-out waits longer than this for the push code. */
const PUSH_CODE_TIMEOUT_MS = 3_000

/** Sign-outs begun in this tab: a sign-in sync still waiting for the code gives way. */
let signOuts = 0

const loadPushCode = () => import("./subscribe")

/** Resolves `null` when `work` takes longer than that. */
async function withinBound<T>(work: Promise<T>): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), PUSH_CODE_TIMEOUT_MS)
  })
  try {
    return await Promise.race([work, late])
  } finally {
    clearTimeout(timer)
  }
}

async function currentSubscription() {
  if (!("serviceWorker" in navigator)) return null
  const registration = await navigator.serviceWorker.getRegistration()
  // iOS Safari outside the installed app has a worker but no push manager.
  return (await registration?.pushManager?.getSubscription()) ?? null
}

/**
 * The sign-out of the push code, for when it cannot be loaded: detaches the
 * endpoint on the server, and revokes it in the browser only if that fails.
 */
async function releaseWithoutPushCode(): Promise<void> {
  if (pushConsentStorage.get() === "granted") pushConsentStorage.remove()
  pushSubStorage.remove()
  const subscription = await currentSubscription()
  if (!subscription) return
  try {
    await api.post("/push/unsubscribe", { endpoint: subscription.endpoint })
  } catch {
    logWarning("Failed to release push subscription binding")
    if (await subscription.unsubscribe()) {
      pushOwnerStorage.remove()
    } else {
      logWarning("Failed to revoke push subscription in browser")
    }
  }
}

/**
 * Without the push code another account's subscription must still not stay here
 * (ADR-041), and this account's is registered again once the code is there.
 */
async function dropForeignPush(userId: string): Promise<void> {
  const owner = await waitForConfirmedUserId({ expectedUserId: userId })
  if (owner === null) return
  // The server may have dropped the endpoint when an earlier session ended.
  pushSubStorage.remove()
  const browserOwner = pushOwnerStorage.get()
  if (browserOwner === null || browserOwner === owner) return
  pushConsentStorage.remove()
  prunePushTopicsStorage(owner)
  const subscription = await currentSubscription()
  if (!subscription) {
    pushOwnerStorage.remove()
    return
  }
  if (await subscription.unsubscribe()) {
    pushOwnerStorage.remove()
  } else {
    logWarning("Failed to revoke push subscription in browser")
  }
}

function logFailedSync(error: unknown): void {
  logWarning("Push sync after authentication failed", error)
}

async function syncAfterSignIn(userId: string): Promise<void> {
  const signOutsBefore = signOuts
  const loading = loadPushCode()
  let push: Awaited<typeof loading> | null
  try {
    push = await withinBound(loading)
    if (push === null) {
      // Neither loaded nor failed: another account's push does not wait for it.
      await dropForeignPush(userId).catch(logFailedSync)
      push = await loading
    }
  } catch (error) {
    logWarning("Push code could not be loaded after sign-in", error)
    await dropForeignPush(userId)
    return
  }
  if (signOuts !== signOutsBefore) return
  await push.syncPushForConfirmedIdentity({ expectedUserId: userId })
}

/**
 * Re-binds this browser's push subscription to the account that signed in. Never
 * awaited: the account is confirmed only after the sign-in operation is done.
 */
export function syncPushAfterSignIn(userId: string): void {
  syncAfterSignIn(userId).catch(logFailedSync)
}

/**
 * Detaches this browser from the account while the session is still valid
 * (ADR-041): await it before the session ends. Each step is bounded, and it
 * rejects only as the browser's own push calls do.
 */
export async function releasePushOnSignOut(): Promise<void> {
  signOuts += 1
  const push = await withinBound(loadPushCode()).catch(() => null)
  if (push) {
    if (push.hasPushConsent()) push.setPushConsent(false)
    await push.releasePushServerBinding()
    return
  }
  logWarning("Push code could not be loaded for sign-out")
  await withinBound(releaseWithoutPushCode())
}
