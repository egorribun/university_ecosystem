import * as v from "valibot"

/** Non-secret origin-wide generation. It never bootstraps an identity: a live
 * server-issued in-memory key must independently match before private cache use. */
const GENERATION_KEY = "ecosystem.session.generation.v1"
const Generation = v.object({
  nonce: v.pipe(v.string(), v.minLength(1), v.maxLength(128)),
  hash: v.nullable(v.pipe(v.string(), v.minLength(1), v.maxLength(128))),
})
type GenerationValue = v.InferOutput<typeof Generation>
type GenerationSnapshot =
  | { status: "present"; value: GenerationValue }
  | { status: "absent" }
  | { status: "invalid" }
  | { status: "unavailable" }

export type BrowserSessionTransitionOperation = "login" | "logout" | "unauthenticated-mfa"
export type BrowserSessionTransitionStatus = "verified" | "online-only" | "denied"
export type BrowserSessionTransition = {
  status: BrowserSessionTransitionStatus
  isCurrent: () => boolean
  /**
   * The transition is still the latest one in this tab and its generation
   * marker is gone with nothing written since: site data was cleared, as a
   * confirmed logout response's `Clear-Site-Data` does.
   */
  isCleared: () => boolean
  /**
   * The server answered this sign-in with a brand-new session. A tab latched by
   * a failed rotation is released only here: for the latest login or
   * unauthenticated MFA in this tab, under its epoch, while the fresh marker
   * it wrote is still intact. True if it released the latch.
   */
  confirmSignIn: () => boolean
}

const refuseTransition = () => false
const DENIED_TRANSITION = Object.freeze<BrowserSessionTransition>({
  status: "denied",
  isCurrent: refuseTransition,
  isCleared: refuseTransition,
  confirmSignIn: refuseTransition,
})

let epoch = 0
let latestTransitionAttempt = 0
const sessionIdentityListeners = new Set<() => void>()
let sessionIdentityNotificationQueued = false

const scheduleSessionIdentityNotification = () => {
  if (sessionIdentityNotificationQueued || sessionIdentityListeners.size === 0) return
  sessionIdentityNotificationQueued = true
  queueMicrotask(() => {
    sessionIdentityNotificationQueued = false
    for (const listener of sessionIdentityListeners) listener()
  })
}

/** Subscribe to same-tab transitions and browser storage changes. */
export const subscribeSessionIdentity = (listener: () => void) => {
  sessionIdentityListeners.add(listener)
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === GENERATION_KEY) scheduleSessionIdentityNotification()
  }
  if (typeof window !== "undefined") window.addEventListener("storage", onStorage)
  return () => {
    sessionIdentityListeners.delete(listener)
    if (typeof window !== "undefined") window.removeEventListener("storage", onStorage)
  }
}
// A failed localStorage write must not erase an already observed cross-tab mismatch.
let failedRotationGeneration: string | null | undefined
let failedRotationWasStale = false
let failedRotationSnapshot: GenerationSnapshot | undefined
// A latched tab's sign-in: the transition attempt and the fresh marker it
// wrote. The latch stays until the server confirms that sign-in.
let signInRecovery: { attempt: number; nonce: string } | null = null

const readGenerationSnapshot = (): GenerationSnapshot => {
  try {
    // A runtime without storage (`localStorage` null or undefined) throws on
    // this read, and the catch below reports it as "unavailable".
    const raw = globalThis.localStorage.getItem(GENERATION_KEY)
    if (raw === null) return { status: "absent" }
    let decoded: unknown
    try {
      decoded = JSON.parse(raw)
    } catch {
      return { status: "invalid" }
    }
    const parsed = v.safeParse(Generation, decoded)
    return parsed.success ? { status: "present", value: parsed.output } : { status: "invalid" }
  } catch {
    return { status: "unavailable" }
  }
}

const readGeneration = () => {
  const snapshot = readGenerationSnapshot()
  return snapshot.status === "present" ? snapshot.value : null
}

const sameSnapshot = (left: GenerationSnapshot, right: GenerationSnapshot) => {
  if (left.status !== right.status) return false
  if (left.status === "present" && right.status === "present") {
    return left.value.nonce === right.value.nonce && left.value.hash === right.value.hash
  }
  return left.status === "absent" && right.status === "absent"
}

const clearFailedRotation = () => {
  failedRotationGeneration = undefined
  failedRotationWasStale = false
  failedRotationSnapshot = undefined
  signInRecovery = null
}

const rememberFailedRotation = (
  before: GenerationSnapshot,
  wasStaleBefore: boolean,
  after: GenerationSnapshot,
  previousBoundGeneration: string | null
) => {
  boundGeneration = null
  if (failedRotationGeneration !== undefined && failedRotationGeneration !== null) {
    failedRotationWasStale =
      failedRotationWasStale ||
      wasStaleBefore ||
      failedRotationSnapshot === undefined ||
      !sameSnapshot(after, failedRotationSnapshot)
    return
  }
  if (before.status === "present" || before.status === "absent") {
    failedRotationGeneration = before.status === "present" ? before.value.nonce : null
    failedRotationSnapshot = before
    failedRotationWasStale = wasStaleBefore || !sameSnapshot(after, before)
    return
  }
  if (failedRotationGeneration === undefined) {
    failedRotationGeneration = previousBoundGeneration
    failedRotationSnapshot = before
    failedRotationWasStale = true
  } else {
    // The preceding snapshot check already latched this null marker as stale.
    failedRotationWasStale = true
  }
}
export const getBrowserSessionGeneration = () => readGeneration()?.nonce ?? null
let boundGeneration = getBrowserSessionGeneration()
const isStaleBrowserSessionBindingAt = (snapshot: GenerationSnapshot) => {
  if (failedRotationGeneration !== undefined) {
    // A failed write cannot regain ownership by observing a mismatch and then returning to the old snapshot.
    if (
      failedRotationWasStale ||
      failedRotationSnapshot === undefined ||
      !sameSnapshot(snapshot, failedRotationSnapshot)
    ) {
      failedRotationWasStale = true
      return true
    }
    return false
  }
  if (snapshot.status !== "present") return false
  return snapshot.value.nonce !== boundGeneration
}
const isCurrentBrowserSessionAt = (snapshot: GenerationSnapshot) => {
  if (
    (failedRotationGeneration !== undefined && isStaleBrowserSessionBindingAt(snapshot)) ||
    snapshot.status === "invalid" ||
    snapshot.status === "unavailable" ||
    failedRotationWasStale
  ) {
    return false
  }
  if (failedRotationGeneration !== undefined && failedRotationGeneration !== null) return false
  // A present snapshot after a null marker was rejected by the full-snapshot check above.
  const currentGeneration = snapshot.status === "present" ? snapshot.value.nonce : null
  return boundGeneration === currentGeneration
}
export const isCurrentBrowserSession = () => isCurrentBrowserSessionAt(readGenerationSnapshot())
/** Stable primitive snapshot for React's external-store identity boundary. */
export const getSessionIdentitySnapshot = () => {
  const snapshot = readGenerationSnapshot()
  const generation = snapshot.status === "present" ? snapshot.value.nonce : null
  return JSON.stringify([epoch, generation, isCurrentBrowserSessionAt(snapshot)])
}

/** Server rendering has no external-store assertion about a browser binding. */
export const getServerSessionIdentitySnapshot = () => "[0,null,null]"

export const hasStaleBrowserSessionBinding = () =>
  isStaleBrowserSessionBindingAt(readGenerationSnapshot())
export const hasFailedBrowserSessionRotation = () => failedRotationGeneration !== undefined
export const acceptBrowserSessionGeneration = () => {
  try {
    const snapshot = readGenerationSnapshot()
    if (failedRotationGeneration !== undefined || failedRotationWasStale) {
      isStaleBrowserSessionBindingAt(snapshot)
      boundGeneration = null
      return
    }
    if (snapshot.status === "invalid" || snapshot.status === "unavailable") {
      const previousBoundGeneration = boundGeneration
      boundGeneration = null
      if (previousBoundGeneration !== null) {
        failedRotationGeneration = previousBoundGeneration
        failedRotationWasStale = true
        failedRotationSnapshot = snapshot
      }
      return
    }
    boundGeneration = snapshot.status === "present" ? snapshot.value.nonce : null
    // Nothing to clear: failed-rotation state only exists under the latch above.
  } finally {
    scheduleSessionIdentityNotification()
  }
}
/**
 * Bind a tab that holds no account to a removed generation marker. A confirmed
 * logout's `Clear-Site-Data` removes the marker the tab was bound to, here or
 * in another tab; without this, the next login would be refused as a session
 * change until a reload. Only a confirmed absence is adopted: a present marker
 * stays a stale binding, and a failed-rotation latch is kept.
 */
export const adoptSignedOutBrowserSession = () => {
  if (failedRotationGeneration !== undefined) return
  if (readGenerationSnapshot().status !== "absent") return
  boundGeneration = null
  scheduleSessionIdentityNotification()
}
export const matchesBrowserSession = (hash: string, nonce: string) => {
  const current = readGeneration()
  return current?.hash === hash && current.nonce === nonce
}
export const getSessionEpoch = () => epoch
export const invalidateSessionEpoch = () => {
  epoch += 1
  scheduleSessionIdentityNotification()
}

/**
 * Begin an auth transition using a full storage snapshot as its ownership
 * receipt. Login may take over a stale but readable generation only after a
 * fresh nonce is written and read back exactly. Logout and unauthenticated MFA
 * require ownership before they may rotate. A failed write can continue online
 * only when the exact previously owned snapshot (or confirmed absence) remains.
 *
 * A failed-rotation latch survives every transition. A latched tab that shows
 * no account (`signedOut`) may also sign in over a removed marker, and its MFA
 * may continue on that sign-in's marker, but only `confirmSignIn` releases the
 * latch. A latched logout writes nothing.
 */
export const beginBrowserSessionTransition = (
  operation: BrowserSessionTransitionOperation,
  { signedOut = false }: { signedOut?: boolean } = {}
): BrowserSessionTransition => {
  const attempt = ++latestTransitionAttempt
  const before = readGenerationSnapshot()
  const staleBefore = isStaleBrowserSessionBindingAt(before)
  if (before.status === "invalid" || before.status === "unavailable") return DENIED_TRANSITION
  const latched = failedRotationGeneration !== undefined
  const recovery = signInRecovery

  const generationBefore = before.status === "present" ? before.value.nonce : null
  const previousBoundGeneration = boundGeneration
  const absentWasOwned =
    before.status === "absent" &&
    boundGeneration === null &&
    !staleBefore &&
    (failedRotationGeneration === undefined ||
      (failedRotationGeneration === null &&
        !failedRotationWasStale &&
        failedRotationSnapshot?.status === "absent" &&
        sameSnapshot(before, failedRotationSnapshot)))
  const presentWasOwned =
    before.status === "present" &&
    !staleBefore &&
    ((failedRotationGeneration === undefined && boundGeneration === generationBefore) ||
      (failedRotationGeneration === generationBefore &&
        !failedRotationWasStale &&
        failedRotationSnapshot?.status === "present" &&
        sameSnapshot(before, failedRotationSnapshot)))
  const mayTakeOverStaleLogin = operation === "login" && before.status === "present" && staleBefore
  // A sign-out's Clear-Site-Data leaves a latched tab no marker to own.
  const mayRecoverSignedOutLogin =
    operation === "login" && signedOut && latched && before.status === "absent"
  // Only the transition right after the latched sign-in, on its untouched marker.
  const continuesSignInRecovery =
    operation === "unauthenticated-mfa" &&
    recovery !== null &&
    recovery.attempt === attempt - 1 &&
    before.status === "present" &&
    before.value.nonce === recovery.nonce &&
    before.value.hash === null
  const mayBegin =
    before.status === "absent"
      ? absentWasOwned || mayRecoverSignedOutLogin
      : presentWasOwned || mayTakeOverStaleLogin || continuesSignInRecovery

  if (!mayBegin) return DENIED_TRANSITION

  let requestedNonce: string
  try {
    requestedNonce = crypto.randomUUID()
  } catch {
    return DENIED_TRANSITION
  }

  invalidateSessionEpoch()
  const transitionEpoch = epoch
  // A latched sign-out continues as if its write had failed: online only, on
  // the exact snapshot it owns, so that it cannot release the latch.
  const writesMarker = !(latched && operation === "logout")
  let writeFailed = !writesMarker
  if (writesMarker) {
    try {
      const storage = globalThis.localStorage
      // Missing storage throws on this write and is caught like a blocked one.
      storage.setItem(GENERATION_KEY, JSON.stringify({ nonce: requestedNonce, hash: null }))
    } catch {
      writeFailed = true
    }
  }

  const after = readGenerationSnapshot()
  const verified =
    after.status === "present" && after.value.nonce === requestedNonce && after.value.hash === null

  if (verified && latched) {
    // A sign-in may begin on its fresh marker, but its server's answer decides.
    signInRecovery = { attempt, nonce: requestedNonce }
  } else if (verified) {
    boundGeneration = requestedNonce
    clearFailedRotation()
  } else {
    rememberFailedRotation(before, staleBefore, after, previousBoundGeneration)
  }

  const canContinueOnlineOnly =
    writeFailed && sameSnapshot(before, after) && (presentWasOwned || absentWasOwned)
  const status: BrowserSessionTransitionStatus = verified
    ? "verified"
    : canContinueOnlineOnly
      ? "online-only"
      : "denied"

  const isCurrent = () => {
    if (status === "denied" || latestTransitionAttempt !== attempt || epoch !== transitionEpoch)
      return false
    const current = readGenerationSnapshot()
    if (signInRecovery?.attempt === attempt) {
      // The latch still holds: only this sign-in's own marker, nothing since.
      return (
        current.status === "present" &&
        current.value.nonce === requestedNonce &&
        current.value.hash === null
      )
    }
    if (isStaleBrowserSessionBindingAt(current)) return false
    if (status === "verified") {
      return (
        current.status === "present" &&
        current.value.nonce === requestedNonce &&
        current.value.hash === null &&
        boundGeneration === requestedNonce &&
        failedRotationGeneration === undefined
      )
    }
    // The current snapshot check above and owned-snapshot checks below validate this receipt.
    if (before.status === "present") {
      return (
        failedRotationGeneration === before.value.nonce &&
        failedRotationSnapshot?.status === "present" &&
        sameSnapshot(failedRotationSnapshot, before) &&
        !failedRotationWasStale &&
        !isStaleBrowserSessionBindingAt(before)
      )
    }
    return (
      before.status === "absent" &&
      failedRotationGeneration === null &&
      failedRotationSnapshot?.status === "absent" &&
      sameSnapshot(failedRotationSnapshot, before) &&
      !failedRotationWasStale &&
      !isStaleBrowserSessionBindingAt(before)
    )
  }

  // Clearing site data removes the marker without writing a successor's, so an
  // absent marker under an unchanged epoch is not a different account.
  const isCleared = () =>
    status !== "denied" &&
    latestTransitionAttempt === attempt &&
    epoch === transitionEpoch &&
    readGenerationSnapshot().status === "absent"

  const confirmSignIn = () => {
    if (signInRecovery?.attempt !== attempt || !isCurrent()) return false
    clearFailedRotation()
    boundGeneration = requestedNonce
    scheduleSessionIdentityNotification()
    return true
  }

  return { status, isCurrent, isCleared, confirmSignIn }
}

/**
 * Write a fresh generation marker. With `keepFailedRotation`, a marker that
 * lands leaves a failed-rotation latch in place: only a server-confirmed
 * sign-in (`confirmSignIn`) may release it.
 */
export const rotateBrowserSession = ({ keepFailedRotation = false } = {}) => {
  const before = readGenerationSnapshot()
  const previousBoundGeneration = boundGeneration
  const wasStaleBeforeRotation = isStaleBrowserSessionBindingAt(before)
  invalidateSessionEpoch()

  let nonce: string
  try {
    nonce = crypto.randomUUID()
  } catch {
    rememberFailedRotation(
      before,
      wasStaleBeforeRotation,
      readGenerationSnapshot(),
      previousBoundGeneration
    )
    return
  }

  try {
    const storage = globalThis.localStorage
    // Missing storage throws on this write and is caught like a blocked one.
    storage.setItem(GENERATION_KEY, JSON.stringify({ nonce, hash: null }))
  } catch {
    // A subsequent exact readback still decides whether the transition landed.
  }

  const after = readGenerationSnapshot()
  if (after.status === "present" && after.value.nonce === nonce && after.value.hash === null) {
    if (keepFailedRotation && failedRotationGeneration !== undefined) return
    boundGeneration = nonce
    clearFailedRotation()
    return
  }

  rememberFailedRotation(before, wasStaleBeforeRotation, after, previousBoundGeneration)
}
export const establishBrowserSession = (
  hash: string,
  expectedGeneration: string | null
): string | null => {
  try {
    if (failedRotationGeneration !== undefined || failedRotationWasStale) return null
    const current = readGeneration()
    if ((current?.nonce ?? null) !== expectedGeneration) return null
    const nonce =
      current?.hash === hash || current?.hash === null ? current.nonce : crypto.randomUUID()
    globalThis.localStorage.setItem(GENERATION_KEY, JSON.stringify({ nonce, hash }))
    const after = readGenerationSnapshot()
    if (after.status !== "present" || after.value.nonce !== nonce || after.value.hash !== hash) {
      return null
    }
    boundGeneration = nonce
    return nonce
  } catch {
    return null
  } finally {
    scheduleSessionIdentityNotification()
  }
}
export const captureSessionEpoch = (expected = epoch) => {
  const captured = epoch
  const generation = getBrowserSessionGeneration()
  return () =>
    expected === captured &&
    captured === epoch &&
    generation === getBrowserSessionGeneration() &&
    isCurrentBrowserSession()
}
