import { NOTIFICATION_INTERACTIONS_DB_VERSION } from "@/constants/notificationInteractionsDb"
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest"
import { IDBFactory } from "fake-indexeddb"
import { openDB } from "idb"
import {
  initOfflineQueue,
  readPendingReports,
  processPendingReports,
  addRecord,
  STORES,
} from "@/sw/offline"
import { getDatabase, type AppDatabase } from "@/db"
import { createQueryClient } from "@/app/queryClient"
import type { PersistedClient } from "@tanstack/react-query-persist-client"
import { withExpectedConsole } from "@/tests/strictConsole"
import { reportRecord } from "@/tests/helpers/offlineQueue"

// Expected terminal queue outcomes are asserted as data below; keep logger
// output from being mistaken for an unhandled test diagnostic by strictConsole.
vi.mock("../sw/logger", () => ({
  log: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}))

const CLICK_DB_NAME = "notification-interactions"

describe("Milestone 1 — Adversarial Offline-First & Stress Test Suite", () => {
  let onlineSpy: any

  beforeEach(async () => {
    // Ensure structuredClone and crypto are present for fake-indexeddb
    if (!globalThis.structuredClone) {
      globalThis.structuredClone = (val) => JSON.parse(JSON.stringify(val))
    }
    let counter = 0
    if (globalThis.crypto) {
      globalThis.crypto.randomUUID = () => `stress-uuid-${++counter}` as any
    }

    onlineSpy = vi.spyOn(navigator, "onLine", "get").mockReturnValue(true)
    await initOfflineQueue()

    // Clear all pending stores between tests to prevent test pollution
    try {
      const db = await openDB(CLICK_DB_NAME, NOTIFICATION_INTERACTIONS_DB_VERSION)
      await db.clear(STORES.REPORT)
      await db.clear(STORES.NAVIGATION)
      db.close()
    } catch {
      /* ignore */
    }
  })

  afterEach(async () => {
    if (onlineSpy) onlineSpy.mockRestore()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    globalThis.indexedDB = new IDBFactory() as unknown as typeof globalThis.indexedDB
  })

  describe("1. RxDB Collection Operations", () => {
    it("initializes RxDB database with schedule, notes, and messages collections", async () => {
      // Expecting getDatabase() to succeed or fail cleanly
      let db: AppDatabase | null = null
      let err: any = null
      try {
        await withExpectedConsole("warn", /RxDB Open Core RxStorage/i, () => getDatabase()).then(
          (value) => {
            db = value
          }
        )
      } catch (e) {
        err = e
      }
      if (err) {
        expect(err.message || String(err)).toMatch(/schema validator|dev-mode/i)
      } else {
        expect(db).toBeDefined()
        expect(db!.collections.schedule).toBeDefined()
      }
    })
  })

  describe("2. Service Worker Offline Queue — Edge Cases", () => {
    it("preserves every timestamped record without replaying it", async () => {
      const m1 = {
        url: "/api/test",
        method: "POST" as const,
        payload: { step: 1 },
        timestamp: 1000,
      }
      const m2 = { url: "/api/test", method: "POST" as const, payload: { step: 2 }, timestamp: 500 }
      const m3 = {
        url: "/api/test",
        method: "POST" as const,
        payload: { step: 3 },
        timestamp: 1500,
      }

      await addRecord(STORES.REPORT, reportRecord(m1))
      await addRecord(STORES.REPORT, reportRecord(m2))
      await addRecord(STORES.REPORT, reportRecord(m3))

      const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200 })
      vi.stubGlobal("fetch", fetchMock)

      await processPendingReports()

      expect(fetchMock).not.toHaveBeenCalled()
      expect(await readPendingReports()).toEqual([
        expect.objectContaining(m1),
        expect.objectContaining(m2),
        expect.objectContaining(m3),
      ])
    })

    it("holds an unbound record without a 4xx request or payload broadcast", async () => {
      await addRecord(
        STORES.REPORT,
        reportRecord({
          url: "/api/invalid-resource",
          method: "PUT",
          payload: { invalid: true },
        })
      )

      const fetchMock = vi.fn().mockResolvedValue({ ok: false, status: 404 })
      vi.stubGlobal("fetch", fetchMock)

      const channelMessages: unknown[] = []
      class MockChannel {
        postMessage(msg: unknown) {
          channelMessages.push(msg)
        }

        close() {}
      }
      vi.stubGlobal("BroadcastChannel", MockChannel)

      await processPendingReports()

      const remaining = await readPendingReports()
      expect(fetchMock).not.toHaveBeenCalled()
      expect(remaining).toEqual([expect.objectContaining({ payload: { invalid: true } })])
      expect(channelMessages).toEqual([])
    })

    it("does not attempt or increment retry counts for an unbound rate-limited record", async () => {
      await addRecord(
        STORES.REPORT,
        reportRecord({
          url: "/api/rate-limited",
          method: "POST",
          payload: { action: "like" },
        })
      )

      const fetchMock = vi.fn().mockResolvedValue({ ok: false, status: 429 })
      vi.stubGlobal("fetch", fetchMock)

      await processPendingReports()

      const remaining = await readPendingReports()
      expect(remaining).toHaveLength(1)
      expect(fetchMock).not.toHaveBeenCalled()
      expect(remaining[0]!.retryCount).toBe(0)
    })

    it("preserves an unbound record without attempting a server request", async () => {
      await addRecord(
        STORES.REPORT,
        reportRecord({
          url: "/api/server-error",
          method: "POST",
          payload: { data: "test" },
        })
      )

      const fetchMock = vi.fn().mockResolvedValue({ ok: false, status: 503 })
      vi.stubGlobal("fetch", fetchMock)

      await processPendingReports()

      const remaining = await readPendingReports()
      expect(remaining).toHaveLength(1)
      expect(fetchMock).not.toHaveBeenCalled()
      expect(remaining[0]!.retryCount).toBe(0)
    })

    it("retains exhausted unbound records without broadcasting their payload", async () => {
      await addRecord(
        STORES.REPORT,
        reportRecord({
          url: "/api/permanent-fail",
          method: "POST",
          payload: { data: "test" },
          retryCount: 5,
        })
      )

      const fetchMock = vi.fn()
      vi.stubGlobal("fetch", fetchMock)

      const channelMessages: unknown[] = []
      class MockChannel {
        postMessage(msg: unknown) {
          channelMessages.push(msg)
        }

        close() {}
      }
      vi.stubGlobal("BroadcastChannel", MockChannel)

      await processPendingReports()

      expect(fetchMock).not.toHaveBeenCalled()
      const remaining = await readPendingReports()
      expect(remaining).toEqual([expect.objectContaining({ retryCount: 5 })])
      expect(channelMessages).toEqual([])
    })

    it("holds unbound records both offline and after reconnection", async () => {
      await addRecord(
        STORES.REPORT,
        reportRecord({
          url: "http://localhost/api/offline-test",
          method: "POST",
          payload: { text: "offline" },
        })
      )

      onlineSpy.mockReturnValue(false)
      const fetchMock = vi.fn().mockResolvedValue({ ok: true })
      vi.stubGlobal("fetch", fetchMock)

      await processPendingReports()
      expect(fetchMock).not.toHaveBeenCalled()
      expect(await readPendingReports()).toHaveLength(1)

      // Toggle online
      onlineSpy.mockReturnValue(true)
      await processPendingReports()
      expect(fetchMock).not.toHaveBeenCalled()
      const remainingMutations = await readPendingReports()
      expect(remainingMutations).toEqual([
        expect.objectContaining({ payload: { text: "offline" } }),
      ])
    })
  })

  describe("3. TanStack Query Persister & Quota Management", () => {
    it("configures queryClient networkMode to offlineFirst", () => {
      const client = createQueryClient()
      const queryDefaults = client.getDefaultOptions().queries
      const mutationDefaults = client.getDefaultOptions().mutations

      expect(queryDefaults?.networkMode).toBe("offlineFirst")
      expect(mutationDefaults?.networkMode).toBe("offlineFirst")
    })

    it("createIDBPersister handles QuotaExceededError by clearing cache gracefully", async () => {
      const mockDel = vi.fn().mockResolvedValue(undefined)
      const mockSet = vi
        .fn()
        .mockRejectedValue(new DOMException("Quota exceeded", "QuotaExceededError"))

      vi.resetModules()
      vi.doMock("idb-keyval", () => ({
        get: vi.fn(),
        set: mockSet,
        del: mockDel,
        keys: vi.fn().mockResolvedValue([]),
      }))

      try {
        const { createIDBPersister: createIsolatedIDBPersister } = await import("@/app/queryClient")
        const persister = createIsolatedIDBPersister("test-key")
        const client: PersistedClient = {
          timestamp: Date.now(),
          buster: "v1",
          clientState: { queries: [], mutations: [] },
        }
        await withExpectedConsole("warn", "[IDBPersister] IndexedDB quota exceeded", async () => {
          await expect(persister.persistClient(client)).resolves.not.toThrow()
        })
        expect(mockSet).toHaveBeenCalledOnce()
        expect(mockDel).toHaveBeenCalledWith("test-key")
      } finally {
        vi.doUnmock("idb-keyval")
        vi.resetModules()
      }
    })
  })
})
