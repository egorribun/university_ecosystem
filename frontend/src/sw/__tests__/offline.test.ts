import { NOTIFICATION_INTERACTIONS_DB_VERSION } from "@/constants/notificationInteractionsDb"
import { IDBFactory } from "fake-indexeddb"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  initOfflineQueue,
  storePendingNavigation,
  readPendingNavigations,
  storePendingReport,
  readPendingReports,
  sanitizeReportPayload,
  processOfflineQueues,
  addRecord,
  discardSessionRecords,
  STORES,
} from "../offline"
import { OTHER_SESSION_RECORD_TTL_MS } from "../replayPolicy"
import { reportRecord } from "@/tests/helpers/offlineQueue"
import { warn } from "../logger"

vi.mock("../logger", () => ({
  warn: vi.fn(),
  error: vi.fn(),
}))

describe("Service Worker - Offline Storage & Sync", () => {
  let onlineSpy: any

  beforeEach(async () => {
    // Reset fakeIndexedDB before each test to guarantee fresh state
    const { structuredClone } = globalThis
    // globalThis.structuredClone needs to be present, fake-indexeddb uses it
    if (!structuredClone) {
      globalThis.structuredClone = (val) => JSON.parse(JSON.stringify(val))
    }

    if (globalThis.crypto) {
      globalThis.crypto.randomUUID = () => "mocked-uuid-1234" as any
    }

    onlineSpy = vi.spyOn(navigator, "onLine", "get").mockReturnValue(true)

    await initOfflineQueue()
  })

  afterEach(async () => {
    if (onlineSpy) {
      onlineSpy.mockRestore()
    }
    vi.unstubAllGlobals()
    vi.restoreAllMocks()

    // Reset fakeIndexedDB state synchronously to avoid hangs on deleteDatabase due to locks
    globalThis.indexedDB = new IDBFactory() as unknown as typeof globalThis.indexedDB
  })

  describe("Pending Navigations", () => {
    it("can store and read pending navigations", async () => {
      const nav1 = { url: "http://localhost/dashboard", timestamp: 1000 }
      const nav2 = { url: "http://localhost/profile", timestamp: 2000 }

      await storePendingNavigation(nav1)
      await storePendingNavigation(nav2)

      const pending = await readPendingNavigations()
      expect(pending).toHaveLength(2)
      expect(pending[0]).toMatchObject(nav1)
      expect(pending[1]).toMatchObject(nav2)
    })
  })

  describe("Pending Reports & Schema", () => {
    it("always enqueues duplicate reports with an idempotency key", async () => {
      const report = {
        url: "http://localhost/news",
        reportUrl: "http://localhost/api/news",
        timestamp: 1000,
        payload: { text: "hello" },
      }

      await storePendingReport(report)
      await storePendingReport(report)

      const pending = await readPendingReports()
      expect(pending).toHaveLength(2) // Both enqueued with distinct random UUIDs
      expect(pending[0].idempotencyKey).toBe("mocked-uuid-1234")
    })

    it("always enqueues reports as POST with an idempotency key", async () => {
      await storePendingReport({
        url: "http://localhost/news",
        reportUrl: "http://localhost/api/news",
        timestamp: 1000,
      })

      const [pending] = await readPendingReports()
      expect(pending).toMatchObject({ method: "POST", idempotencyKey: "mocked-uuid-1234" })
    })

    it("creates the complete queue schema and the report index", async () => {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open(
          "notification-interactions",
          NOTIFICATION_INTERACTIONS_DB_VERSION
        )
        request.onsuccess = () => resolve(request.result)
        request.onerror = () => reject(request.error)
      })

      expect([...db.objectStoreNames]).toEqual(expect.arrayContaining(Object.values(STORES)))
      const reports = db.transaction(STORES.REPORT, "readonly").objectStore(STORES.REPORT)
      expect([...reports.indexNames]).toContain("dedupeKey")

      db.close()
    })
  })

  describe("Sanitize Report Payload", () => {
    it("strips blocked prototype keys", () => {
      const payload = {
        title: "Test",
        __proto__: { admin: true },
        nested: {
          constructor: "blocked",
          valid: 123,
        },
      }

      const sanitized: any = sanitizeReportPayload(payload)
      expect(sanitized.title).toBe("Test")
      expect(sanitized.__proto__).toBeUndefined()
      expect(sanitized.nested.constructor).toBeUndefined()
      expect(sanitized.nested.valid).toBe(123)
    })

    it("drops function-valued report fields", () => {
      const sanitized = sanitizeReportPayload({
        keep: "value",
        callback: () => "not serializable",
      }) as Record<string, unknown>

      expect(sanitized).toEqual({ keep: "value" })
      expect(sanitized).not.toHaveProperty("callback")
    })

    it("truncates arrays and caps recursion depth", () => {
      const hugeArray = Array.from({ length: 200 }, (_, i) => i)
      const sanitizedArray: any = sanitizeReportPayload(hugeArray)
      expect(sanitizedArray).toHaveLength(100) // Truncated to MAX_ARRAY_LENGTH

      // Recursive objects deeper than MAX_SANITIZE_DEPTH
      const deepObj: any = { depth: 0 }
      let cur = deepObj
      for (let i = 1; i <= 12; i++) {
        cur.next = { depth: i }
        cur = cur.next
      }

      const sanitizedDeep: any = sanitizeReportPayload(deepObj)
      let check = sanitizedDeep
      for (let i = 0; i <= 10; i++) {
        check = check.next
      }
      expect(check).toBe("[truncated]")
    })
  })

  describe("Background Sync - Processing queues", () => {
    it("retains an unbound report even when a successful response is available", async () => {
      const report = {
        url: "http://localhost/page",
        reportUrl: "http://localhost/api/report",
        timestamp: 1000,
        payload: { event: "click" },
      }

      await storePendingReport(report)

      const fetchMock = vi.fn().mockResolvedValue({ ok: true })
      vi.stubGlobal("fetch", fetchMock)

      await processOfflineQueues()

      expect(fetchMock).not.toHaveBeenCalled()

      const remaining = await readPendingReports()
      expect(remaining).toHaveLength(1)
      expect(remaining[0]).toMatchObject({ ...report, method: "POST" })
    })

    it("does not delete pending reports if fetch fails", async () => {
      const report = {
        url: "http://localhost/page",
        reportUrl: "http://localhost/api/report",
        timestamp: 1000,
        payload: { event: "click" },
      }

      await storePendingReport(report)

      // Mock failed fetch
      const fetchMock = vi.fn().mockResolvedValue({ ok: false, status: 500 })
      vi.stubGlobal("fetch", fetchMock)

      await processOfflineQueues()

      expect(fetchMock).not.toHaveBeenCalled()
      const remaining = await readPendingReports()
      expect(remaining).toHaveLength(1)
      expect(remaining[0]).toMatchObject({ ...report, method: "POST" })
    })

    it.each(["GET", "HEAD"])("retains unbound %s reports without sending", async (method) => {
      await addRecord(STORES.REPORT, {
        url: "http://localhost/page",
        reportUrl: "http://localhost/api/report",
        timestamp: 1000,
        payload: { stale: true },
        method,
      })
      const fetchMock = vi.fn().mockResolvedValue({ ok: true })
      vi.stubGlobal("fetch", fetchMock)

      await processOfflineQueues()

      expect(fetchMock).not.toHaveBeenCalled()
      expect(await readPendingReports()).toEqual([
        expect.objectContaining({ method, payload: { stale: true } }),
      ])
    })

    it("preserves idempotency keys and JSON payloads without sending", async () => {
      await storePendingReport({
        url: "http://localhost/page",
        reportUrl: "http://localhost/api/report-with-headers",
        timestamp: 1000,
        payload: { event: "click" },
      })
      const [stored] = await readPendingReports()
      const fetchMock = vi.fn().mockResolvedValue({ ok: true })
      vi.stubGlobal("fetch", fetchMock)

      await processOfflineQueues()

      expect(fetchMock).not.toHaveBeenCalled()
      expect(await readPendingReports()).toEqual([stored])
      expect(stored).toMatchObject({
        method: "POST",
        payload: { event: "click" },
        idempotencyKey: expect.any(String),
      })
    })
  })

  describe("Session binding", () => {
    it("records the supplied session nonce on navigations, reports and mutations", async () => {
      await storePendingNavigation({
        url: "http://localhost/a",
        timestamp: 1,
        sessionNonce: "session-A",
      })
      await storePendingReport({
        url: "http://localhost/a",
        reportUrl: "http://localhost/api/a",
        timestamp: 2,
        payload: { a: 1 },
        sessionNonce: "session-A",
      })
      await addRecord(
        STORES.REPORT,
        reportRecord({
          url: "http://localhost/api/m",
          method: "PATCH",
          payload: {},
          idempotencyKey: "k-session",
          timestamp: 3,
          sessionNonce: "session-A",
        })
      )

      expect(await readPendingNavigations()).toEqual([
        expect.objectContaining({ sessionNonce: "session-A" }),
      ])
      expect(await readPendingReports()).toEqual([
        expect.objectContaining({ sessionNonce: "session-A" }),
        expect.objectContaining({ sessionNonce: "session-A" }),
      ])
    })

    it("discards only the ending session's records across every replay queue", async () => {
      for (const [timestamp, sessionNonce] of [
        [1, "session-A"],
        [2, "session-B"],
      ] as const) {
        await storePendingNavigation({
          url: `http://localhost/n${timestamp}`,
          timestamp,
          sessionNonce,
        })
        await storePendingReport({
          url: `http://localhost/r${timestamp}`,
          reportUrl: `http://localhost/api/r${timestamp}`,
          timestamp,
          payload: { timestamp },
          sessionNonce,
        })
        await addRecord(
          STORES.REPORT,
          reportRecord({
            url: `http://localhost/api/m${timestamp}`,
            method: "PATCH",
            payload: { timestamp },
            idempotencyKey: `k-${sessionNonce}`,
            timestamp,
            sessionNonce,
          })
        )
      }
      await addRecord(
        STORES.REPORT,
        reportRecord({
          url: "http://localhost/api/unbound",
          method: "PATCH",
          payload: {},
          idempotencyKey: "k-unbound",
          timestamp: 3,
        })
      )

      const remaining = async () =>
        [...(await readPendingNavigations()), ...(await readPendingReports())]
          .map((record) => (record as { sessionNonce?: string | null }).sessionNonce ?? null)
          .sort()

      await discardSessionRecords("session-A")
      expect(await remaining()).toEqual([null, "session-B", "session-B", "session-B"].sort())

      await discardSessionRecords("session-A")
      expect(await remaining()).toEqual([null, "session-B", "session-B", "session-B"].sort())
    })

    it("leaves a record unbound when the caller supplies no nonce or an explicit null", async () => {
      await storePendingNavigation({ url: "http://localhost/b", timestamp: 1 })
      await storePendingReport({
        url: "http://localhost/b",
        reportUrl: "http://localhost/api/b",
        timestamp: 2,
        sessionNonce: null,
      })
      await addRecord(
        STORES.REPORT,
        reportRecord({
          url: "http://localhost/api/b",
          method: "POST",
          payload: {},
          idempotencyKey: "k-unbound",
          timestamp: 3,
        })
      )

      expect(await readPendingNavigations()).toEqual([
        expect.objectContaining({ sessionNonce: null }),
      ])
      expect(await readPendingReports()).toEqual([
        expect.objectContaining({ sessionNonce: null }),
        expect.objectContaining({ sessionNonce: null }),
      ])
    })

    it("drops an expired unbound report during replay without sending it", async () => {
      const answeringWindow = {
        postMessage: (_message: unknown, transfer: MessagePort[]) =>
          transfer[0]?.postMessage({ csrfToken: "csrf-live", sessionNonce: "session-live" }),
      }
      vi.stubGlobal("clients", { matchAll: async () => [answeringWindow] })
      const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200 })
      vi.stubGlobal("fetch", fetchMock)

      await addRecord(
        STORES.REPORT,
        reportRecord({
          url: "http://localhost/api/expired-unbound",
          method: "POST",
          payload: { stale: true },
          idempotencyKey: "k-expired-unbound",
          timestamp: Date.now() - OTHER_SESSION_RECORD_TTL_MS - 1,
          sessionNonce: null,
        })
      )

      await processOfflineQueues()

      expect(fetchMock).not.toHaveBeenCalled()
      expect(await readPendingReports()).toEqual([])
      expect(warn).toHaveBeenCalledExactlyOnceWith(
        "Dropped expired unbound offline record",
        expect.objectContaining({ store: STORES.REPORT })
      )
    })

    it("keeps a fresh unbound report during replay without sending it", async () => {
      const answeringWindow = {
        postMessage: vi.fn((_message: unknown, transfer: MessagePort[]) =>
          transfer[0]?.postMessage({ csrfToken: "csrf-live", sessionNonce: "session-live" })
        ),
      }
      vi.stubGlobal("clients", { matchAll: async () => [answeringWindow] })
      const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200 })
      vi.stubGlobal("fetch", fetchMock)
      const freshTimestamp = Date.now()

      await addRecord(
        STORES.REPORT,
        reportRecord({
          url: "http://localhost/api/fresh-unbound",
          method: "POST",
          payload: { fresh: true },
          idempotencyKey: "k-fresh-unbound",
          timestamp: freshTimestamp,
          sessionNonce: null,
        })
      )

      await processOfflineQueues()

      expect(answeringWindow.postMessage).toHaveBeenCalledOnce()
      expect(fetchMock).not.toHaveBeenCalled()
      expect(await readPendingReports()).toEqual([
        expect.objectContaining({
          idempotencyKey: "k-fresh-unbound",
          sessionNonce: null,
          timestamp: freshTimestamp,
        }),
      ])
    })
  })
})
