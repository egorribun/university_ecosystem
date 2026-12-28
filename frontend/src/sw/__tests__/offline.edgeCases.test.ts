// Behavioral edge-case tests for sw/offline.ts.
import { IDBFactory, IDBObjectStore as FakeIDBObjectStore } from "fake-indexeddb"
import { openDB } from "idb"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import {
  NOTIFICATION_INTERACTIONS_DB_NAME as DB_NAME,
  NOTIFICATION_INTERACTIONS_DB_VERSION as DB_VERSION,
} from "@/constants/notificationInteractionsDb"
import {
  CSRF_REJECTED_HEADER,
  OFFLINE_DEAD_LETTER_MESSAGE_TYPE,
} from "@/constants/serviceWorkerMessages"
import { warn } from "../logger"
import {
  addRecord,
  initOfflineQueue,
  processOfflineQueues,
  readPendingReports,
  sanitizeReportPayload,
  storePendingReport,
  STORES,
  readPendingNavigations,
  storePendingNavigation,
} from "../offline"
import { REQUEST_OFFLINE_REPLAY_CREDENTIALS_V2 } from "../replayCredentials"
import { REPLAY_ACTIVE_ATTEMPT_KEY, REPLAY_LEASE_KEY, REPLAY_LEASE_STORE } from "../replayLease"
import {
  OTHER_SESSION_RECORD_TTL_MS,
  REPLAY_LEASE_POLL_MS,
  REPLAY_LEASE_RENEW_MS,
  REPLAY_LEASE_TTL_MS,
  REPLAY_MAX_ATTEMPTS,
  REPLAY_REQUEST_TIMEOUT_MS,
} from "../replayPolicy"
import { reportRecord } from "@/tests/helpers/offlineQueue"

vi.mock("../logger", () => ({ log: vi.fn(), warn: vi.fn(), error: vi.fn() }))

const NOW = 1_800_000_000_000
const SESSION = "session-edge"
const CSRF = "csrf-edge-1"
const FRESH_CSRF = "csrf-edge-2"
const ORIGIN = window.location.origin
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function createGate<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

/** A correct replay pass asks one window for credentials only a few times. */
const MAX_CREDENTIAL_REQUESTS = 4

function createWindowClient(onMessage?: (message: unknown, port: MessagePort | undefined) => void) {
  let requests = 0
  return {
    url: `${ORIGIN}/`,
    postMessage: vi.fn((message: unknown, transfer?: MessagePort[]) => {
      const port = transfer?.[0]
      requests += 1
      if (requests > MAX_CREDENTIAL_REQUESTS) {
        // A pass that keeps asking is stuck in a loop: refuse so that it stops.
        port?.postMessage(null)
        return
      }
      if (onMessage) {
        onMessage(message, port)
        return
      }
      port?.postMessage({ csrfToken: CSRF, sessionNonce: SESSION })
    }),
  }
}

function stubAnsweringWindow(
  onMessage?: (message: unknown, port: MessagePort | undefined) => void
) {
  const client = createWindowClient(onMessage)
  const matchAll = vi.fn().mockResolvedValue([client])
  vi.stubGlobal("clients", { matchAll })
  return { client, matchAll }
}

function queuedInput(overrides: Record<string, unknown> = {}) {
  return {
    url: "/api/v1/profile",
    method: "PATCH" as const,
    payload: { displayName: "Ada" },
    label: "m-edge-1",
    idempotencyKey: "idem-edge-1",
    timestamp: NOW,
    sessionNonce: SESSION,
    ...overrides,
  }
}

function responseWithUrl(
  status: number,
  options: { headers?: HeadersInit; url?: string; redirected?: boolean } = {}
) {
  const response = new Response(null, { status, headers: options.headers })
  Object.defineProperties(response, {
    url: { value: options.url ?? new URL("/api/v1/profile", ORIGIN).href },
    redirected: { value: options.redirected ?? false },
  })
  return response
}

describe("Service Worker offline queue edge cases", () => {
  let onlineSpy: ReturnType<typeof vi.spyOn>
  let clock: number

  beforeEach(async () => {
    clock = NOW
    vi.stubGlobal("indexedDB", new IDBFactory())
    onlineSpy = vi.spyOn(navigator, "onLine", "get").mockReturnValue(true)
    vi.spyOn(Date, "now").mockImplementation(() => clock)
    vi.spyOn(Math, "random").mockReturnValue(0.5)
    Object.defineProperty(navigator, "locks", { value: undefined, configurable: true })
    vi.mocked(warn).mockClear()
    await initOfflineQueue()
  })

  afterEach(() => {
    vi.clearAllTimers()
    vi.useRealTimers()
    onlineSpy.mockRestore()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    Reflect.deleteProperty(navigator, "locks")
  })

  describe("schema indexes and database connection lifecycle", () => {
    it("configures a non-unique report dedupeKey index on fresh creation", async () => {
      await addRecord(STORES.REPORT, reportRecord({ url: "/api/v1/news", dedupeKey: "dk-indexed" }))

      const db = await openDB(DB_NAME, DB_VERSION)
      try {
        const reportIndex = db.transaction(STORES.REPORT).store.index("dedupeKey")
        expect(reportIndex.unique).toBe(false)
        expect(reportIndex.keyPath).toBe("dedupeKey")
        expect(await db.getAllFromIndex(STORES.REPORT, "dedupeKey", "dk-indexed")).toHaveLength(1)
      } finally {
        db.close()
      }
    })

    it("adds a non-unique dedupeKey index with keyPath dedupeKey when upgrading a v3 report store", async () => {
      vi.stubGlobal("indexedDB", new IDBFactory())
      const legacy = await openDB(DB_NAME, 3, {
        upgrade(database) {
          database.createObjectStore(STORES.NAVIGATION, { keyPath: "id", autoIncrement: true })
          database.createObjectStore(STORES.REPORT, { keyPath: "id", autoIncrement: true })
        },
      })
      legacy.close()

      await initOfflineQueue()

      const upgraded = await openDB(DB_NAME, DB_VERSION)
      try {
        const dedupeIndex = upgraded.transaction(STORES.REPORT).store.index("dedupeKey")
        expect(dedupeIndex.keyPath).toBe("dedupeKey")
        expect(dedupeIndex.unique).toBe(false)
      } finally {
        upgraded.close()
      }

      const report = {
        url: `${ORIGIN}/news`,
        reportUrl: `${ORIGIN}/api/v1/report`,
        timestamp: NOW,
        method: "PUT",
        payload: { id: 7 },
        sessionNonce: SESSION,
      }
      await storePendingReport(report)
      await storePendingReport(report)
      expect(await readPendingReports()).toHaveLength(1)
    })

    it("closes the database connection as soon as an offline queue operation settles", async () => {
      const openedConnections: IDBDatabase[] = []
      const factory = globalThis.indexedDB
      const nativeOpen = factory.open.bind(factory)
      const openSpy = vi.spyOn(factory, "open").mockImplementation((...args) => {
        const request = nativeOpen(...args)
        request.addEventListener("success", () => {
          openedConnections.push(request.result)
        })
        return request
      })

      try {
        await readPendingReports()
        expect(openedConnections.length).toBeGreaterThan(0)
        for (const connection of openedConnections) {
          let error: unknown
          try {
            connection.transaction(STORES.NAVIGATION)
          } catch (caught) {
            error = caught
          }
          expect(error).toMatchObject({ name: "InvalidStateError" })
        }
      } finally {
        openSpy.mockRestore()
        for (const connection of openedConnections) {
          connection.close()
        }
      }
    })
  })

  describe("report deduplication, payload sanitization, and idempotency keys", () => {
    it("deduplicates identical DELETE reports", async () => {
      const report = {
        url: `${ORIGIN}/news`,
        reportUrl: `${ORIGIN}/api/v1/news/1`,
        timestamp: NOW,
        method: "DELETE",
        payload: { id: 1 },
        sessionNonce: SESSION,
      }

      await storePendingReport(report)
      await storePendingReport(report)

      const pending = await readPendingReports()
      expect(pending).toHaveLength(1)
      expect(pending[0]).toMatchObject({
        method: "DELETE",
        dedupeKey: expect.stringMatching(/^[a-f0-9]{64}$/),
      })
    })

    it("keeps idempotent reports with different payloads distinct", async () => {
      await storePendingReport({
        url: `${ORIGIN}/news`,
        reportUrl: `${ORIGIN}/api/v1/news/1`,
        timestamp: NOW,
        method: "PUT",
        payload: { step: 1 },
        sessionNonce: SESSION,
      })
      await storePendingReport({
        url: `${ORIGIN}/news`,
        reportUrl: `${ORIGIN}/api/v1/news/1`,
        timestamp: NOW,
        method: "PUT",
        payload: { step: 2 },
        sessionNonce: SESSION,
      })

      const pending = await readPendingReports()
      expect(pending).toHaveLength(2)
      expect(new Set(pending.map((item) => item.dedupeKey)).size).toBe(2)
    })

    it("strips own __proto__, constructor, and prototype keys while keeping empty-string keys", () => {
      const adversarial = JSON.parse(
        '{"__proto__":{"admin":true},"constructor":"blocked","prototype":"blocked","":"keep-empty","ok":1}'
      ) as Record<string, unknown>

      const sanitized = sanitizeReportPayload(adversarial) as Record<string, unknown>

      expect(Object.hasOwn(sanitized, "__proto__")).toBe(false)
      expect(Object.hasOwn(sanitized, "constructor")).toBe(false)
      expect(Object.hasOwn(sanitized, "prototype")).toBe(false)
      expect(sanitized[""]).toBe("keep-empty")
      expect(sanitized.ok).toBe(1)
    })

    it("truncates deeply nested arrays past MAX_SANITIZE_DEPTH", () => {
      let nested: unknown = "leaf"
      for (let depth = 0; depth < 12; depth += 1) {
        nested = [nested]
      }

      let cursor = sanitizeReportPayload(nested)
      for (let depth = 0; depth <= 10; depth += 1) {
        expect(Array.isArray(cursor)).toBe(true)
        cursor = (cursor as unknown[])[0]
      }
      expect(cursor).toBe("[truncated]")
    })

    it("generates the idempotency key of a queued POST report via crypto.randomUUID", async () => {
      await storePendingReport({
        url: "/api/v1/profile",
        reportUrl: "/api/v1/notifications/report",
        timestamp: NOW,
        sessionNonce: SESSION,
      })

      const [stored] = await readPendingReports()
      expect(stored.idempotencyKey).toMatch(UUID_PATTERN)
    })
  })

  describe("online gate, lease polling, ownership permanence, and interval cleanup", () => {
    it("skips queue replay entirely when navigator.onLine is false", async () => {
      onlineSpy.mockReturnValue(false)
      const { matchAll } = stubAnsweringWindow()
      await addRecord(STORES.REPORT, reportRecord(queuedInput()))
      const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 204 }))
      vi.stubGlobal("fetch", fetchMock)

      await processOfflineQueues()

      expect(matchAll).not.toHaveBeenCalled()
      expect(fetchMock).not.toHaveBeenCalled()
      expect(await readPendingReports()).toHaveLength(1)
    })

    it("waits REPLAY_LEASE_POLL_MS before re-checking a held lease", async () => {
      vi.useFakeTimers({
        toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"],
      })
      stubAnsweringWindow()
      await addRecord(STORES.REPORT, reportRecord(queuedInput()))
      const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 204 }))
      vi.stubGlobal("fetch", fetchMock)

      const observer = await openDB(DB_NAME, DB_VERSION)
      await observer.put(REPLAY_LEASE_STORE, {
        id: REPLAY_LEASE_KEY,
        owner: "other-worker",
        expiresAt: NOW + REPLAY_LEASE_TTL_MS,
      })

      const firstLeaseRead = createGate<void>()
      const nativeGet = FakeIDBObjectStore.prototype.get
      const getSpy = vi.spyOn(FakeIDBObjectStore.prototype, "get").mockImplementation(function (
        this: IDBObjectStore,
        key
      ) {
        const request = nativeGet.call(this, key)
        if (this.name === REPLAY_LEASE_STORE && key === REPLAY_LEASE_KEY) {
          request.addEventListener("success", () => firstLeaseRead.resolve(undefined), {
            once: true,
          })
        }
        return request
      })

      const pass = processOfflineQueues()
      try {
        await firstLeaseRead.promise
        getSpy.mockRestore()
        await observer.delete(REPLAY_LEASE_STORE, REPLAY_LEASE_KEY)

        for (let i = 0; i < 4; i += 1) {
          await observer.get(REPLAY_LEASE_STORE, REPLAY_LEASE_KEY)
        }
        await vi.advanceTimersByTimeAsync(REPLAY_LEASE_POLL_MS - 1)
        expect(await observer.get(REPLAY_LEASE_STORE, REPLAY_LEASE_KEY)).toBeUndefined()
        expect(fetchMock).not.toHaveBeenCalled()

        await vi.advanceTimersByTimeAsync(1)
        await pass

        expect(fetchMock).toHaveBeenCalledOnce()
        expect(await readPendingReports()).toEqual([])
      } finally {
        await observer.delete(REPLAY_LEASE_STORE, REPLAY_LEASE_KEY)
        await vi.advanceTimersByTimeAsync(REPLAY_LEASE_POLL_MS)
        await pass
        observer.close()
      }
    })

    it("never renews a restored lease once a heartbeat has observed ownership loss", async () => {
      vi.useFakeTimers({
        toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"],
      })
      await addRecord(STORES.REPORT, reportRecord(queuedInput()))
      const paused = createGate<void>()
      const resume = createGate<Array<ReturnType<typeof createWindowClient>>>()
      const client = createWindowClient()
      const matchAll = vi
        .fn()
        .mockResolvedValueOnce([client])
        .mockImplementationOnce(() => {
          paused.resolve(undefined)
          return resume.promise
        })
      vi.stubGlobal("clients", { matchAll })
      const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 204 }))
      vi.stubGlobal("fetch", fetchMock)

      const observer = await openDB(DB_NAME, DB_VERSION)
      const pass = processOfflineQueues()
      try {
        await paused.promise
        const lease = (await observer.get(REPLAY_LEASE_STORE, REPLAY_LEASE_KEY)) as {
          id: string
          owner: string
          expiresAt: number
        }
        expect(lease).toBeDefined()
        await observer.delete(REPLAY_LEASE_STORE, REPLAY_LEASE_KEY)

        const heartbeatChecked = createGate<void>()
        const nativeGet = FakeIDBObjectStore.prototype.get
        const getSpy = vi.spyOn(FakeIDBObjectStore.prototype, "get").mockImplementation(function (
          this: IDBObjectStore,
          key
        ) {
          const request = nativeGet.call(this, key)
          if (this.name === REPLAY_LEASE_STORE && key === REPLAY_LEASE_KEY) {
            request.addEventListener("success", () => heartbeatChecked.resolve(undefined), {
              once: true,
            })
          }
          return request
        })

        await vi.advanceTimersByTimeAsync(REPLAY_LEASE_RENEW_MS)
        await heartbeatChecked.promise
        getSpy.mockRestore()
        await observer.get(REPLAY_LEASE_STORE, REPLAY_LEASE_KEY)
        await observer.get(REPLAY_LEASE_STORE, REPLAY_LEASE_KEY)

        clock = NOW + 5_000
        await observer.put(REPLAY_LEASE_STORE, lease)
        await observer.put(REPLAY_LEASE_STORE, {
          id: REPLAY_ACTIVE_ATTEMPT_KEY,
          owner: lease.owner,
          attemptId: "preserved-marker",
          expiresAt: NOW + 1_000,
        })

        resume.resolve([client])
        await pass

        expect(fetchMock).not.toHaveBeenCalled()
        expect(await observer.get(REPLAY_LEASE_STORE, REPLAY_ACTIVE_ATTEMPT_KEY)).toEqual({
          id: REPLAY_ACTIVE_ATTEMPT_KEY,
          owner: lease.owner,
          attemptId: "preserved-marker",
          expiresAt: NOW + 1_000,
        })
      } finally {
        resume.resolve([])
        await pass
        observer.close()
      }
    })

    it("stops cleanly without opening a claim transaction after a schema upgrade closes the worker connection", async () => {
      vi.useFakeTimers({
        toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"],
      })
      await addRecord(STORES.REPORT, reportRecord(queuedInput()))
      const paused = createGate<void>()
      const resume = createGate<Array<ReturnType<typeof createWindowClient>>>()
      const client = createWindowClient()
      const matchAll = vi
        .fn()
        .mockResolvedValueOnce([client])
        .mockImplementationOnce(() => {
          paused.resolve(undefined)
          return resume.promise
        })
      vi.stubGlobal("clients", { matchAll })
      const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 204 }))
      vi.stubGlobal("fetch", fetchMock)

      const pass = processOfflineQueues()
      try {
        await paused.promise
        const upgraded = await openDB(DB_NAME, DB_VERSION + 1)
        upgraded.close()

        await vi.advanceTimersByTimeAsync(REPLAY_LEASE_RENEW_MS)
        resume.resolve([client])

        await expect(pass).resolves.toBeUndefined()
        expect(fetchMock).not.toHaveBeenCalled()
      } finally {
        resume.resolve([])
        await pass.catch(() => undefined)
      }
    })
  })

  describe("replay slot readiness, claim fencing, and stop propagation", () => {
    it("stops iterating subsequent stores when an expired other-session delete loses the lease", async () => {
      await storePendingNavigation({
        url: `${ORIGIN}/page`,
        timestamp: NOW - OTHER_SESSION_RECORD_TTL_MS,
        sessionNonce: "session-old",
      })
      await addRecord(STORES.REPORT, reportRecord(queuedInput()))

      const client = createWindowClient()
      const matchAll = vi.fn().mockImplementation(async () => {
        clock = NOW + REPLAY_LEASE_TTL_MS
        return [client]
      })
      vi.stubGlobal("clients", { matchAll })
      const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 204 }))
      vi.stubGlobal("fetch", fetchMock)

      await processOfflineQueues()

      expect(matchAll).toHaveBeenCalledOnce()
      expect(fetchMock).not.toHaveBeenCalled()
      expect(warn).not.toHaveBeenCalled()
      expect(await readPendingNavigations()).toHaveLength(1)
      expect(await readPendingReports()).toHaveLength(1)
    })

    it("stops at replayAttemptSlotReady on exact lease expiry without requesting per-record credentials", async () => {
      await addRecord(STORES.REPORT, reportRecord(queuedInput()))
      const client = createWindowClient()
      const matchAll = vi.fn().mockImplementation(async () => {
        clock = NOW + REPLAY_LEASE_TTL_MS
        return [client]
      })
      vi.stubGlobal("clients", { matchAll })
      const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 204 }))
      vi.stubGlobal("fetch", fetchMock)

      await processOfflineQueues()

      expect(matchAll).toHaveBeenCalledOnce()
      expect(fetchMock).not.toHaveBeenCalled()
      expect(await readPendingReports()).toHaveLength(1)
    })

    it("waits for a live active attempt marker before asking a window for per-record credentials", async () => {
      vi.useFakeTimers({
        toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"],
      })
      await addRecord(STORES.REPORT, reportRecord(queuedInput()))
      const markerExpiresAt = NOW + 10_000
      const observer = await openDB(DB_NAME, DB_VERSION)
      await observer.put(REPLAY_LEASE_STORE, {
        id: REPLAY_ACTIVE_ATTEMPT_KEY,
        owner: "other-worker",
        attemptId: "live-attempt",
        expiresAt: markerExpiresAt,
      })

      const firstCredentialCheck = createGate<void>()
      let credentialCalls = 0
      let askedWhileMarkerLive = false
      const client = createWindowClient()
      const matchAll = vi.fn().mockImplementation(async () => {
        credentialCalls += 1
        if (credentialCalls === 1) firstCredentialCheck.resolve(undefined)
        if (credentialCalls > 1 && clock < markerExpiresAt) {
          askedWhileMarkerLive = true
          return []
        }
        return [client]
      })
      vi.stubGlobal("clients", { matchAll })
      const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 204 }))
      vi.stubGlobal("fetch", fetchMock)

      const pass = processOfflineQueues()
      try {
        await firstCredentialCheck.promise
        for (let i = 0; i < 6; i += 1) {
          await observer.get(REPLAY_LEASE_STORE, REPLAY_LEASE_KEY)
        }
        await vi.advanceTimersByTimeAsync(REPLAY_LEASE_POLL_MS - 1)
        expect(askedWhileMarkerLive).toBe(false)
        expect(matchAll).toHaveBeenCalledOnce()
        expect(fetchMock).not.toHaveBeenCalled()

        clock = markerExpiresAt
        await vi.advanceTimersByTimeAsync(1)
        await pass

        expect(askedWhileMarkerLive).toBe(false)
        expect(fetchMock).toHaveBeenCalledOnce()
        expect(await readPendingReports()).toEqual([])
      } finally {
        clock = markerExpiresAt
        await observer.delete(REPLAY_LEASE_STORE, REPLAY_ACTIVE_ATTEMPT_KEY)
        await vi.advanceTimersByTimeAsync(REPLAY_LEASE_POLL_MS)
        await pass
        observer.close()
      }
    })

    it("dispatches immediately without polling when an active attempt marker is at exact expiry", async () => {
      vi.useFakeTimers({
        toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"],
      })
      await addRecord(STORES.REPORT, reportRecord(queuedInput()))
      const observer = await openDB(DB_NAME, DB_VERSION)
      await observer.put(REPLAY_LEASE_STORE, {
        id: REPLAY_ACTIVE_ATTEMPT_KEY,
        owner: "crashed-worker",
        attemptId: "expired-boundary",
        expiresAt: NOW,
      })

      let credentialCalls = 0
      const client = createWindowClient()
      const matchAll = vi.fn().mockImplementation(async () => {
        credentialCalls += 1
        return credentialCalls <= 2 ? [client] : []
      })
      vi.stubGlobal("clients", { matchAll })
      const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 204 }))
      vi.stubGlobal("fetch", fetchMock)

      let settled = false
      const pass = processOfflineQueues().then(() => {
        settled = true
      })
      try {
        for (let i = 0; i < 64 && !settled; i += 1) {
          await new Promise<void>((resolve) => setImmediate(resolve))
        }
        await vi.advanceTimersByTimeAsync(REPLAY_LEASE_POLL_MS - 1)
        expect(settled).toBe(true)
        expect(matchAll).toHaveBeenCalledTimes(2)
        expect(fetchMock).toHaveBeenCalledOnce()
        expect(await readPendingReports()).toEqual([])
      } finally {
        if (!settled) {
          await observer.delete(REPLAY_LEASE_STORE, REPLAY_ACTIVE_ATTEMPT_KEY)
          await vi.advanceTimersByTimeAsync(REPLAY_LEASE_POLL_MS)
          await pass
        }
        observer.close()
      }
    })

    it("refuses to send when the lease hits exact expiry during claimReplayAttempt", async () => {
      stubAnsweringWindow()
      await addRecord(STORES.REPORT, reportRecord(queuedInput()))

      const nativeGet = FakeIDBObjectStore.prototype.get
      let triggered = false
      vi.spyOn(FakeIDBObjectStore.prototype, "get").mockImplementation(function (
        this: IDBObjectStore,
        key
      ) {
        const request = nativeGet.call(this, key)
        if (
          !triggered &&
          this.name === STORES.REPORT &&
          this.transaction.mode === "readwrite" &&
          this.transaction.objectStoreNames.contains(REPLAY_LEASE_STORE)
        ) {
          triggered = true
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

      const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 204 }))
      vi.stubGlobal("fetch", fetchMock)

      await processOfflineQueues()

      expect(triggered).toBe(true)
      expect(fetchMock).not.toHaveBeenCalled()
      expect(await readPendingReports()).toHaveLength(1)
    })

    it("continues replaying subsequent records after a retryable failure commits", async () => {
      stubAnsweringWindow()
      await addRecord(
        STORES.REPORT,
        reportRecord(queuedInput({ label: "m-retry-first", idempotencyKey: "idem-first" }))
      )
      await addRecord(
        STORES.REPORT,
        reportRecord(queuedInput({ label: "m-deliver-second", idempotencyKey: "idem-second" }))
      )

      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(new Response(null, { status: 503 }))
        .mockResolvedValueOnce(new Response(null, { status: 204 }))
      vi.stubGlobal("fetch", fetchMock)

      await processOfflineQueues()

      expect(fetchMock).toHaveBeenCalledTimes(2)
      expect(await readPendingReports()).toEqual([
        expect.objectContaining({ label: "m-retry-first", retryCount: 1 }),
      ])
    })

    it.each([
      { label: "delivered", status: 204 },
      { label: "retry", status: 503 },
      { label: "dead-letter", status: 400 },
    ])(
      "stops the pass before the next record when attempt ownership is lost during a $label commit",
      async ({ status }) => {
        stubAnsweringWindow()
        await addRecord(
          STORES.REPORT,
          reportRecord(queuedInput({ label: "m-stop-1", idempotencyKey: "idem-stop-1" }))
        )
        await addRecord(
          STORES.REPORT,
          reportRecord(queuedInput({ label: "m-stop-2", idempotencyKey: "idem-stop-2" }))
        )

        const entered = createGate<void>()
        const responseGate = createGate<Response>()
        const fetchMock = vi
          .fn()
          .mockImplementationOnce(() => {
            entered.resolve(undefined)
            return responseGate.promise
          })
          .mockResolvedValue(new Response(null, { status: 204 }))
        vi.stubGlobal("fetch", fetchMock)

        const observer = await openDB(DB_NAME, DB_VERSION)
        const pass = processOfflineQueues()
        try {
          await entered.promise
          await observer.delete(REPLAY_LEASE_STORE, REPLAY_ACTIVE_ATTEMPT_KEY)
          responseGate.resolve(new Response(null, { status }))
          await pass

          expect(fetchMock).toHaveBeenCalledOnce()
          expect(await readPendingReports()).toHaveLength(2)
        } finally {
          responseGate.resolve(new Response(null, { status: 204 }))
          await pass
          observer.close()
        }
      }
    )

    it("keeps a DELETE row rewritten mid-flight from undefined to an unserializable BigInt payload", async () => {
      stubAnsweringWindow()
      await addRecord(
        STORES.REPORT,
        reportRecord(
          queuedInput({
            method: "DELETE",
            payload: undefined,
            label: "m-unserializable-rewrite",
            idempotencyKey: "idem-unserializable-rewrite",
          })
        )
      )

      const entered = createGate<void>()
      const responseGate = createGate<Response>()
      vi.stubGlobal(
        "fetch",
        vi.fn(() => {
          entered.resolve(undefined)
          return responseGate.promise
        })
      )

      const observer = await openDB(DB_NAME, DB_VERSION)
      const pass = processOfflineQueues()
      try {
        await entered.promise
        const [row] = await readPendingReports()
        await observer.put(STORES.REPORT, { ...row, payload: { big: BigInt(1) } })
        responseGate.resolve(new Response(null, { status: 204 }))
        await pass

        expect(await readPendingReports()).toEqual([
          expect.objectContaining({
            label: "m-unserializable-rewrite",
            payload: { big: BigInt(1) },
          }),
        ])
      } finally {
        responseGate.resolve(new Response(null, { status: 204 }))
        await pass
        observer.close()
      }
    })
  })

  describe("CSRF refresh revalidation, status/header checks, network dead-letter, and timeout cleanup", () => {
    it.each(["lease", "attempt"] as const)(
      "refuses the CSRF retry when the %s expires at the exact revalidation timestamp",
      async (target) => {
        await addRecord(STORES.REPORT, reportRecord(queuedInput()))
        const observer = await openDB(DB_NAME, DB_VERSION)
        stubAnsweringWindow((message, port) => {
          const msg = message as { type?: string }
          if (msg.type === REQUEST_OFFLINE_REPLAY_CREDENTIALS_V2) {
            void (async () => {
              const lease = await observer.get(REPLAY_LEASE_STORE, REPLAY_LEASE_KEY)
              const active = await observer.get(REPLAY_LEASE_STORE, REPLAY_ACTIVE_ATTEMPT_KEY)
              await observer.put(REPLAY_LEASE_STORE, {
                ...lease,
                expiresAt: target === "lease" ? NOW : NOW + 60_000,
              })
              await observer.put(REPLAY_LEASE_STORE, {
                ...active,
                expiresAt: target === "attempt" ? NOW : NOW + 60_000,
              })
              port?.postMessage({ version: 2, csrfToken: FRESH_CSRF, sessionNonce: SESSION })
            })()
            return
          }
          port?.postMessage({ csrfToken: CSRF, sessionNonce: SESSION })
        })

        const fetchMock = vi
          .fn()
          .mockResolvedValueOnce(responseWithUrl(403, { headers: { [CSRF_REJECTED_HEADER]: "1" } }))
          .mockResolvedValueOnce(new Response(null, { status: 204 }))
        vi.stubGlobal("fetch", fetchMock)

        try {
          await processOfflineQueues()
          expect(fetchMock).toHaveBeenCalledOnce()
          expect(await readPendingReports()).toHaveLength(1)
        } finally {
          observer.close()
        }
      }
    )

    it.each(["missing-lease", "missing-attempt", "foreign-attempt-owner"] as const)(
      "stops cleanly without retrying CSRF when revalidation finds %s",
      async (scenario) => {
        await storePendingMutation(mutationInput())
        const observer = await openDB(DB_NAME, DB_VERSION)
        stubAnsweringWindow((message, port) => {
          const msg = message as { type?: string }
          if (msg.type === REQUEST_OFFLINE_REPLAY_CREDENTIALS_V2) {
            void (async () => {
              if (scenario === "missing-lease") {
                await observer.delete(REPLAY_LEASE_STORE, REPLAY_LEASE_KEY)
              } else if (scenario === "missing-attempt") {
                await observer.delete(REPLAY_LEASE_STORE, REPLAY_ACTIVE_ATTEMPT_KEY)
              } else {
                const active = await observer.get(REPLAY_LEASE_STORE, REPLAY_ACTIVE_ATTEMPT_KEY)
                await observer.put(REPLAY_LEASE_STORE, {
                  ...active,
                  owner: "other-worker",
                  expiresAt: NOW + 60_000,
                })
              }
              port?.postMessage({ version: 2, csrfToken: FRESH_CSRF, sessionNonce: SESSION })
            })()
            return
          }
          port?.postMessage({ csrfToken: CSRF, sessionNonce: SESSION })
        })

        const fetchMock = vi
          .fn()
          .mockResolvedValueOnce(responseWithUrl(403, { headers: { [CSRF_REJECTED_HEADER]: "1" } }))
          .mockResolvedValueOnce(new Response(null, { status: 204 }))
        vi.stubGlobal("fetch", fetchMock)

        try {
          await expect(processOfflineQueues()).resolves.toBeUndefined()
          expect(fetchMock).toHaveBeenCalledOnce()
          expect(await readPendingMutations()).toHaveLength(1)
        } finally {
          observer.close()
        }
      }
    )

    it("extends the active attempt marker by adding REPLAY_REQUEST_TIMEOUT_MS before the CSRF retry", async () => {
      await addRecord(STORES.REPORT, reportRecord(queuedInput()))
      stubAnsweringWindow((message, port) => {
        const msg = message as { type?: string }
        if (msg.type === REQUEST_OFFLINE_REPLAY_CREDENTIALS_V2) {
          port?.postMessage({ version: 2, csrfToken: FRESH_CSRF, sessionNonce: SESSION })
          return
        }
        port?.postMessage({ csrfToken: CSRF, sessionNonce: SESSION })
      })

      const retryEntered = createGate<void>()
      const retryResponse = createGate<Response>()
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(responseWithUrl(403, { headers: { [CSRF_REJECTED_HEADER]: "1" } }))
        .mockImplementationOnce(() => {
          retryEntered.resolve(undefined)
          return retryResponse.promise
        })
      vi.stubGlobal("fetch", fetchMock)

      const observer = await openDB(DB_NAME, DB_VERSION)
      const pass = processOfflineQueues()
      try {
        await retryEntered.promise
        const active = await observer.get(REPLAY_LEASE_STORE, REPLAY_ACTIVE_ATTEMPT_KEY)
        expect(active).toMatchObject({
          expiresAt: NOW + REPLAY_LEASE_TTL_MS + REPLAY_REQUEST_TIMEOUT_MS,
        })
        retryResponse.resolve(new Response(null, { status: 204 }))
        await pass
        expect(await readPendingReports()).toEqual([])
      } finally {
        retryResponse.resolve(new Response(null, { status: 204 }))
        await pass
        observer.close()
      }
    })

    it("retries with a refreshed CSRF token when the queued URL has a hash fragment stripped from response.url", async () => {
      const { client } = stubAnsweringWindow((message, port) => {
        const msg = message as { type?: string }
        if (msg.type === REQUEST_OFFLINE_REPLAY_CREDENTIALS_V2) {
          port?.postMessage({ version: 2, csrfToken: FRESH_CSRF, sessionNonce: SESSION })
          return
        }
        port?.postMessage({ csrfToken: CSRF, sessionNonce: SESSION })
      })
      await addRecord(
        STORES.REPORT,
        reportRecord(
          queuedInput({
            url: `${ORIGIN}/api/v1/items#section-1`,
            label: "m-hash-csrf-retry",
            idempotencyKey: "idem-hash-csrf-retry",
          })
        )
      )
      const fetchMock = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(
          responseWithUrl(403, {
            url: `${ORIGIN}/api/v1/items`,
            headers: { [CSRF_REJECTED_HEADER]: "1" },
          })
        )
        .mockResolvedValueOnce(new Response(null, { status: 204 }))
      vi.stubGlobal("fetch", fetchMock)

      await processOfflineQueues()

      expect(fetchMock).toHaveBeenCalledTimes(2)
      expect(new Headers(fetchMock.mock.calls[1]?.[1]?.headers).get("X-CSRF-Token")).toBe(
        FRESH_CSRF
      )
      expect(client.postMessage).not.toHaveBeenCalledWith(
        expect.objectContaining({ type: OFFLINE_DEAD_LETTER_MESSAGE_TYPE })
      )
      expect(warn).not.toHaveBeenCalled()
      expect(await readPendingReports()).toEqual([])
    })

    it("does not treat a non-403 response with X-CSRF-Rejected: 1 as a CSRF rejection", async () => {
      const { client } = stubAnsweringWindow((message, port) => {
        const msg = message as { type?: string }
        if (msg.type === REQUEST_OFFLINE_REPLAY_CREDENTIALS_V2) {
          port?.postMessage({ version: 2, csrfToken: FRESH_CSRF, sessionNonce: SESSION })
          return
        }
        port?.postMessage({ csrfToken: CSRF, sessionNonce: SESSION })
      })
      await addRecord(STORES.REPORT, reportRecord(queuedInput()))
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(responseWithUrl(400, { headers: { [CSRF_REJECTED_HEADER]: "1" } }))
        .mockResolvedValueOnce(new Response(null, { status: 204 }))
      vi.stubGlobal("fetch", fetchMock)

      await processOfflineQueues()

      expect(fetchMock).toHaveBeenCalledOnce()
      expect(
        client.postMessage.mock.calls.some(
          ([msg]) => (msg as { type?: string }).type === REQUEST_OFFLINE_REPLAY_CREDENTIALS_V2
        )
      ).toBe(false)
      expect(await readPendingReports()).toEqual([])
    })

    it("does not treat a same-URL 403 without the X-CSRF-Rejected: 1 header as a CSRF rejection", async () => {
      const { client } = stubAnsweringWindow((message, port) => {
        const msg = message as { type?: string }
        if (msg.type === REQUEST_OFFLINE_REPLAY_CREDENTIALS_V2) {
          port?.postMessage({ version: 2, csrfToken: FRESH_CSRF, sessionNonce: SESSION })
          return
        }
        port?.postMessage({ csrfToken: CSRF, sessionNonce: SESSION })
      })
      await addRecord(STORES.REPORT, reportRecord(queuedInput()))
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(responseWithUrl(403))
        .mockResolvedValueOnce(new Response(null, { status: 204 }))
      vi.stubGlobal("fetch", fetchMock)

      await processOfflineQueues()

      expect(fetchMock).toHaveBeenCalledOnce()
      expect(
        client.postMessage.mock.calls.some(
          ([msg]) => (msg as { type?: string }).type === REQUEST_OFFLINE_REPLAY_CREDENTIALS_V2
        )
      ).toBe(false)
      expect(await readPendingReports()).toEqual([])
    })

    it("dead-letters an exhausted network failure with reason retries-exhausted:network", async () => {
      const { client } = stubAnsweringWindow()
      await addRecord(
        STORES.REPORT,
        reportRecord(
          queuedInput({
            label: "m-net-exhausted",
            retryCount: REPLAY_MAX_ATTEMPTS - 1,
          })
        )
      )
      vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("Failed to fetch")))

      await processOfflineQueues()

      expect(await readPendingReports()).toEqual([])
      expect(client.postMessage).toHaveBeenCalledWith({
        type: OFFLINE_DEAD_LETTER_MESSAGE_TYPE,
        store: STORES.REPORT,
        reason: "retries-exhausted:network",
      })
      expect(warn).toHaveBeenCalledWith(
        "Dead-lettered offline record",
        expect.objectContaining({
          store: STORES.REPORT,
          reason: "retries-exhausted:network",
        })
      )
    })

    it("clears the per-request abort timer after a replay fetch settles", async () => {
      vi.useFakeTimers({
        toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"],
      })
      stubAnsweringWindow()
      await addRecord(STORES.REPORT, reportRecord(queuedInput()))
      let capturedSignal: AbortSignal | null | undefined
      vi.stubGlobal(
        "fetch",
        vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
          capturedSignal = init?.signal
          return Promise.resolve(new Response(null, { status: 204 }))
        })
      )

      await processOfflineQueues()

      expect(capturedSignal).toBeDefined()
      vi.advanceTimersByTime(REPLAY_REQUEST_TIMEOUT_MS + 1_000)
      expect(capturedSignal?.aborted).toBe(false)
    })
  })
})
