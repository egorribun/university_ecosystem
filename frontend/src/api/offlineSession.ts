import { discardSessionRecords } from "@/sw/offline"
import { currentReplaySessionNonce } from "@/sw/replayCredentialResponder"

/** The verified session that queued records are bound to, or null when unverified. */
export const captureOfflineSession = currentReplaySessionNonce

/** Bounded so an unavailable or busy queue never delays sign-out. */
const DISCARD_TIMEOUT_MS = 3_000

/**
 * Removes what an ending session left in the offline queue so it is never sent later.
 * Gives up after a bounded wait, and a failure never blocks sign-out.
 */
export async function discardOfflineSession(sessionNonce: string): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      discardSessionRecords(sessionNonce),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, DISCARD_TIMEOUT_MS)
      }),
    ])
  } catch {
    // Records left behind are bound to the ended session: replay holds them and lets them expire.
  } finally {
    clearTimeout(timer)
  }
}
