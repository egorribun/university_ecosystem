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
import { pushConsentStorage, pushOwnerStorage, pushSubStorage } from "@/utils/storage"

/** A sign-out waits no longer than this for the push code, or for its stand-in. */
const SIGN_OUT_PUSH_TIMEOUT_MS = 3_000

/** Sign-outs begun in this tab: a sign-in sync still waiting for the code gives way. */
let signOuts = 0

const loadPushCode = () => import("./subscribe")

/** Resolves `null` when `work` takes longer than a sign-out may wait. */
async function withinSignOutBound<T>(work: Promise<T>): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), SIGN_OUT_PUSH_TIMEOUT_MS)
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
  return (await registration?.pushManager.getSubscription()) ?? null
}

/**
 * The sign-out of the push code, for when it cannot be loaded: detaches the
 * endpoint on the server, and revokes it in the browser only if that fails.
 */
async function releaseWithoutPushCode(): Promise<void> {
  pushConsentStorage.remove()
  pushSubStorage.remove()
  const subscription = await currentSubscription()
  if (!subscription) return
  try {
    await api.post("/push/unsubscribe", { endpoint: subscription.endpoint })
  } catch {
    logWarning("Failed to release push subscription binding")
    pushOwnerStorage.remove()
    await subscription.unsubscribe()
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
  pushOwnerStorage.remove()
  pushConsentStorage.remove()
  await (await currentSubscription())?.unsubscribe()
}

/**
 * Re-binds this browser's push subscription to the account that signed in. Never
 * awaited: the account is confirmed only after the sign-in operation is done.
 */
export function syncPushAfterSignIn(userId: string): void {
  const signOutsBefore = signOuts
  loadPushCode()
    .then(
      async (push) => {
        if (signOuts !== signOutsBefore) return
        await push.syncPushForConfirmedIdentity({ expectedUserId: userId })
      },
      async (error: unknown) => {
        logWarning("Push code could not be loaded after sign-in", error)
        await dropForeignPush(userId)
      }
    )
    .catch((error: unknown) => {
      logWarning("Push sync after authentication failed", error)
    })
}

/**
 * Detaches this browser from the account while the session is still valid
 * (ADR-041): await it before the session ends. Each step is bounded, and it
 * rejects only as the browser's own push calls do.
 */
export async function releasePushOnSignOut(): Promise<void> {
  signOuts += 1
  const push = await withinSignOutBound(loadPushCode()).catch(() => null)
  if (push) {
    if (push.hasPushConsent()) push.setPushConsent(false)
    await push.releasePushServerBinding()
    return
  }
  logWarning("Push code could not be loaded for sign-out")
  await withinSignOutBound(releaseWithoutPushCode())
}
