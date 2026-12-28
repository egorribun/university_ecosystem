import "fake-indexeddb/auto"
import { IDBFactory, IDBObjectStore as FakeIDBObjectStore } from "fake-indexeddb"
import { webcrypto } from "node:crypto"
import { MessageChannel as WorkerMessageChannel } from "node:worker_threads"
import { openDB } from "idb"
import type * as IDBModule from "idb"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const raceState = vi.hoisted(() => ({
  queueSnapshotAction: null as null | "delete" | "change" | "delete-lease" | "steal-lease",
  onQueueWrite: null as null | ((done: Promise<void>) => void),
  onSlotRead: null as null | ((done: Promise<void>) => void),
  slotReadCount: 0,
}))

vi.mock("idb", async (importOriginal) => {
  const actual = await importOriginal<typeof IDBModule>()
  return {
    ...actual,
    openDB: async (...args: Parameters<typeof actual.openDB>) => {
      const db = await actual.openDB(...args)
      return new Proxy(db, {
        get(target, property) {
          if (property === "getAll") {
            return async (
              storeName: string,
              query?: IDBValidKey | IDBKeyRange | null,
              count?: number
            ) => {
              const rows = await Reflect.get(target, property, target).apply(target, [
                storeName,
                query,
                count,
              ])
              const action = raceState.queueSnapshotAction
              if (action && storeName === STORES.REPORT) {
                raceState.queueSnapshotAction = null
                const snapshot = rows[0] as Record<string, unknown> | undefined
                if (snapshot && action === "delete") {
                  await target.delete(storeName, snapshot.id as number)
                } else if (snapshot && action === "change") {
                  await target.put(storeName, {
                    ...snapshot,
                    url: "/api/v1/profile?changed-after-snapshot=1",
                  })
                } else if (action === "delete-lease") {
                  await target.delete(REPLAY_LEASE_STORE, REPLAY_LEASE_KEY)
                } else if (action === "steal-lease") {
                  await target.put(REPLAY_LEASE_STORE, {
                    id: REPLAY_LEASE_KEY,
                    owner: "other-worker",
                    expiresAt: NOW + REPLAY_LEASE_TTL_MS,
                  })
                }
              }
              return rows
            }
          }
          if (property === "transaction") {
            return (storeNames: string | string[], mode?: IDBTransactionMode) => {
              const tx: { done: Promise<void> } = Reflect.get(target, property, target).call(
                target,
                storeNames,
                mode
              )
              const isReportTx = [storeNames].flat().includes(STORES.REPORT)
              if (mode === "readonly" && isReportTx) {
                raceState.slotReadCount += 1
                const readHook = raceState.onSlotRead
                if (readHook) {
                  raceState.onSlotRead = null
                  readHook(tx.done)
                }
              }
              const hook = raceState.onQueueWrite
              if (hook && mode === "readwrite" && isReportTx) {
                raceState.onQueueWrite = null
                hook(tx.done)
              }
              return tx
            }
          }
          const value = Reflect.get(target, property, target)
          return typeof value === "function" ? value.bind(target) : value
        },
      })
    },
  }
})

import {
  initOfflineQueue,
  processOfflineQueues,
  readPendingReports,
  STORES,
  addRecord,
} from "@/sw/offline"
import { REPLAY_ACTIVE_ATTEMPT_KEY, REPLAY_LEASE_KEY, REPLAY_LEASE_STORE } from "@/sw/replayLease"
import { expectConsoleWarning } from "@/tests/strictConsole"
import {
  OTHER_SESSION_RECORD_TTL_MS,
  REPLAY_LEASE_POLL_MS,
  REPLAY_LEASE_TTL_MS,
} from "@/sw/replayPolicy"
import {
  NOTIFICATION_INTERACTIONS_DB_NAME,
  NOTIFICATION_INTERACTIONS_DB_VERSION,
} from "@/constants/notificationInteractionsDb"
import { reportRecord } from "@/tests/helpers/offlineQueue"

const NOW = 1_800_000_000_000
const SESSION = "queue-race-session"
const PROOF = { csrfToken: "queue-race-csrf", sessionNonce: SESSION }
let now = NOW

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise
    reject = rejectPromise
  })
  return { promise, resolve, reject }
}

/** A correct replay pass asks one window for credentials only a few times. */
const MAX_CREDENTIAL_REQUESTS = 4

function stubWindow(
  postMessage = (_message: unknown, ports: MessagePort[]) => ports[0]?.postMessage(PROOF)
) {
  let requests = 0
  const client = {
    url: "http://localhost/",
    postMessage: vi.fn((message: unknown, ports: MessagePort[]) => {
      requests += 1
      if (requests > MAX_CREDENTIAL_REQUESTS) {
        // A pass that keeps asking is stuck in a loop: refuse so that it stops.
        ports[0]?.postMessage(null)
        return
      }
      return postMessage(message, ports)
    }),
  }
  vi.stubGlobal("clients", { matchAll: vi.fn().mockResolvedValue([client]) })
  return client
}

function queuedReport(suffix = "1") {
  return addRecord(
    STORES.REPORT,
    reportRecord({
      url: "/api/v1/profile",
      method: "PATCH",
      payload: { displayName: "Ada" },
      label: `queue-race-record-${suffix}`,
      idempotencyKey: `queue-race-op-${suffix}`,
      timestamp: 1,
      sessionNonce: SESSION,
    })
  )
}

async function openObserver() {
  return openDB(NOTIFICATION_INTERACTIONS_DB_NAME, NOTIFICATION_INTERACTIONS_DB_VERSION)
}

describe("offline replay snapshot and attempt fences", () => {
  beforeEach(async () => {
    raceState.queueSnapshotAction = null
    raceState.onQueueWrite = null
    raceState.onSlotRead = null
    raceState.slotReadCount = 0
    now = NOW
    vi.stubGlobal("indexedDB", new IDBFactory())
    vi.stubGlobal("crypto", webcrypto)
    vi.stubGlobal("MessageChannel", WorkerMessageChannel)
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(true)
    vi.spyOn(Date, "now").mockImplementation(() => now)
    vi.spyOn(Math, "random").mockReturnValue(0.5)
    await initOfflineQueue()
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    Reflect.deleteProperty(navigator, "locks")
  })

  it("replays a matching queued record after credentials and attempt claim", async () => {
    stubWindow()
    await queuedReport()
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 204 } as Response)
    vi.stubGlobal("fetch", fetchMock)

    await processOfflineQueues()

    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(await readPendingReports()).toEqual([])
  })
  it("holds a snapshot when the queued row disappears before the atomic readiness read", async () => {
    const client = stubWindow()
    await queuedReport()
    const fetchMock = vi.fn()
    vi.stubGlobal("fetch", fetchMock)
    raceState.queueSnapshotAction = "delete"

    await processOfflineQueues()

    expect(raceState.queueSnapshotAction).toBeNull()
    expect(client.postMessage).toHaveBeenCalledTimes(1)
    expect(fetchMock).not.toHaveBeenCalled()
    expect(await readPendingReports()).toEqual([])
  })

  it("holds a stale snapshot when replay metadata changed before the atomic readiness read", async () => {
    const client = stubWindow()
    await queuedReport()
    const fetchMock = vi.fn()
    vi.stubGlobal("fetch", fetchMock)
    raceState.queueSnapshotAction = "change"

    await processOfflineQueues()

    expect(raceState.queueSnapshotAction).toBeNull()
    expect(client.postMessage).toHaveBeenCalledTimes(1)
    expect(fetchMock).not.toHaveBeenCalled()
    expect(await readPendingReports()).toEqual([
      expect.objectContaining({
        label: "queue-race-record-1",
        url: "/api/v1/profile?changed-after-snapshot=1",
      }),
    ])
  })

  it("waits when an attempt marker appears during credential renewal, then retries after expiry", async () => {
    let messageCount = 0
    let externalMarker: Record<string, unknown> | undefined
    const markerWritten = deferred<void>()
    const waitScheduled = deferred<void>()
    const client = stubWindow((_message, ports) => {
      messageCount += 1
      if (messageCount !== 2) {
        ports[0]?.postMessage(PROOF)
        return
      }
      void (async () => {
        const db = await openObserver()
        externalMarker = {
          id: REPLAY_ACTIVE_ATTEMPT_KEY,
          owner: "takeover-worker",
          attemptId: "takeover-attempt",
          expiresAt: now + REPLAY_LEASE_POLL_MS,
        }
        await db.put(REPLAY_LEASE_STORE, externalMarker)
        db.close()
        markerWritten.resolve()
        ports[0]?.postMessage(PROOF)
      })()
    })
    await queuedReport()
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 204 }))
    vi.stubGlobal("fetch", fetchMock)
    const realSetTimeout = globalThis.setTimeout.bind(globalThis)
    vi.spyOn(globalThis, "setTimeout").mockImplementation((callback, delay, ...args) => {
      if (delay === REPLAY_LEASE_POLL_MS) waitScheduled.resolve()
      return realSetTimeout(callback, delay, ...args)
    })

    const pass = processOfflineQueues()
    await markerWritten.promise
    await waitScheduled.promise

    expect(externalMarker).toMatchObject({
      owner: "takeover-worker",
      attemptId: "takeover-attempt",
    })
    expect(fetchMock).not.toHaveBeenCalled()
    now += REPLAY_LEASE_POLL_MS + 1
    await pass

    expect(client.postMessage).toHaveBeenCalledTimes(3)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(await readPendingReports()).toEqual([])
  })

  it("rethrows the original marker-write error after a failed IndexedDB claim transaction", async () => {
    stubWindow()
    await queuedReport()
    const fetchMock = vi.fn()
    vi.stubGlobal("fetch", fetchMock)
    const markerWriteError = new Error("Active marker write failed")
    const originalPut = FakeIDBObjectStore.prototype.put
    vi.spyOn(FakeIDBObjectStore.prototype, "put").mockImplementation(function (
      this: IDBObjectStore,
      ...args: Parameters<typeof FakeIDBObjectStore.prototype.put>
    ) {
      const [value] = args
      if (
        this.name === REPLAY_LEASE_STORE &&
        typeof value === "object" &&
        value !== null &&
        (value as { id?: unknown }).id === REPLAY_ACTIVE_ATTEMPT_KEY
      ) {
        this.transaction.abort()
        throw markerWriteError
      }
      return originalPut.apply(this, args)
    })

    await expect(processOfflineQueues()).rejects.toBe(markerWriteError)

    expect(fetchMock).not.toHaveBeenCalled()
    expect(await readPendingReports()).toHaveLength(1)
  })

  it("does not commit a response or delete a successor's different attempt marker", async () => {
    stubWindow()
    await queuedReport()
    const fetchEntered = deferred<void>()
    const response = deferred<Response>()
    const fetchMock = vi.fn(() => {
      fetchEntered.resolve()
      return response.promise
    })
    vi.stubGlobal("fetch", fetchMock)

    const pass = processOfflineQueues()
    await fetchEntered.promise
    const db = await openObserver()
    const original = await db.get(REPLAY_LEASE_STORE, REPLAY_ACTIVE_ATTEMPT_KEY)
    expect(original).toMatchObject({
      owner: expect.any(String),
      attemptId: expect.any(String),
    })
    const successor = {
      ...original,
      owner: "successor-worker",
      attemptId: "successor-attempt",
    }
    await db.put(REPLAY_LEASE_STORE, successor)
    response.resolve(new Response(null, { status: 204 }))
    await pass

    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(await db.get(REPLAY_LEASE_STORE, REPLAY_ACTIVE_ATTEMPT_KEY)).toEqual(successor)
    expect(await readPendingReports()).toHaveLength(1)
    db.close()
  })

  it("keeps the other expired records once it saw its lease lapse, even if the clock reads earlier again", async () => {
    stubWindow()
    for (const name of ["first", "second"]) {
      await addRecord(
        STORES.REPORT,
        reportRecord({
          url: `/api/v1/profile/${name}`,
          method: "PATCH",
          payload: { displayName: name },
          label: `queue-race-expired-${name}`,
          idempotencyKey: `queue-race-expired-op-${name}`,
          timestamp: NOW - OTHER_SESSION_RECORD_TTL_MS,
          sessionNonce: "other-session",
        })
      )
    }
    // The clock jumps past the lease while the first record is dropped and is corrected
    // again right after that transaction: the pass must not resume on the corrected time.
    raceState.onQueueWrite = (done) => {
      now = NOW + REPLAY_LEASE_TTL_MS
      const correctClock = () => {
        now = NOW
      }
      void done.then(correctClock, correctClock)
    }

    await processOfflineQueues()

    expect(await readPendingReports()).toHaveLength(2)
    // A later pass holds a fresh lease and drops both.
    await expectConsoleWarning(
      (args) => args[1] === "Dropped expired offline record from another browser session",
      () => processOfflineQueues(),
      2
    )
    expect(await readPendingReports()).toHaveLength(0)
  })

  it("stops the pass before the next record when the slot check sees an expired lease", async () => {
    const client = stubWindow()
    await queuedReport("1")
    await queuedReport("2")
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 204 }))
    vi.stubGlobal("fetch", fetchMock)
    raceState.onSlotRead = (done) => {
      now = NOW + REPLAY_LEASE_TTL_MS
      const correctClock = () => {
        now = NOW
      }
      void done.then(correctClock, correctClock)
    }

    await processOfflineQueues()

    expect(raceState.slotReadCount).toBe(1)
    expect(client.postMessage).toHaveBeenCalledTimes(1)
    expect(fetchMock).not.toHaveBeenCalled()
    expect(await readPendingReports()).toHaveLength(2)
  })

  it("stops the pass before the next record when ownership lapses during credential renewal", async () => {
    let messageCount = 0
    const client = stubWindow((_message, ports) => {
      messageCount += 1
      if (messageCount === 2) now = NOW + REPLAY_LEASE_TTL_MS
      ports[0]?.postMessage(PROOF)
    })
    await queuedReport("1")
    await queuedReport("2")
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 204 }))
    vi.stubGlobal("fetch", fetchMock)

    await processOfflineQueues()

    expect(raceState.slotReadCount).toBe(1)
    expect(client.postMessage).toHaveBeenCalledTimes(2)
    expect(fetchMock).not.toHaveBeenCalled()
    expect(await readPendingReports()).toHaveLength(2)
  })

  it("stops the pass before the next record when the attempt claim sees an expired lease", async () => {
    const client = stubWindow()
    await queuedReport("1")
    await queuedReport("2")
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 204 }))
    vi.stubGlobal("fetch", fetchMock)
    raceState.onQueueWrite = (done) => {
      now = NOW + REPLAY_LEASE_TTL_MS
      const correctClock = () => {
        now = NOW
      }
      void done.then(correctClock, correctClock)
    }

    await processOfflineQueues()

    expect(raceState.slotReadCount).toBe(1)
    expect(client.postMessage).toHaveBeenCalledTimes(2)
    expect(fetchMock).not.toHaveBeenCalled()
    expect(await readPendingReports()).toHaveLength(2)
  })

  it("stops cleanly without throwing when the replay lease is missing at the slot check", async () => {
    const client = stubWindow()
    await queuedMutation()
    const fetchMock = vi.fn()
    vi.stubGlobal("fetch", fetchMock)
    raceState.queueSnapshotAction = "delete-lease"

    await expect(processOfflineQueues()).resolves.toBeUndefined()

    expect(client.postMessage).toHaveBeenCalledTimes(1)
    expect(fetchMock).not.toHaveBeenCalled()
    expect(await readPendingMutations()).toHaveLength(1)
  })

  it("stops before requesting credentials when another worker owns the lease at the slot check", async () => {
    const client = stubWindow()
    await queuedMutation()
    const fetchMock = vi.fn()
    vi.stubGlobal("fetch", fetchMock)
    raceState.queueSnapshotAction = "steal-lease"

    await processOfflineQueues()

    expect(client.postMessage).toHaveBeenCalledTimes(1)
    expect(fetchMock).not.toHaveBeenCalled()
    expect(await readPendingMutations()).toHaveLength(1)
  })
})
