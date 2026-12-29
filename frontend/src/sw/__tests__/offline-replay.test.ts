import {
  IDBDatabase as FakeIDBDatabase,
  IDBFactory,
  IDBObjectStore as FakeIDBObjectStore,
} from "fake-indexeddb"
import { openDB, type IDBPDatabase } from "idb"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import {
  addRecord,
  initOfflineQueue,
  processOfflineQueues,
  readPendingReports,
  readPendingNavigations,
  storePendingNavigation,
  storePendingReport,
  STORES,
} from "../offline"
import {
  OTHER_SESSION_RECORD_TTL_MS,
  REPLAY_LEASE_POLL_MS,
  REPLAY_LEASE_RENEW_MS,
  REPLAY_LEASE_TTL_MS,
  REPLAY_MAX_ATTEMPTS,
  REPLAY_REQUEST_TIMEOUT_MS,
} from "../replayPolicy"
import { warn } from "../logger"
import * as offline from "../offline"
import {
  claimReplayLease,
  releaseReplayLease,
  renewReplayLease,
  REPLAY_ACTIVE_ATTEMPT_KEY,
  REPLAY_LEASE_KEY,
  REPLAY_LEASE_STORE,
} from "../replayLease"
import {
  NOTIFICATION_INTERACTIONS_DB_NAME as REPLAY_DB_NAME,
  NOTIFICATION_INTERACTIONS_DB_VERSION as REPLAY_DB_VERSION,
} from "@/constants/notificationInteractionsDb"
import { reportRecord } from "@/tests/helpers/offlineQueue"

vi.mock("../logger", () => ({ warn: vi.fn(), error: vi.fn() }))

const NOW = 1_800_000_000_000
const SESSION = "session-A"
const CSRF = "csrf-token-A"
const LOCK_NAME = "ecosystem-offline-queue-replay"
const ORIGIN = window.location.origin

/** A controlled window that answers the replay-credential port with the given payload. */
function answeringWindow(answer: unknown = { csrfToken: CSRF, sessionNonce: SESSION }) {
  return {
    url: "http://localhost/",
    postMessage: vi.fn((_message: unknown, transfer: MessagePort[]) => {
      transfer[0]?.postMessage(answer)
    }),
  }
}

function stubWindows(windows: unknown[]) {
  vi.stubGlobal("clients", { matchAll: vi.fn().mockResolvedValue(windows) })
}

/** Mirrors the Web Locks request contract: callers of one name run strictly in sequence. */
function fakeLockManager() {
  const tails = new Map<string, Promise<unknown>>()
  return {
    request: vi.fn((name: string, _options: unknown, callback: () => unknown) => {
      const run = (tails.get(name) ?? Promise.resolve()).then(() => callback())
      tails.set(
        name,
        run.catch(() => undefined)
      )
      return run
    }),
  }
}

/** Loads a fresh module instance, which models a second worker with its own in-process chain. */
async function loadSecondWorker() {
  vi.resetModules()
  return import("../offline")
}

function okResponse(status = 204) {
  return new Response(null, { status })
}

function queuedRecord(overrides: Record<string, unknown> = {}) {
  return {
    url: "/api/v1/profile",
    method: "PATCH" as const,
    payload: { displayName: "Ada" },
    label: "m-1",
    idempotencyKey: "op-1",
    timestamp: 1,
    sessionNonce: SESSION,
    ...overrides,
  }
}

describe(": session-bound records replay under the window's CSRF proof", () => {
  beforeEach(async () => {
    vi.stubGlobal("indexedDB", new IDBFactory())
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(true)
    vi.spyOn(Date, "now").mockReturnValue(NOW)
    vi.spyOn(Math, "random").mockReturnValue(0.5)
    await initOfflineQueue()
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    Reflect.deleteProperty(navigator, "locks")
  })

  it("replays a bound record with the CSRF header, JSON body and idempotency key, then deletes it", async () => {
    stubWindows([answeringWindow()])
    await addRecord(STORES.REPORT, reportRecord(queuedRecord()))
    const fetchMock = vi.fn().mockResolvedValue(okResponse())
    vi.stubGlobal("fetch", fetchMock)

    await processOfflineQueues()

    expect(fetchMock).toHaveBeenCalledExactlyOnceWith(`${ORIGIN}/api/v1/profile`, {
      method: "PATCH",
      headers: {
        Accept: "application/json",
        "X-CSRF-Token": CSRF,
        "Content-Type": "application/json",
        "Idempotency-Key": "op-1",
      },
      body: JSON.stringify({ displayName: "Ada" }),
      redirect: "manual",
      signal: expect.any(AbortSignal),
    })
    expect(await readPendingReports()).toEqual([])
  })

  it("replays a bound report to its same-origin reportUrl and deletes it after a 2xx response", async () => {
    stubWindows([answeringWindow()])
    await storePendingReport({
      url: "http://localhost/page",
      reportUrl: "/api/v1/notifications/report",
      timestamp: 2,
      payload: { notificationId: "n1" },
      sessionNonce: SESSION,
    })
    const fetchMock = vi.fn().mockResolvedValue(okResponse(200))
    vi.stubGlobal("fetch", fetchMock)

    await processOfflineQueues()

    expect(fetchMock).toHaveBeenCalledExactlyOnceWith(
      `${ORIGIN}/api/v1/notifications/report`,
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({ "X-CSRF-Token": CSRF }),
        body: JSON.stringify({ notificationId: "n1" }),
      })
    )
    expect(await readPendingReports()).toEqual([])
  })

  it("sends GET and HEAD reports without a body, and omits the idempotency key when none was issued", async () => {
    stubWindows([answeringWindow()])
    await addRecord(STORES.REPORT, {
      url: "http://localhost/page",
      reportUrl: "/api/v1/report/get",
      timestamp: 1,
      payload: { stale: true },
      method: "GET",
      sessionNonce: SESSION,
    })
    await addRecord(STORES.REPORT, {
      url: "http://localhost/page",
      reportUrl: "/api/v1/report/put",
      timestamp: 2,
      payload: { read: true },
      method: "PUT",
      sessionNonce: SESSION,
    })
    const fetchMock = vi.fn().mockResolvedValue(okResponse(200))
    vi.stubGlobal("fetch", fetchMock)

    await processOfflineQueues()

    expect(fetchMock).toHaveBeenNthCalledWith(1, `${ORIGIN}/api/v1/report/get`, {
      method: "GET",
      headers: { Accept: "application/json", "X-CSRF-Token": CSRF },
      body: undefined,
      redirect: "manual",
      signal: expect.any(AbortSignal),
    })
    expect(fetchMock).toHaveBeenNthCalledWith(2, `${ORIGIN}/api/v1/report/put`, {
      method: "PUT",
      headers: {
        Accept: "application/json",
        "X-CSRF-Token": CSRF,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ read: true }),
      redirect: "manual",
      signal: expect.any(AbortSignal),
    })
    expect(await readPendingReports()).toEqual([])
  })

  it("sends HEAD reports and payload-free DELETE records without a body", async () => {
    stubWindows([answeringWindow()])
    await addRecord(STORES.REPORT, {
      url: "http://localhost/page",
      reportUrl: "/api/v1/report/head",
      timestamp: 1,
      payload: { probe: true },
      method: "HEAD",
      sessionNonce: SESSION,
    })
    await addRecord(
      STORES.REPORT,
      reportRecord(
        queuedRecord({
          url: "/api/v1/profile/avatar",
          method: "DELETE",
          payload: undefined,
          label: "m-delete",
          idempotencyKey: "op-delete",
        })
      )
    )
    const fetchMock = vi.fn().mockResolvedValue(okResponse(200))
    vi.stubGlobal("fetch", fetchMock)

    await processOfflineQueues()

    expect(fetchMock).toHaveBeenCalledWith(`${ORIGIN}/api/v1/report/head`, {
      method: "HEAD",
      headers: { Accept: "application/json", "X-CSRF-Token": CSRF },
      body: undefined,
      redirect: "manual",
      signal: expect.any(AbortSignal),
    })
    expect(fetchMock).toHaveBeenCalledWith(`${ORIGIN}/api/v1/profile/avatar`, {
      method: "DELETE",
      headers: {
        Accept: "application/json",
        "X-CSRF-Token": CSRF,
        "Idempotency-Key": "op-delete",
      },
      body: undefined,
      redirect: "manual",
      signal: expect.any(AbortSignal),
    })
    expect(await readPendingReports()).toEqual([])
  })

  it("never sends a bound record to another origin and dead-letters it", async () => {
    stubWindows([answeringWindow()])
    await addRecord(
      STORES.REPORT,
      reportRecord(queuedRecord({ url: "https://evil.example/collect", label: "m-x" }))
    )
    const fetchMock = vi.fn()
    vi.stubGlobal("fetch", fetchMock)

    await processOfflineQueues()

    expect(fetchMock).not.toHaveBeenCalled()
    expect(await readPendingReports()).toEqual([])
    expect(warn).toHaveBeenCalledWith(
      "Dead-lettered offline record",
      expect.objectContaining({ store: STORES.REPORT, reason: "cross-origin" })
    )
  })

  it("dead-letters a URL that cannot be parsed as an origin", async () => {
    stubWindows([answeringWindow()])
    await addRecord(
      STORES.REPORT,
      reportRecord(queuedRecord({ url: "http://[bad", label: "m-bad" }))
    )
    const fetchMock = vi.fn()
    vi.stubGlobal("fetch", fetchMock)

    await processOfflineQueues()

    expect(fetchMock).not.toHaveBeenCalled()
    expect(await readPendingReports()).toEqual([])
    expect(warn).toHaveBeenCalledWith(
      "Dead-lettered offline record",
      expect.objectContaining({ reason: "cross-origin" })
    )
  })

  it("dead-letters a payload that cannot be serialized without stalling the queue", async () => {
    stubWindows([answeringWindow()])
    await addRecord(
      STORES.REPORT,
      reportRecord(queuedRecord({ payload: { big: BigInt(1) }, label: "m-big" }))
    )
    const fetchMock = vi.fn()
    vi.stubGlobal("fetch", fetchMock)

    await processOfflineQueues()

    expect(fetchMock).not.toHaveBeenCalled()
    expect(await readPendingReports()).toEqual([])
    expect(warn).toHaveBeenCalledWith(
      "Dead-lettered offline record",
      expect.objectContaining({ reason: "unserializable" })
    )
  })

  it.each([400, 403, 404, 409, 410, 422])(
    "deletes a bound record rejected with HTTP %s and logs a dead-letter entry",
    async (status) => {
      stubWindows([answeringWindow()])
      await addRecord(STORES.REPORT, reportRecord(queuedRecord()))
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(okResponse(status)))

      await processOfflineQueues()

      expect(await readPendingReports()).toEqual([])
      expect(warn).toHaveBeenCalledWith(
        "Dead-lettered offline record",
        expect.objectContaining({ store: STORES.REPORT, reason: `status-${status}` })
      )
    }
  )

  it.each([408, 425, 429, 500, 503])(
    "keeps a bound record after retryable HTTP %s and defers its next attempt",
    async (status) => {
      stubWindows([answeringWindow()])
      await addRecord(STORES.REPORT, reportRecord(queuedRecord()))
      const fetchMock = vi.fn().mockResolvedValue(okResponse(status))
      vi.stubGlobal("fetch", fetchMock)

      await processOfflineQueues()

      expect(await readPendingReports()).toEqual([
        expect.objectContaining({ retryCount: 1, nextAttemptAt: NOW + 500 }),
      ])
      expect(warn).not.toHaveBeenCalled()

      await processOfflineQueues()
      expect(fetchMock).toHaveBeenCalledOnce()

      vi.mocked(Date.now).mockReturnValue(NOW + 500)
      await processOfflineQueues()
      expect(fetchMock).toHaveBeenCalledTimes(2)
    }
  )

  it("keeps a bound report after a server failure, counting its first retry from zero", async () => {
    stubWindows([answeringWindow()])
    await storePendingReport({
      url: "http://localhost/page",
      reportUrl: "/api/v1/notifications/report",
      timestamp: 1,
      payload: { notificationId: "n-retry" },
      sessionNonce: SESSION,
    })
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(okResponse(503)))

    await processOfflineQueues()

    expect(await readPendingReports()).toEqual([
      expect.objectContaining({ retryCount: 1, nextAttemptAt: NOW + 500 }),
    ])
  })

  it("keeps a bound record after a network failure and retries it later", async () => {
    stubWindows([answeringWindow()])
    await addRecord(STORES.REPORT, reportRecord(queuedRecord()))
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("Failed to fetch")))

    await processOfflineQueues()

    expect(await readPendingReports()).toEqual([
      expect.objectContaining({ retryCount: 1, nextAttemptAt: NOW + 500 }),
    ])
    expect(warn).not.toHaveBeenCalled()
  })

  it("aborts a hung replay after the request timeout and keeps the record for a retry", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    stubWindows([answeringWindow()])
    await addRecord(STORES.REPORT, reportRecord(queuedRecord()))
    const fetchMock = vi.fn(
      (_url: string, init: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () =>
            reject(new DOMException("aborted", "AbortError"))
          )
        })
    )
    vi.stubGlobal("fetch", fetchMock)

    const flush = processOfflineQueues()
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce())
    await vi.advanceTimersByTimeAsync(REPLAY_REQUEST_TIMEOUT_MS)
    await flush

    expect(await readPendingReports()).toEqual([
      expect.objectContaining({ retryCount: 1, nextAttemptAt: NOW + 500 }),
    ])
  })

  it("dead-letters a record whose failure repeats until the attempt budget is spent", async () => {
    stubWindows([answeringWindow()])
    await addRecord(
      STORES.REPORT,
      reportRecord({
        label: "m-exhausted",
        url: "/api/v1/profile",
        method: "PATCH",
        payload: {},
        idempotencyKey: "op-exhausted",
        timestamp: 1,
        retryCount: REPLAY_MAX_ATTEMPTS - 1,
        sessionNonce: SESSION,
      })
    )
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(okResponse(503)))

    await processOfflineQueues()

    expect(await readPendingReports()).toEqual([])
    expect(warn).toHaveBeenCalledWith(
      "Dead-lettered offline record",
      expect.objectContaining({ store: STORES.REPORT, reason: "retries-exhausted:status-503" })
    )
  })

  it("replays nothing when the answering window refuses or no window is controlled", async () => {
    await addRecord(STORES.REPORT, reportRecord(queuedRecord()))
    const fetchMock = vi.fn()
    vi.stubGlobal("fetch", fetchMock)

    stubWindows([answeringWindow(null)])
    await processOfflineQueues()
    stubWindows([])
    await processOfflineQueues()

    expect(fetchMock).not.toHaveBeenCalled()
    expect(await readPendingReports()).toEqual([expect.objectContaining({ label: "m-1" })])
  })

  it("never replays another session's record and drops it only after the retention limit", async () => {
    stubWindows([answeringWindow()])
    await addRecord(
      STORES.REPORT,
      reportRecord(queuedRecord({ label: "m-a", idempotencyKey: "op-a" }))
    )
    await addRecord(
      STORES.REPORT,
      reportRecord(
        queuedRecord({
          label: "m-b",
          idempotencyKey: "op-b",
          timestamp: NOW - 1_000,
          sessionNonce: "session-B",
        })
      )
    )
    await addRecord(
      STORES.REPORT,
      reportRecord(
        queuedRecord({
          label: "m-c",
          idempotencyKey: "op-c",
          timestamp: NOW - OTHER_SESSION_RECORD_TTL_MS,
          sessionNonce: "session-C",
        })
      )
    )
    const fetchMock = vi.fn().mockResolvedValue(okResponse())
    vi.stubGlobal("fetch", fetchMock)

    await processOfflineQueues()

    expect(fetchMock).toHaveBeenCalledOnce()
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({
      headers: expect.objectContaining({ "Idempotency-Key": "op-a" }),
    })
    expect(await readPendingReports()).toEqual([
      expect.objectContaining({ label: "m-b", sessionNonce: "session-B" }),
    ])
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      "Dropped expired offline record from another browser session",
      expect.objectContaining({ store: STORES.REPORT })
    )
  })

  it("holds navigation records without any network replay and expires only other sessions' entries", async () => {
    stubWindows([answeringWindow()])
    await storePendingNavigation({ url: "/target", timestamp: NOW, sessionNonce: SESSION })
    await storePendingNavigation({ url: "/old", timestamp: 1, sessionNonce: "session-old" })
    const fetchMock = vi.fn()
    vi.stubGlobal("fetch", fetchMock)

    await processOfflineQueues()

    expect(fetchMock).not.toHaveBeenCalled()
    expect(await readPendingNavigations()).toEqual([
      expect.objectContaining({ url: "/target", sessionNonce: SESSION }),
    ])
    expect(warn).toHaveBeenCalledWith(
      "Dropped expired offline record from another browser session",
      expect.objectContaining({ store: STORES.NAVIGATION })
    )
  })

  it("holds unbound records even when a live window answers the credential request", async () => {
    stubWindows([answeringWindow()])
    await addRecord(
      STORES.REPORT,
      reportRecord(queuedRecord({ sessionNonce: undefined, timestamp: NOW }))
    )
    await storePendingReport({
      url: "http://localhost/page",
      reportUrl: "/api/v1/report",
      timestamp: NOW,
      payload: {},
    })
    const fetchMock = vi.fn()
    vi.stubGlobal("fetch", fetchMock)

    await processOfflineQueues()

    expect(fetchMock).not.toHaveBeenCalled()
    expect(await readPendingReports()).toHaveLength(2)
  })

  it("drops an expired unbound record with an unbound warning and keeps the other-session warning distinct", async () => {
    stubWindows([answeringWindow()])
    await addRecord(
      STORES.REPORT,
      reportRecord(
        queuedRecord({
          label: "m-unbound-expired",
          idempotencyKey: "op-unbound-expired",
          sessionNonce: undefined,
          timestamp: NOW - OTHER_SESSION_RECORD_TTL_MS,
        })
      )
    )
    await addRecord(
      STORES.REPORT,
      reportRecord(
        queuedRecord({
          label: "m-other-expired",
          idempotencyKey: "op-other-expired",
          sessionNonce: "session-C",
          timestamp: NOW - OTHER_SESSION_RECORD_TTL_MS,
        })
      )
    )
    const fetchMock = vi.fn()
    vi.stubGlobal("fetch", fetchMock)

    await processOfflineQueues()

    expect(fetchMock).not.toHaveBeenCalled()
    expect(await readPendingReports()).toEqual([])
    expect(warn).toHaveBeenCalledTimes(2)
    expect(warn).toHaveBeenCalledWith(
      "Dropped expired unbound offline record",
      expect.objectContaining({ store: STORES.REPORT })
    )
    expect(warn).toHaveBeenCalledWith(
      "Dropped expired offline record from another browser session",
      expect.objectContaining({ store: STORES.REPORT })
    )
  })

  it("serializes replay across two workers through navigator.locks so a record is sent once", async () => {
    const locks = fakeLockManager()
    Object.defineProperty(navigator, "locks", { value: locks, configurable: true })
    stubWindows([answeringWindow()])
    const first = offline
    await first.addRecord(
      STORES.REPORT,
      reportRecord(queuedRecord({ label: "m-lock", idempotencyKey: "op-lock" }))
    )
    let inFlight = 0
    let maxInFlight = 0
    const fetchMock = vi.fn(async () => {
      inFlight += 1
      maxInFlight = Math.max(maxInFlight, inFlight)
      await new Promise((resolve) => setTimeout(resolve, 10))
      inFlight -= 1
      return okResponse()
    })
    vi.stubGlobal("fetch", fetchMock)
    const second = await loadSecondWorker()

    await Promise.all([first.processOfflineQueues(), second.processOfflineQueues()])

    expect(locks.request).toHaveBeenCalledWith(
      LOCK_NAME,
      { mode: "exclusive" },
      expect.any(Function)
    )
    expect(fetchMock).toHaveBeenCalledOnce()
    expect(maxInFlight).toBe(1)
    expect(await first.readPendingReports()).toEqual([])
  })

  it("replays under the in-process chain alone when Web Locks are unavailable", async () => {
    Object.defineProperty(navigator, "locks", { value: undefined, configurable: true })
    stubWindows([answeringWindow()])
    await addRecord(
      STORES.REPORT,
      reportRecord(queuedRecord({ label: "m-nolock", idempotencyKey: "op-nolock" }))
    )
    const fetchMock = vi.fn().mockResolvedValue(okResponse())
    vi.stubGlobal("fetch", fetchMock)

    await processOfflineQueues()

    expect(fetchMock).toHaveBeenCalledOnce()
    expect(await readPendingReports()).toEqual([])
  })
})

/** Promise gates advance only the selected worker boundary, never wall-clock sleeps. */
function replayGate<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

/** Both modules execute their own replay chain against the same real IndexedDB factory. */
async function noLockWorkers() {
  const first = await loadSecondWorker()
  const firstCredentials = await import("../replayCredentials")
  const second = await loadSecondWorker()
  const secondCredentials = await import("../replayCredentials")
  const proof = { csrfToken: CSRF, sessionNonce: SESSION }
  const firstProof = vi.spyOn(firstCredentials, "requestReplayCredentials").mockResolvedValue(proof)
  vi.spyOn(secondCredentials, "requestReplayCredentials").mockResolvedValue(proof)
  await first.initOfflineQueue()
  expect(first.processOfflineQueues).not.toBe(second.processOfflineQueues)
  return { first, second, firstProof, proof }
}

async function withLeaseConnections(
  run: (first: IDBPDatabase, second: IDBPDatabase) => Promise<void>
): Promise<void> {
  await initOfflineQueue()
  const first = await openDB(REPLAY_DB_NAME, REPLAY_DB_VERSION)
  const second = await openDB(REPLAY_DB_NAME, REPLAY_DB_VERSION)
  try {
    await run(first, second)
  } finally {
    first.close()
    second.close()
  }
}

describe(": IndexedDB lease takeover never revives a stale replay pass", () => {
  beforeEach(() => {
    vi.stubGlobal("indexedDB", new IDBFactory())
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(true)
    vi.spyOn(Date, "now").mockReturnValue(NOW)
    vi.spyOn(Math, "random").mockReturnValue(0.5)
    Object.defineProperty(navigator, "locks", { value: undefined, configurable: true })
    // A frozen worker cannot run heartbeat or request-deadline callbacks. Advance only
    // Date.now below; IndexedDB tasks and controlled promise continuations remain real.
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"],
    })
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    Reflect.deleteProperty(navigator, "locks")
  })

  it("does not resend a stale snapshot after a successor drains and releases", async () => {
    const { first, second, firstProof, proof } = await noLockWorkers()
    const paused = replayGate<void>()
    const resume = replayGate<typeof proof | null>()
    firstProof.mockResolvedValueOnce(proof).mockImplementationOnce(() => {
      paused.resolve(undefined)
      return resume.promise
    })
    await first.addRecord(
      STORES.REPORT,
      reportRecord(queuedRecord({ label: "m-stale-snapshot", idempotencyKey: "op-stale-snapshot" }))
    )
    const fetchMock = vi.fn().mockResolvedValue(okResponse())
    vi.stubGlobal("fetch", fetchMock)

    const firstPass = first.processOfflineQueues()
    try {
      await Promise.race([
        paused.promise,
        firstPass.then(() => {
          throw new Error("First replay settled before its per-record credential boundary")
        }),
      ])
      vi.mocked(Date.now).mockReturnValue(NOW + REPLAY_LEASE_TTL_MS + 1)
      await second.processOfflineQueues()
      const afterSecond = await first.readPendingReports()
      resume.resolve(proof)
      await firstPass

      expect(afterSecond).toEqual([])
      expect(fetchMock).toHaveBeenCalledOnce()
      expect(fetchMock).toHaveBeenCalledWith(
        `${ORIGIN}/api/v1/profile`,
        expect.objectContaining({
          headers: expect.objectContaining({ "Idempotency-Key": "op-stale-snapshot" }),
        })
      )
      expect(await first.readPendingReports()).toEqual([])
    } finally {
      resume.resolve(null)
      await firstPass
    }
  })

  it("does not resurrect a drained row after a stale request returns a retry", async () => {
    const { first, second } = await noLockWorkers()
    const entered = replayGate<void>()
    const response = replayGate<Response>()
    await first.addRecord(
      STORES.REPORT,
      reportRecord(queuedRecord({ label: "m-stale-retry", idempotencyKey: "op-stale-retry" }))
    )
    const observer = await openDB(REPLAY_DB_NAME, REPLAY_DB_VERSION)
    const [row] = await first.readPendingReports()
    const fetchMock = vi
      .fn()
      .mockImplementationOnce(() => {
        entered.resolve(undefined)
        return response.promise
      })
      .mockResolvedValue(okResponse())
    vi.stubGlobal("fetch", fetchMock)

    const firstPass = first.processOfflineQueues()
    let secondPass: Promise<void> | undefined
    try {
      await Promise.race([
        entered.promise,
        firstPass.then(() => {
          throw new Error("First replay settled before its controlled request boundary")
        }),
      ])
      vi.mocked(Date.now).mockReturnValue(NOW + REPLAY_LEASE_TTL_MS + 1)
      secondPass = second.processOfflineQueues()
      await vi.advanceTimersByTimeAsync(REPLAY_LEASE_POLL_MS * 8)
      expect(fetchMock).toHaveBeenCalledOnce()
      expect(await first.readPendingReports()).toEqual([row])

      // Model a page draining this row while the older network request remains pending.
      await observer.delete(STORES.REPORT, row.id)
      response.resolve(okResponse(500))
      await firstPass
      expect(await first.readPendingReports()).toEqual([])

      // The successor pass is still alive; after the attempt marker clears it rereads the row.
      await vi.advanceTimersByTimeAsync(REPLAY_LEASE_POLL_MS * 8)
      await secondPass

      expect(fetchMock).toHaveBeenCalledOnce()
      expect(await first.readPendingReports()).toEqual([])
    } finally {
      response.resolve(okResponse())
      await firstPass
      await vi.advanceTimersByTimeAsync(REPLAY_LEASE_POLL_MS * 8)
      await secondPass
      observer.close()
    }
  })

  it("stops renewing the lease once the pass has ended", async () => {
    const { first, firstProof, proof } = await noLockWorkers()
    firstProof.mockResolvedValue(proof)
    await first.addRecord(
      STORES.REPORT,
      reportRecord(queuedRecord({ label: "m-heartbeat", idempotencyKey: "op-heartbeat" }))
    )
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(okResponse()))

    await first.processOfflineQueues()

    expect(await first.readPendingReports()).toEqual([])
    expect(vi.getTimerCount()).toBe(0)
  })

  it("keeps a healthy renewed owner exclusive until that owner releases", async () => {
    await withLeaseConnections(async (first, second) => {
      expect(await claimReplayLease(first, "owner-a", NOW)).toBe(true)
      expect(await renewReplayLease(first, "owner-a", NOW + REPLAY_LEASE_TTL_MS - 1)).toBe(true)
      expect(await claimReplayLease(second, "owner-b", NOW + REPLAY_LEASE_TTL_MS)).toBe(false)
      await releaseReplayLease(first, "owner-a")
      expect(await claimReplayLease(second, "owner-b", NOW + REPLAY_LEASE_TTL_MS)).toBe(true)
    })
  })

  it("allows a new owner to claim an abandoned lease only after its expiry", async () => {
    await withLeaseConnections(async (first, second) => {
      expect(await claimReplayLease(first, "owner-a", NOW)).toBe(true)
      expect(await claimReplayLease(second, "owner-b", NOW + REPLAY_LEASE_TTL_MS - 1)).toBe(false)
      expect(await claimReplayLease(second, "owner-b", NOW + REPLAY_LEASE_TTL_MS)).toBe(true)
    })
  })

  it("does not let an old owner release the lease that another worker took over", async () => {
    await withLeaseConnections(async (first, second) => {
      expect(await claimReplayLease(first, "owner-a", NOW)).toBe(true)
      expect(await claimReplayLease(second, "owner-b", NOW + REPLAY_LEASE_TTL_MS)).toBe(true)
      await releaseReplayLease(first, "owner-a")
      expect(await claimReplayLease(first, "owner-c", NOW + REPLAY_LEASE_TTL_MS)).toBe(false)
      expect(await renewReplayLease(second, "owner-b", NOW + REPLAY_LEASE_TTL_MS + 1)).toBe(true)
      await releaseReplayLease(second, "owner-b")
      expect(await claimReplayLease(first, "owner-c", NOW + REPLAY_LEASE_TTL_MS + 1)).toBe(true)
    })
  })
})

/** Fresh worker modules keep production lease/queue code while controlling only external seams. */
async function fencedReplayWorker() {
  const worker = await loadSecondWorker()
  const credentials = await import("../replayCredentials")
  const lease = await import("../replayLease")
  const logger = await import("../logger")
  const messages = await import("../utils")
  const proof = { csrfToken: CSRF, sessionNonce: SESSION }
  const credentialsSpy = vi.spyOn(credentials, "requestReplayCredentials").mockResolvedValue(proof)
  const notices = vi.spyOn(messages, "broadcastMessage").mockResolvedValue(undefined)
  await worker.initOfflineQueue()
  return { worker, lease, logger, proof, credentialsSpy, notices }
}

describe(": replay mutations are fenced by the shared live lease", () => {
  beforeEach(() => {
    vi.stubGlobal("indexedDB", new IDBFactory())
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(true)
    vi.spyOn(Date, "now").mockReturnValue(NOW)
    vi.spyOn(Math, "random").mockReturnValue(0.5)
    Object.defineProperty(navigator, "locks", { value: undefined, configurable: true })
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"],
    })
  })

  afterEach(() => {
    // Restore spies while the fake clock is still installed. A test here spies on
    // window.setTimeout while it is faked, so restoring after useRealTimers() would put
    // the dead fake back as the global setTimeout and hang every later real-timer test.
    vi.restoreAllMocks()
    vi.useRealTimers()
    vi.unstubAllGlobals()
    Reflect.deleteProperty(navigator, "locks")
  })

  it.each(["missing", "expired-self", "foreign-live", "foreign-expired", "released-successor"])(
    "never acquires a %s lease through renewal",
    async (state) => {
      await withLeaseConnections(async (first, second) => {
        let now = NOW + REPLAY_LEASE_TTL_MS
        if (state !== "missing") {
          expect(await claimReplayLease(first, "owner-a", NOW)).toBe(true)
        }
        if (state.startsWith("foreign") || state === "released-successor") {
          expect(await claimReplayLease(second, "owner-b", now)).toBe(true)
          if (state === "foreign-expired") now += REPLAY_LEASE_TTL_MS
          if (state === "released-successor") await releaseReplayLease(second, "owner-b")
        }
        const before = await first.get(REPLAY_LEASE_STORE, REPLAY_LEASE_KEY)
        expect(await renewReplayLease(first, "owner-a", now)).toBe(false)
        expect(await first.get(REPLAY_LEASE_STORE, REPLAY_LEASE_KEY)).toEqual(before)
      })
    }
  )

  it("refuses renewal through a closed connection without changing its lease", async () => {
    await withLeaseConnections(async (first, second) => {
      expect(await claimReplayLease(first, "owner-a", NOW)).toBe(true)
      const before = await second.get(REPLAY_LEASE_STORE, REPLAY_LEASE_KEY)
      first.close()
      expect(await renewReplayLease(first, "owner-a", NOW)).toBe(false)
      expect(await second.get(REPLAY_LEASE_STORE, REPLAY_LEASE_KEY)).toEqual(before)
    })
  })

  it.each(["claim", "renew"] as const)(
    "samples the %s clock after the lease read rather than before its IDB wait",
    async (operation) => {
      await withLeaseConnections(async (first, second) => {
        expect(await claimReplayLease(first, "owner-a", NOW)).toBe(true)
        let clock = NOW
        const get = FakeIDBObjectStore.prototype.get
        const operationSpy = vi.spyOn(FakeIDBObjectStore.prototype, "get")
        operationSpy.mockImplementation(function (this: IDBObjectStore, key) {
          const request = get.call(this, key)
          if (this.name === REPLAY_LEASE_STORE) {
            request.addEventListener(
              "success",
              () => {
                clock = NOW + REPLAY_LEASE_TTL_MS
              },
              { once: true }
            )
          }
          return request
        })
        if (operation === "claim") {
          expect(await claimReplayLease(second, "owner-b", () => clock)).toBe(true)
          expect(await first.get(REPLAY_LEASE_STORE, REPLAY_LEASE_KEY)).toEqual({
            id: REPLAY_LEASE_KEY,
            owner: "owner-b",
            expiresAt: NOW + 2 * REPLAY_LEASE_TTL_MS,
          })
        } else {
          expect(await renewReplayLease(first, "owner-a", () => clock)).toBe(false)
          expect(await first.get(REPLAY_LEASE_STORE, REPLAY_LEASE_KEY)).toEqual({
            id: REPLAY_LEASE_KEY,
            owner: "owner-a",
            expiresAt: NOW + REPLAY_LEASE_TTL_MS,
          })
        }
      })
    }
  )

  it.each([true, false])(
    "shares one lease when native Web Locks are available to the first worker: %s",
    async (nativeFirst) => {
      const first = await fencedReplayWorker()
      const second = await fencedReplayWorker()
      const locks = fakeLockManager()
      Object.defineProperty(navigator, "locks", {
        value: nativeFirst ? locks : undefined,
        configurable: true,
      })
      await first.worker.addRecord(STORES.REPORT, reportRecord(queuedRecord()))
      const entered = replayGate<void>()
      const response = replayGate<Response>()
      const fetchMock = vi
        .fn()
        .mockImplementationOnce(() => {
          entered.resolve(undefined)
          return response.promise
        })
        .mockResolvedValue(okResponse())
      vi.stubGlobal("fetch", fetchMock)
      const firstPass = first.worker.processOfflineQueues()
      let secondPass: Promise<void> | undefined
      try {
        await Promise.race([
          entered.promise,
          firstPass.then(() => {
            throw new Error("First worker settled before sending its held request")
          }),
        ])
        const observer = await openDB(REPLAY_DB_NAME, REPLAY_DB_VERSION)
        try {
          expect(await observer.get(REPLAY_LEASE_STORE, REPLAY_LEASE_KEY)).toEqual({
            id: REPLAY_LEASE_KEY,
            owner: expect.any(String),
            expiresAt: NOW + REPLAY_LEASE_TTL_MS,
          })
        } finally {
          observer.close()
        }
        Object.defineProperty(navigator, "locks", {
          value: nativeFirst ? undefined : locks,
          configurable: true,
        })
        const acquisition = replayGate<boolean>()
        const claim = second.lease.claimReplayLease
        vi.spyOn(second.lease, "claimReplayLease").mockImplementation(async (...args) => {
          const result = await claim(...args)
          acquisition.resolve(result)
          return result
        })
        secondPass = second.worker.processOfflineQueues()
        expect(
          await Promise.race([acquisition.promise, secondPass.then(() => "bypassed-shared-lease")])
        ).toBe(false)
        expect(fetchMock).toHaveBeenCalledOnce()
        response.resolve(okResponse())
        await firstPass
        await vi.advanceTimersByTimeAsync(REPLAY_LEASE_POLL_MS)
        await secondPass
        expect(fetchMock).toHaveBeenCalledOnce()
        expect(locks.request).toHaveBeenCalledOnce()
        expect(await first.worker.readPendingReports()).toEqual([])
      } finally {
        response.resolve(okResponse())
        await firstPass
        await vi.advanceTimersByTimeAsync(REPLAY_LEASE_POLL_MS)
        await secondPass
      }
    }
  )

  it("does not revive a pass after a heartbeat observed ownership loss", async () => {
    const first = await fencedReplayWorker()
    const paused = replayGate<void>()
    const resume = replayGate<typeof first.proof | null>()
    first.credentialsSpy.mockResolvedValueOnce(first.proof).mockImplementationOnce(() => {
      paused.resolve(undefined)
      return resume.promise
    })
    await first.worker.addRecord(STORES.REPORT, reportRecord(queuedRecord()))
    const fetchMock = vi.fn().mockResolvedValue(okResponse())
    vi.stubGlobal("fetch", fetchMock)
    const pass = first.worker.processOfflineQueues()
    const observer = await openDB(REPLAY_DB_NAME, REPLAY_DB_VERSION)
    try {
      await paused.promise
      const lease = await observer.get(REPLAY_LEASE_STORE, REPLAY_LEASE_KEY)
      expect(lease).toBeDefined()
      await observer.delete(REPLAY_LEASE_STORE, REPLAY_LEASE_KEY)
      const failed = replayGate<boolean>()
      const renew = first.lease.renewReplayLease
      vi.spyOn(first.lease, "renewReplayLease").mockImplementation(async (...args) => {
        const result = await renew(...args)
        failed.resolve(result)
        return result
      })
      await vi.advanceTimersByTimeAsync(REPLAY_LEASE_RENEW_MS)
      expect(await failed.promise).toBe(false)
      await observer.put(REPLAY_LEASE_STORE, lease)
      resume.resolve(first.proof)
      await pass
      expect(fetchMock).not.toHaveBeenCalled()
      expect(await first.worker.readPendingReports()).toHaveLength(1)
    } finally {
      resume.resolve(null)
      await pass
      observer.close()
    }
  })

  it.each(["delivered", "rejected", "retry", "network", "exhausted"])(
    "does not apply a stale %s result or announce a false dead letter",
    async (outcome) => {
      const first = await fencedReplayWorker()
      const second = await fencedReplayWorker()
      await first.worker.addRecord(
        STORES.REPORT,
        reportRecord(
          queuedRecord({ retryCount: outcome === "exhausted" ? REPLAY_MAX_ATTEMPTS - 1 : 0 })
        )
      )
      const before = await first.worker.readPendingReports()
      const entered = replayGate<void>()
      const response = replayGate<Response>()
      const successorEntered = replayGate<void>()
      const successorResponse = replayGate<Response>()
      const fetchMock = vi
        .fn()
        .mockImplementationOnce(() => {
          entered.resolve(undefined)
          return response.promise
        })
        .mockImplementationOnce(() => {
          successorEntered.resolve(undefined)
          return successorResponse.promise
        })
      vi.stubGlobal("fetch", fetchMock)
      const pass = first.worker.processOfflineQueues()
      let successorPass: Promise<void> | undefined
      try {
        await Promise.race([
          entered.promise,
          pass.then(() => {
            throw new Error("First worker settled before its controlled fetch")
          }),
        ])
        vi.mocked(Date.now).mockReturnValue(NOW + REPLAY_LEASE_TTL_MS + 1)
        successorPass = second.worker.processOfflineQueues()
        await vi.advanceTimersByTimeAsync(REPLAY_LEASE_POLL_MS * 8)
        expect(fetchMock).toHaveBeenCalledOnce()
        expect(await first.worker.readPendingReports()).toEqual(before)
        if (outcome === "network") {
          response.resolve(Promise.reject(new TypeError("Controlled network failure")))
        } else {
          response.resolve(
            okResponse(outcome === "delivered" ? 204 : outcome === "rejected" ? 403 : 500)
          )
        }
        await pass
        expect(await first.worker.readPendingReports()).toEqual(before)
        expect(first.notices).not.toHaveBeenCalled()
        expect(first.logger.warn).not.toHaveBeenCalled()

        // The successor is the live trigger: it resumes after the matching attempt releases.
        await vi.advanceTimersByTimeAsync(REPLAY_LEASE_POLL_MS * 8)
        await successorEntered.promise
        expect(fetchMock).toHaveBeenCalledTimes(2)
        expect(await first.worker.readPendingReports()).toEqual(before)
        successorResponse.resolve(okResponse())
        await successorPass
        expect(await first.worker.readPendingReports()).toEqual([])
        expect(first.notices).not.toHaveBeenCalled()
        expect(first.logger.warn).not.toHaveBeenCalled()
      } finally {
        response.resolve(okResponse())
        await pass
        successorResponse.resolve(okResponse())
        await vi.advanceTimersByTimeAsync(REPLAY_LEASE_POLL_MS * 8)
        await successorPass
      }
    }
  )

  it("fences expired-session cleanup after a queue-snapshot takeover", async () => {
    const first = await fencedReplayWorker()
    await first.worker.storePendingReport({
      url: "/page",
      reportUrl: "/api/v1/report",
      timestamp: NOW - OTHER_SESSION_RECORD_TTL_MS,
      sessionNonce: "another-session",
    })
    const before = await first.worker.readPendingReports()
    const successor = await openDB(REPLAY_DB_NAME, REPLAY_DB_VERSION)
    let takeover: Promise<boolean> | undefined
    const getAll = FakeIDBObjectStore.prototype.getAll
    const operationSpy = vi.spyOn(FakeIDBObjectStore.prototype, "getAll")
    operationSpy.mockImplementation(function (this: IDBObjectStore, ...args) {
      const request = getAll.apply(this, args)
      if (this.name === STORES.REPORT && !takeover) {
        request.addEventListener(
          "success",
          () => {
            vi.mocked(Date.now).mockReturnValue(NOW + REPLAY_LEASE_TTL_MS)
            takeover = claimReplayLease(successor, "successor", Date.now())
          },
          { once: true }
        )
      }
      return request
    })
    const fetchMock = vi.fn()
    vi.stubGlobal("fetch", fetchMock)
    try {
      await first.worker.processOfflineQueues()
      expect(takeover).toBeDefined()
      expect(await takeover).toBe(true)
      expect(await first.worker.readPendingReports()).toEqual(before)
      expect(fetchMock).not.toHaveBeenCalled()
      expect(first.logger.warn).not.toHaveBeenCalled()
      expect(first.notices).not.toHaveBeenCalled()
    } finally {
      await takeover
      await releaseReplayLease(successor, "successor")
      successor.close()
    }
  })

  it.each(["identity", "retry-state", "removed", "session"])(
    "does not send a queue snapshot whose %s changed during credential renewal",
    async (change) => {
      const first = await fencedReplayWorker()
      await first.worker.addRecord(STORES.REPORT, reportRecord(queuedRecord()))
      const observer = await openDB(REPLAY_DB_NAME, REPLAY_DB_VERSION)
      const [row] = await first.worker.readPendingReports()
      first.credentialsSpy.mockResolvedValueOnce(first.proof).mockImplementationOnce(async () => {
        if (change === "removed") {
          await observer.delete(STORES.REPORT, row.id)
        } else {
          await observer.put(
            STORES.REPORT,
            change === "identity"
              ? { ...row, label: "replacement", idempotencyKey: "replacement-key" }
              : change === "session"
                ? { ...row, sessionNonce: "other-session" }
                : { ...row, retryCount: 2, nextAttemptAt: NOW + 10_000 }
          )
        }
        return first.proof
      })
      const fetchMock = vi.fn().mockResolvedValue(okResponse())
      vi.stubGlobal("fetch", fetchMock)
      try {
        await first.worker.processOfflineQueues()
        expect(fetchMock).not.toHaveBeenCalled()
        expect(await first.worker.readPendingReports()).toEqual(
          change === "removed"
            ? []
            : [
                change === "identity"
                  ? { ...row, label: "replacement", idempotencyKey: "replacement-key" }
                  : change === "session"
                    ? { ...row, sessionNonce: "other-session" }
                    : { ...row, retryCount: 2, nextAttemptAt: NOW + 10_000 },
              ]
        )
        expect(first.notices).not.toHaveBeenCalled()
      } finally {
        observer.close()
      }
    }
  )

  it("replays the current stored payload after credential renewal without losing its identity", async () => {
    const first = await fencedReplayWorker()
    await first.worker.addRecord(STORES.REPORT, reportRecord(queuedRecord()))
    const observer = await openDB(REPLAY_DB_NAME, REPLAY_DB_VERSION)
    const [row] = await first.worker.readPendingReports()
    const payload = { revised: true }
    first.credentialsSpy.mockResolvedValueOnce(first.proof).mockImplementationOnce(async () => {
      await observer.put(STORES.REPORT, { ...row, payload })
      return first.proof
    })
    const fetchMock = vi.fn().mockResolvedValue(okResponse(500))
    vi.stubGlobal("fetch", fetchMock)
    try {
      await first.worker.processOfflineQueues()
      expect(fetchMock).toHaveBeenCalledOnce()
      expect(fetchMock).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          body: JSON.stringify(payload),
          headers: expect.objectContaining({
            "X-CSRF-Token": CSRF,
            "Idempotency-Key": row.idempotencyKey,
          }),
        })
      )
      expect(await first.worker.readPendingReports()).toEqual([
        { ...row, payload, retryCount: 1, nextAttemptAt: NOW + 500 },
      ])
      expect(first.notices).not.toHaveBeenCalled()
    } finally {
      observer.close()
    }
  })

  it.each(["identity", "retry-state", "removed"])(
    "does not replace a queue row whose %s changed while its request was pending",
    async (change) => {
      const first = await fencedReplayWorker()
      await first.worker.addRecord(STORES.REPORT, reportRecord(queuedRecord()))
      const entered = replayGate<void>()
      const response = replayGate<Response>()
      vi.stubGlobal(
        "fetch",
        vi.fn(() => {
          entered.resolve(undefined)
          return response.promise
        })
      )
      const pass = first.worker.processOfflineQueues()
      const observer = await openDB(REPLAY_DB_NAME, REPLAY_DB_VERSION)
      try {
        await entered.promise
        const [row] = await first.worker.readPendingReports()
        if (change === "removed") {
          await observer.delete(STORES.REPORT, row.id)
        } else {
          await observer.put(
            STORES.REPORT,
            change === "identity"
              ? { ...row, label: "replacement", idempotencyKey: "replacement-key" }
              : { ...row, retryCount: 2, nextAttemptAt: NOW + 10_000 }
          )
        }
        const replacement = await first.worker.readPendingReports()
        response.resolve(okResponse(change === "removed" ? 500 : 204))
        await pass
        expect(await first.worker.readPendingReports()).toEqual(replacement)
        expect(first.notices).not.toHaveBeenCalled()
      } finally {
        response.resolve(okResponse())
        await pass
        observer.close()
      }
    }
  )

  it("preserves unrelated latest-row metadata on an owned retry", async () => {
    const first = await fencedReplayWorker()
    await first.worker.addRecord(STORES.REPORT, reportRecord(queuedRecord()))
    const entered = replayGate<void>()
    const response = replayGate<Response>()
    vi.stubGlobal(
      "fetch",
      vi.fn(() => {
        entered.resolve(undefined)
        return response.promise
      })
    )
    const pass = first.worker.processOfflineQueues()
    const observer = await openDB(REPLAY_DB_NAME, REPLAY_DB_VERSION)
    try {
      await entered.promise
      const [row] = await first.worker.readPendingReports()
      await observer.put(STORES.REPORT, { ...row, retainedMetadata: "keep" })
      response.resolve(okResponse(500))
      await pass
      expect(await first.worker.readPendingReports()).toEqual([
        { ...row, retainedMetadata: "keep", retryCount: 1, nextAttemptAt: NOW + 500 },
      ])
    } finally {
      response.resolve(okResponse())
      await pass
      observer.close()
    }
  })

  it("keeps takeover outside the transaction that authorizes and updates a queue row", async () => {
    const first = await fencedReplayWorker()
    await first.worker.addRecord(STORES.REPORT, reportRecord(queuedRecord()))
    const successor = await openDB(REPLAY_DB_NAME, REPLAY_DB_VERSION)
    let takeover: Promise<boolean> | undefined
    let takeoverFinished = false
    let mutationCommitted = false
    let takeoverBeforeCommit = false
    let takeoverAtWriteSuccess: boolean | undefined
    let mutationStores: string[] = []
    const put = FakeIDBObjectStore.prototype.put
    const operationSpy = vi.spyOn(FakeIDBObjectStore.prototype, "put")
    operationSpy.mockImplementation(function (this: IDBObjectStore, ...args) {
      if (this.name !== STORES.REPORT) return put.apply(this, args)
      mutationStores = Array.from(this.transaction.objectStoreNames)
      this.transaction.addEventListener(
        "complete",
        () => {
          mutationCommitted = true
        },
        { once: true }
      )
      vi.mocked(Date.now).mockReturnValue(NOW + REPLAY_LEASE_TTL_MS)
      takeover = claimReplayLease(successor, "successor", Date.now).then((held) => {
        takeoverFinished = true
        takeoverBeforeCommit = !mutationCommitted
        return held
      })
      const request = put.apply(this, args)
      request.addEventListener(
        "success",
        () => {
          takeoverAtWriteSuccess = takeoverFinished
        },
        { once: true }
      )
      return request
    })
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(okResponse(500)))
    try {
      await first.worker.processOfflineQueues()
      expect(takeover).toBeDefined()
      expect(await takeover).toBe(true)
      expect(mutationStores.sort()).toEqual([STORES.REPORT, REPLAY_LEASE_STORE].sort())
      expect(mutationCommitted).toBe(true)
      expect(takeoverAtWriteSuccess).toBe(false)
      expect(takeoverBeforeCommit).toBe(false)
      expect(await first.worker.readPendingReports()).toEqual([
        expect.objectContaining({ retryCount: 1, nextAttemptAt: NOW + 500 }),
      ])
      expect(await successor.get(REPLAY_LEASE_STORE, REPLAY_LEASE_KEY)).toEqual({
        id: REPLAY_LEASE_KEY,
        owner: "successor",
        expiresAt: NOW + 2 * REPLAY_LEASE_TTL_MS,
      })
    } finally {
      await takeover
      await releaseReplayLease(successor, "successor")
      successor.close()
    }
  })

  it("checks current expiry after reading the row inside its mutation transaction", async () => {
    const first = await fencedReplayWorker()
    await first.worker.addRecord(STORES.REPORT, reportRecord(queuedRecord()))
    const before = await first.worker.readPendingReports()
    let observed = false
    let fetchEntered = false
    const get = FakeIDBObjectStore.prototype.get
    const operationSpy = vi.spyOn(FakeIDBObjectStore.prototype, "get")
    operationSpy.mockImplementation(function (this: IDBObjectStore, key) {
      const request = get.call(this, key)
      if (
        fetchEntered &&
        this.name === STORES.REPORT &&
        this.transaction.objectStoreNames.contains(REPLAY_LEASE_STORE)
      ) {
        request.addEventListener(
          "success",
          () => {
            observed = true
            vi.mocked(Date.now).mockReturnValue(NOW + REPLAY_LEASE_TTL_MS)
          },
          { once: true }
        )
      }
      return request
    })
    const fetchMock = vi.fn(async () => {
      fetchEntered = true
      return okResponse(500)
    })
    vi.stubGlobal("fetch", fetchMock)
    await first.worker.processOfflineQueues()
    expect(fetchMock).toHaveBeenCalledOnce()
    expect(observed).toBe(true)
    expect(await first.worker.readPendingReports()).toEqual(before)
    expect(first.notices).not.toHaveBeenCalled()
  })

  it("refuses to send when the lease expires during the pre-send row read", async () => {
    const first = await fencedReplayWorker()
    await first.worker.addRecord(STORES.REPORT, reportRecord(queuedRecord()))
    const before = await first.worker.readPendingReports()
    let observed = false
    const get = FakeIDBObjectStore.prototype.get
    const operationSpy = vi.spyOn(FakeIDBObjectStore.prototype, "get")
    operationSpy.mockImplementation(function (this: IDBObjectStore, key) {
      const request = get.call(this, key)
      if (
        this.name === STORES.REPORT &&
        this.transaction.objectStoreNames.contains(REPLAY_LEASE_STORE)
      ) {
        request.addEventListener(
          "success",
          () => {
            observed = true
            vi.mocked(Date.now).mockReturnValue(NOW + REPLAY_LEASE_TTL_MS)
          },
          { once: true }
        )
      }
      return request
    })
    const fetchMock = vi.fn().mockResolvedValue(okResponse(500))
    vi.stubGlobal("fetch", fetchMock)
    await first.worker.processOfflineQueues()
    expect(fetchMock).not.toHaveBeenCalled()
    expect(observed).toBe(true)
    expect(await first.worker.readPendingReports()).toEqual(before)
    expect(first.notices).not.toHaveBeenCalled()
  })

  it.each(["missing", "foreign"])(
    "refuses to send if a renewed lease becomes %s before the pre-send fence",
    async (state) => {
      const first = await fencedReplayWorker()
      await first.worker.addRecord(STORES.REPORT, reportRecord(queuedRecord()))
      const before = await first.worker.readPendingReports()
      const observer = await openDB(REPLAY_DB_NAME, REPLAY_DB_VERSION)
      const renew = first.lease.renewReplayLease
      const renewal = vi
        .spyOn(first.lease, "renewReplayLease")
        .mockImplementation(async (...args) => {
          const held = await renew(...args)
          expect(held).toBe(true)
          if (state === "missing") {
            await observer.delete(REPLAY_LEASE_STORE, REPLAY_LEASE_KEY)
          } else {
            await observer.put(REPLAY_LEASE_STORE, {
              id: REPLAY_LEASE_KEY,
              owner: "successor",
              expiresAt: NOW + REPLAY_LEASE_TTL_MS,
            })
          }
          return held
        })
      const fetchMock = vi.fn().mockResolvedValue(okResponse())
      vi.stubGlobal("fetch", fetchMock)
      try {
        await first.worker.processOfflineQueues()
        expect(renewal).toHaveBeenCalledOnce()
        expect(fetchMock).not.toHaveBeenCalled()
        expect(await first.worker.readPendingReports()).toEqual(before)
        expect(first.notices).not.toHaveBeenCalled()
      } finally {
        observer.close()
      }
    }
  )

  it("propagates an aborted pre-send fence without sending or changing the queue", async () => {
    const first = await fencedReplayWorker()
    await first.worker.addRecord(STORES.REPORT, reportRecord(queuedRecord()))
    const before = await first.worker.readPendingReports()
    const get = FakeIDBObjectStore.prototype.get
    vi.spyOn(FakeIDBObjectStore.prototype, "get").mockImplementation(function (
      this: IDBObjectStore,
      key
    ) {
      const request = get.call(this, key)
      if (
        this.name === STORES.REPORT &&
        this.transaction.objectStoreNames.contains(REPLAY_LEASE_STORE)
      ) {
        this.transaction.abort()
      }
      return request
    })
    const fetchMock = vi.fn().mockResolvedValue(okResponse())
    vi.stubGlobal("fetch", fetchMock)
    await expect(first.worker.processOfflineQueues()).rejects.toMatchObject({ name: "AbortError" })
    expect(fetchMock).not.toHaveBeenCalled()
    expect(await first.worker.readPendingReports()).toEqual(before)
    expect(first.notices).not.toHaveBeenCalled()
  })

  it("blocks takeover dispatch while the prior request window is live, then retries with its stable key", async () => {
    const first = await fencedReplayWorker()
    const second = await fencedReplayWorker()
    const clock = { now: NOW }
    vi.mocked(Date.now).mockImplementation(() => clock.now)
    await first.worker.addRecord(STORES.REPORT, reportRecord(queuedRecord()))
    const entered = replayGate<void>()
    const response = replayGate<Response>()
    const successorClaimed = replayGate<void>()
    const markerWaitStarted = replayGate<void>()
    const successorRequestStarted = replayGate<void>()
    // The successor asks a window for credentials once when its pass starts. A second request
    // means it stopped waiting for the live marker.
    const successorAskedAgain = replayGate<void>()
    let successorCredentialRequests = 0
    second.credentialsSpy.mockImplementation(async () => {
      successorCredentialRequests += 1
      if (successorCredentialRequests > 1) successorAskedAgain.resolve(undefined)
      return second.proof
    })
    let activeRequests = 0
    let maxActiveRequests = 0
    const trackRequest = async (request: Promise<Response>) => {
      activeRequests += 1
      maxActiveRequests = Math.max(maxActiveRequests, activeRequests)
      try {
        return await request
      } finally {
        activeRequests -= 1
      }
    }
    const fetchMock = vi
      .fn()
      .mockImplementationOnce(() => {
        entered.resolve(undefined)
        return trackRequest(response.promise)
      })
      .mockImplementationOnce(() => {
        successorRequestStarted.resolve(undefined)
        clock.now += 1_000
        return trackRequest(Promise.resolve(okResponse(500)))
      })
      .mockImplementationOnce(() => trackRequest(Promise.resolve(okResponse())))
    vi.stubGlobal("fetch", fetchMock)
    const firstPass = first.worker.processOfflineQueues()
    const observer = await openDB(REPLAY_DB_NAME, REPLAY_DB_VERSION)
    let blockedPass: Promise<void> | undefined
    try {
      await entered.promise
      const active = await observer.get(REPLAY_LEASE_STORE, REPLAY_ACTIVE_ATTEMPT_KEY)
      expect(active).toMatchObject({
        id: REPLAY_ACTIVE_ATTEMPT_KEY,
        owner: expect.any(String),
        attemptId: expect.any(String),
        expiresAt: NOW + REPLAY_LEASE_TTL_MS + REPLAY_REQUEST_TIMEOUT_MS,
      })

      // A healthy heartbeat extends both the owner lease and its request marker.
      clock.now = NOW + REPLAY_LEASE_RENEW_MS
      expect(await first.lease.renewReplayLease(observer, active.owner, Date.now)).toBe(true)
      const renewed = await observer.get(REPLAY_LEASE_STORE, REPLAY_ACTIVE_ATTEMPT_KEY)
      expect(renewed).toMatchObject({
        attemptId: active.attemptId,
        expiresAt: NOW + REPLAY_LEASE_RENEW_MS + REPLAY_LEASE_TTL_MS + REPLAY_REQUEST_TIMEOUT_MS,
      })

      // Signal only after the second worker's transactional lease claim has committed.
      const claimLease = second.lease.claimReplayLease
      const claimSpy = vi
        .spyOn(second.lease, "claimReplayLease")
        .mockImplementation(async (db, owner, now) => {
          const claimed = await claimLease(db, owner, now)
          if (claimed) successorClaimed.resolve(undefined)
          return claimed
        })
      // Observe the successor reaching the live-marker wait branch, not an arbitrary number of
      // fake-clock ticks. Keep the fake timer scheduled so it can resume after settlement.
      const scheduleTimeout = window.setTimeout
      vi.spyOn(window, "setTimeout").mockImplementation(((
        callback: TimerHandler,
        delay?: number
      ) => {
        if (delay === REPLAY_LEASE_POLL_MS) markerWaitStarted.resolve(undefined)
        return scheduleTimeout(callback, delay)
      }) as typeof window.setTimeout)

      // Simulate takeover at the exact renewed lease expiry.
      clock.now = NOW + REPLAY_LEASE_RENEW_MS + REPLAY_LEASE_TTL_MS
      blockedPass = second.worker.processOfflineQueues()
      await successorClaimed.promise
      expect(claimSpy).toHaveBeenCalled()
      const successorLease = await observer.get(REPLAY_LEASE_STORE, REPLAY_LEASE_KEY)
      expect(successorLease?.owner).not.toBe(active.owner)
      expect(
        await Promise.race([
          markerWaitStarted.promise.then(() => "waiting for the marker"),
          successorRequestStarted.promise.then(() => "dispatched while the marker was live"),
          successorAskedAgain.promise.then(() => "asked a window again while the marker was live"),
        ])
      ).toBe("waiting for the marker")
      expect(fetchMock).toHaveBeenCalledOnce()
      expect(activeRequests).toBe(1)
      expect(maxActiveRequests).toBe(1)
      expect(await observer.get(REPLAY_LEASE_STORE, REPLAY_ACTIVE_ATTEMPT_KEY)).toEqual(renewed)

      response.resolve(okResponse(500))
      await firstPass
      expect(activeRequests).toBe(0)
      expect(await observer.get(REPLAY_LEASE_STORE, REPLAY_ACTIVE_ATTEMPT_KEY)).toBeUndefined()
      expect(await first.worker.readPendingReports()).toEqual([
        expect.objectContaining({ idempotencyKey: "op-1", retryCount: 0 }),
      ])

      // The waiting successor retries without needing another external replay event.
      await vi.advanceTimersByTimeAsync(REPLAY_LEASE_POLL_MS)
      await successorRequestStarted.promise
      await blockedPass
      expect(fetchMock).toHaveBeenCalledTimes(2)
      expect(activeRequests).toBe(0)
      expect(maxActiveRequests).toBe(1)
      expect(fetchMock).toHaveBeenNthCalledWith(
        2,
        `${ORIGIN}/api/v1/profile`,
        expect.objectContaining({ headers: expect.objectContaining({ "Idempotency-Key": "op-1" }) })
      )
      expect(await first.worker.readPendingReports()).toEqual([
        expect.objectContaining({
          idempotencyKey: "op-1",
          retryCount: 1,
          nextAttemptAt: NOW + REPLAY_LEASE_RENEW_MS + REPLAY_LEASE_TTL_MS + 1_500,
        }),
      ])

      clock.now = NOW + REPLAY_LEASE_RENEW_MS + REPLAY_LEASE_TTL_MS + 1_501
      await second.worker.processOfflineQueues()
      expect(fetchMock).toHaveBeenCalledTimes(3)
      expect(fetchMock).toHaveBeenNthCalledWith(
        3,
        `${ORIGIN}/api/v1/profile`,
        expect.objectContaining({ headers: expect.objectContaining({ "Idempotency-Key": "op-1" }) })
      )
      expect(await first.worker.readPendingReports()).toEqual([])
    } finally {
      response.resolve(okResponse())
      await firstPass
      await vi.advanceTimersByTimeAsync(REPLAY_LEASE_POLL_MS)
      await blockedPass
      observer.close()
    }
  }, 5_000)

  it("keeps recovery waiting on an abandoned marker, then resumes at its finite expiry", async () => {
    const first = await fencedReplayWorker()
    await first.worker.addRecord(STORES.REPORT, reportRecord(queuedRecord()))
    const observer = await openDB(REPLAY_DB_NAME, REPLAY_DB_VERSION)
    const markerExpiresAt = NOW + REPLAY_LEASE_TTL_MS + REPLAY_REQUEST_TIMEOUT_MS
    await observer.put(REPLAY_LEASE_STORE, {
      id: REPLAY_LEASE_KEY,
      owner: "crashed-worker",
      expiresAt: NOW + REPLAY_LEASE_TTL_MS,
    })
    await observer.put(REPLAY_LEASE_STORE, {
      id: REPLAY_ACTIVE_ATTEMPT_KEY,
      owner: "crashed-worker",
      attemptId: "abandoned-attempt",
      expiresAt: markerExpiresAt,
    })
    const clock = { now: markerExpiresAt - 1 }
    vi.mocked(Date.now).mockImplementation(() => clock.now)
    const fetchMock = vi.fn().mockResolvedValue(okResponse())
    vi.stubGlobal("fetch", fetchMock)
    // One request when the pass starts and one once the marker has expired. A third request means
    // the pass keeps looping at the expiry instead of dispatching, so end it there.
    let credentialRequests = 0
    first.credentialsSpy.mockImplementation(async () => {
      credentialRequests += 1
      if (credentialRequests > 2) {
        throw new Error("The pass kept looping at the marker's expiry instead of dispatching")
      }
      return first.proof
    })
    let pass: Promise<void> | undefined

    try {
      pass = first.worker.processOfflineQueues()
      // A pass that fails is reported where the test awaits it below.
      void pass.catch(() => undefined)
      await vi.advanceTimersByTimeAsync(REPLAY_LEASE_POLL_MS * 2)
      expect(fetchMock).not.toHaveBeenCalled()
      expect(await observer.get(REPLAY_LEASE_STORE, REPLAY_ACTIVE_ATTEMPT_KEY)).toEqual(
        expect.objectContaining({ attemptId: "abandoned-attempt", expiresAt: markerExpiresAt })
      )

      clock.now = markerExpiresAt
      await vi.advanceTimersByTimeAsync(REPLAY_LEASE_POLL_MS * 8)
      await pass

      expect(fetchMock).toHaveBeenCalledOnce()
      expect(fetchMock).toHaveBeenCalledWith(
        `${ORIGIN}/api/v1/profile`,
        expect.objectContaining({
          headers: expect.objectContaining({ "Idempotency-Key": "op-1" }),
        })
      )
      expect(await first.worker.readPendingReports()).toEqual([])
      expect(await observer.get(REPLAY_LEASE_STORE, REPLAY_ACTIVE_ATTEMPT_KEY)).toBeUndefined()
    } finally {
      // If an assertion failed, end the pass: with the owner lease expired it stops at its next
      // fence, whether it is still waiting for the marker or looping.
      clock.now = markerExpiresAt + REPLAY_LEASE_TTL_MS
      await vi.advanceTimersByTimeAsync(REPLAY_LEASE_POLL_MS * 8)
      await pass?.catch(() => undefined)
      observer.close()
    }
  })

  it("propagates a failed queue commit without deletion or a false notice", async () => {
    const first = await fencedReplayWorker()
    await first.worker.addRecord(STORES.REPORT, reportRecord(queuedRecord()))
    const before = await first.worker.readPendingReports()
    const remove = FakeIDBObjectStore.prototype.delete
    const operationSpy = vi.spyOn(FakeIDBObjectStore.prototype, "delete")
    operationSpy.mockImplementation(function (this: IDBObjectStore, key) {
      const request = remove.call(this, key)
      if (this.name === STORES.REPORT) this.transaction.abort()
      return request
    })
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(okResponse(403)))
    await expect(first.worker.processOfflineQueues()).rejects.toMatchObject({ name: "AbortError" })
    expect(await first.worker.readPendingReports()).toEqual(before)
    expect(first.logger.warn).not.toHaveBeenCalled()
    expect(first.notices).not.toHaveBeenCalled()
  })

  it("announces a real dead letter only after its deletion is committed", async () => {
    const first = await fencedReplayWorker()
    await first.worker.addRecord(STORES.REPORT, reportRecord(queuedRecord()))
    let observedMessage: unknown
    let rowsAtNotice: unknown
    first.notices.mockImplementation(async (message) => {
      observedMessage = message
      rowsAtNotice = await first.worker.readPendingReports()
    })
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(okResponse(403)))
    await first.worker.processOfflineQueues()
    expect(first.notices).toHaveBeenCalledOnce()
    expect(observedMessage).toEqual({
      type: "offline-dead-letter",
      store: STORES.REPORT,
      reason: "status-403",
    })
    expect(rowsAtNotice).toEqual([])
    expect(first.logger.warn).toHaveBeenCalledOnce()
    expect(await first.worker.readPendingReports()).toEqual([])
  })
})

/** Holds the first replay request open until the test settles it, so a row can change mid-flight. */
function gateFirstRequest() {
  const entered = replayGate<void>()
  const response = replayGate<Response>()
  const fetchMock = vi
    .fn()
    .mockImplementationOnce(() => {
      entered.resolve(undefined)
      return response.promise
    })
    .mockResolvedValue(okResponse())
  vi.stubGlobal("fetch", fetchMock)
  return { entered, response, fetchMock }
}

describe(": replay commits never delete a row that changed while its request was pending", () => {
  beforeEach(() => {
    vi.stubGlobal("indexedDB", new IDBFactory())
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(true)
    vi.spyOn(Date, "now").mockReturnValue(NOW)
    vi.spyOn(Math, "random").mockReturnValue(0.5)
    Object.defineProperty(navigator, "locks", { value: undefined, configurable: true })
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"],
    })
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    Reflect.deleteProperty(navigator, "locks")
  })

  it("keeps a row whose payload was rewritten during a delivered request and sends the rewrite next", async () => {
    const first = await fencedReplayWorker()
    await first.worker.addRecord(STORES.REPORT, reportRecord(queuedRecord()))
    const observer = await openDB(REPLAY_DB_NAME, REPLAY_DB_VERSION)
    const gate = gateFirstRequest()
    const pass = first.worker.processOfflineQueues()
    try {
      await gate.entered.promise
      const [row] = await first.worker.readPendingReports()
      const rewritten = { ...row, payload: { displayName: "Grace" } }
      await observer.put(STORES.REPORT, rewritten)
      gate.response.resolve(okResponse())
      await pass

      expect(await first.worker.readPendingReports()).toEqual([rewritten])
      expect(first.notices).not.toHaveBeenCalled()

      await first.worker.processOfflineQueues()
      expect(gate.fetchMock).toHaveBeenCalledTimes(2)
      expect(gate.fetchMock).toHaveBeenNthCalledWith(
        2,
        `${ORIGIN}/api/v1/profile`,
        expect.objectContaining({
          body: JSON.stringify({ displayName: "Grace" }),
          headers: expect.objectContaining({ "Idempotency-Key": "op-1" }),
        })
      )
      expect(await first.worker.readPendingReports()).toEqual([])
    } finally {
      gate.response.resolve(okResponse())
      await pass
      observer.close()
    }
  })

  it("keeps a row whose payload was rewritten during a retryable failure without counting that failure", async () => {
    const first = await fencedReplayWorker()
    await first.worker.addRecord(STORES.REPORT, reportRecord(queuedRecord()))
    const observer = await openDB(REPLAY_DB_NAME, REPLAY_DB_VERSION)
    const gate = gateFirstRequest()
    const pass = first.worker.processOfflineQueues()
    try {
      await gate.entered.promise
      const [row] = await first.worker.readPendingReports()
      const rewritten = { ...row, payload: { displayName: "Grace" } }
      await observer.put(STORES.REPORT, rewritten)
      gate.response.resolve(okResponse(503))
      await pass

      expect(await first.worker.readPendingReports()).toEqual([rewritten])
      expect(first.notices).not.toHaveBeenCalled()
    } finally {
      gate.response.resolve(okResponse())
      await pass
      observer.close()
    }
  })

  it("skips a row whose identity changed during its request and still replays the next row", async () => {
    const first = await fencedReplayWorker()
    await first.worker.addRecord(
      STORES.REPORT,
      reportRecord(queuedRecord({ label: "m-a", idempotencyKey: "op-a" }))
    )
    await first.worker.addRecord(
      STORES.REPORT,
      reportRecord(queuedRecord({ label: "m-b", idempotencyKey: "op-b" }))
    )
    const observer = await openDB(REPLAY_DB_NAME, REPLAY_DB_VERSION)
    const gate = gateFirstRequest()
    const pass = first.worker.processOfflineQueues()
    try {
      await gate.entered.promise
      const [rowA] = await first.worker.readPendingReports()
      await observer.put(STORES.REPORT, {
        ...rowA,
        label: "replacement",
        idempotencyKey: "replacement-key",
      })
      gate.response.resolve(okResponse())
      await pass

      expect(gate.fetchMock).toHaveBeenCalledTimes(2)
      expect(gate.fetchMock).toHaveBeenNthCalledWith(
        2,
        `${ORIGIN}/api/v1/profile`,
        expect.objectContaining({
          headers: expect.objectContaining({ "Idempotency-Key": "op-b" }),
        })
      )
      expect(await first.worker.readPendingReports()).toEqual([
        expect.objectContaining({ label: "replacement", idempotencyKey: "replacement-key" }),
      ])
      expect(first.notices).not.toHaveBeenCalled()
    } finally {
      gate.response.resolve(okResponse())
      await pass
      observer.close()
    }
  })

  it("skips a row replaced during credential renewal and still replays the next row", async () => {
    const first = await fencedReplayWorker()
    await first.worker.addRecord(
      STORES.REPORT,
      reportRecord(queuedRecord({ label: "m-a", idempotencyKey: "op-a" }))
    )
    await first.worker.addRecord(
      STORES.REPORT,
      reportRecord(queuedRecord({ label: "m-b", idempotencyKey: "op-b" }))
    )
    const observer = await openDB(REPLAY_DB_NAME, REPLAY_DB_VERSION)
    const [rowA] = await first.worker.readPendingReports()
    first.credentialsSpy.mockResolvedValueOnce(first.proof).mockImplementationOnce(async () => {
      await observer.put(STORES.REPORT, {
        ...rowA,
        label: "replacement",
        idempotencyKey: "replacement-key",
      })
      return first.proof
    })
    const fetchMock = vi.fn().mockResolvedValue(okResponse())
    vi.stubGlobal("fetch", fetchMock)
    try {
      await first.worker.processOfflineQueues()

      expect(fetchMock).toHaveBeenCalledOnce()
      expect(fetchMock).toHaveBeenCalledWith(
        `${ORIGIN}/api/v1/profile`,
        expect.objectContaining({
          headers: expect.objectContaining({ "Idempotency-Key": "op-b" }),
        })
      )
      expect(await first.worker.readPendingReports()).toEqual([
        expect.objectContaining({ label: "replacement", idempotencyKey: "replacement-key" }),
      ])
      expect(first.notices).not.toHaveBeenCalled()
    } finally {
      observer.close()
    }
  })

  it("stops the pass without deleting or sending further rows when the lease is lost during a request", async () => {
    const first = await fencedReplayWorker()
    await first.worker.addRecord(
      STORES.REPORT,
      reportRecord(queuedRecord({ label: "m-a", idempotencyKey: "op-a" }))
    )
    await first.worker.addRecord(
      STORES.REPORT,
      reportRecord(queuedRecord({ label: "m-b", idempotencyKey: "op-b" }))
    )
    const before = await first.worker.readPendingReports()
    const observer = await openDB(REPLAY_DB_NAME, REPLAY_DB_VERSION)
    const gate = gateFirstRequest()
    const pass = first.worker.processOfflineQueues()
    try {
      await gate.entered.promise
      await observer.delete(REPLAY_LEASE_STORE, REPLAY_LEASE_KEY)
      gate.response.resolve(okResponse())
      await pass

      expect(gate.fetchMock).toHaveBeenCalledOnce()
      expect(await first.worker.readPendingReports()).toEqual(before)
      expect(first.notices).not.toHaveBeenCalled()
    } finally {
      gate.response.resolve(okResponse())
      await pass
      observer.close()
    }
  })

  it("sends nothing and stops when the lease is lost at the pre-send credential check", async () => {
    const first = await fencedReplayWorker()
    await first.worker.addRecord(
      STORES.REPORT,
      reportRecord(queuedRecord({ label: "m-a", idempotencyKey: "op-a" }))
    )
    await first.worker.addRecord(
      STORES.REPORT,
      reportRecord(queuedRecord({ label: "m-b", idempotencyKey: "op-b" }))
    )
    const before = await first.worker.readPendingReports()
    const observer = await openDB(REPLAY_DB_NAME, REPLAY_DB_VERSION)
    first.credentialsSpy.mockResolvedValueOnce(first.proof).mockImplementationOnce(async () => {
      await observer.delete(REPLAY_LEASE_STORE, REPLAY_LEASE_KEY)
      return first.proof
    })
    const fetchMock = vi.fn().mockResolvedValue(okResponse())
    vi.stubGlobal("fetch", fetchMock)
    try {
      await first.worker.processOfflineQueues()

      expect(fetchMock).not.toHaveBeenCalled()
      expect(await first.worker.readPendingReports()).toEqual(before)
    } finally {
      observer.close()
    }
  })

  it("claims a replay attempt in the lease-fenced transaction before sending", async () => {
    const first = await fencedReplayWorker()
    await first.worker.addRecord(STORES.REPORT, reportRecord(queuedRecord()))
    const transaction = vi.spyOn(FakeIDBDatabase.prototype, "transaction")
    let fenceAtSend: unknown[] | undefined
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        fenceAtSend = transaction.mock.calls.at(-1)?.slice(0, 2)
        return okResponse()
      })
    )

    await first.worker.processOfflineQueues()

    expect(fenceAtSend).toEqual([[REPLAY_LEASE_STORE, STORES.REPORT], "readwrite"])
    const observer = await openDB(REPLAY_DB_NAME, REPLAY_DB_VERSION)
    try {
      expect(await observer.get(REPLAY_LEASE_STORE, REPLAY_ACTIVE_ATTEMPT_KEY)).toBeUndefined()
    } finally {
      observer.close()
    }
    expect(await first.worker.readPendingReports()).toEqual([])
  })

  it("keeps a row rewritten during a rejected request, so the rejection never dead-letters the new payload", async () => {
    const first = await fencedReplayWorker()
    await first.worker.addRecord(STORES.REPORT, reportRecord(queuedRecord()))
    const observer = await openDB(REPLAY_DB_NAME, REPLAY_DB_VERSION)
    const gate = gateFirstRequest()
    const pass = first.worker.processOfflineQueues()
    try {
      await gate.entered.promise
      const [row] = await first.worker.readPendingReports()
      const rewritten = { ...row, payload: { displayName: "Grace" } }
      await observer.put(STORES.REPORT, rewritten)
      gate.response.resolve(okResponse(403))
      await pass

      expect(await first.worker.readPendingReports()).toEqual([rewritten])
      expect(first.notices).not.toHaveBeenCalled()
      expect(first.logger.warn).not.toHaveBeenCalled()
    } finally {
      gate.response.resolve(okResponse())
      await pass
      observer.close()
    }
  })

  it("keeps an expired other-session row rewritten before its drop, then drops it on a later pass", async () => {
    const first = await fencedReplayWorker()
    await first.worker.addRecord(
      STORES.REPORT,
      reportRecord(
        queuedRecord({ sessionNonce: "session-old", timestamp: NOW - OTHER_SESSION_RECORD_TTL_MS })
      )
    )
    const observer = await openDB(REPLAY_DB_NAME, REPLAY_DB_VERSION)
    let rewrite: Promise<unknown> | undefined
    const getAll = FakeIDBObjectStore.prototype.getAll
    vi.spyOn(FakeIDBObjectStore.prototype, "getAll").mockImplementation(function (
      this: IDBObjectStore,
      ...args
    ) {
      const request = getAll.apply(this, args)
      if (this.name === STORES.REPORT && !rewrite) {
        // Queued while the snapshot is delivered, so it commits before the drop's transaction.
        request.addEventListener(
          "success",
          () => {
            const [snapshot] = request.result as object[]
            rewrite = observer.put(STORES.REPORT, {
              ...snapshot,
              payload: { rewritten: true },
            })
          },
          { once: true }
        )
      }
      return request
    })

    try {
      await first.worker.processOfflineQueues()
      await rewrite

      expect(await first.worker.readPendingReports()).toEqual([
        expect.objectContaining({ payload: { rewritten: true } }),
      ])
      expect(first.logger.warn).not.toHaveBeenCalled()

      await first.worker.processOfflineQueues()

      expect(await first.worker.readPendingReports()).toEqual([])
      expect(first.logger.warn).toHaveBeenCalledExactlyOnceWith(
        "Dropped expired offline record from another browser session",
        expect.objectContaining({ store: STORES.REPORT })
      )
    } finally {
      observer.close()
    }
  })
})
