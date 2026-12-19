/**
 * Bound for the browser's push registration, the step of an explicit opt-in that
 * waits on the browser vendor's push service (Google's for Chrome).
 *
 * Observed registration time: 3-6 s on a local stand, above 15 s on some hosted
 * runs and up to 35 s once; the live specs allow the whole save 60 s
 * (PUSH_SUBSCRIBE_SAVE_TIMEOUT_MS). One attempt waits 20 s: several times the
 * normal registration and past the 15 s hosted overrun, while a stuck switch
 * still turns into a visible state quickly. The retry joins a request that
 * outlived its attempt (see `subscribe.ts`), so a 35 s registration still ends
 * in success after two attempts, and two attempts bound the wait at 40 s,
 * inside the 60 s live-spec allowance.
 */
export const PUSH_SUBSCRIBE_TIMEOUT_MS = 20_000

/** What the opt-in UI shows while the browser registers with its push service. */
export type PushConnectStatus = "idle" | "connecting" | "retrying"

/** The browser's push registration did not finish within its bound. */
export class PushSubscribeTimeoutError extends Error {
  constructor() {
    super("The browser did not finish registering with its push service in time")
    this.name = "PushSubscribeTimeoutError"
  }
}

/** Opt-in to a bounded registration with one automatic retry. */
export type PushConnectOptions = {
  /** Bound for each of the two attempts. */
  timeoutMs: number
  /** Called when the first attempt timed out and the retry starts. */
  onRetry?: () => void
}
