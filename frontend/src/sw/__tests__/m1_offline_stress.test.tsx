import { IDBFactory } from "fake-indexeddb"
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest"
import {
  initOfflineQueue,
  readPendingReports,
  processPendingReports,
  addRecord,
  STORES,
  sanitizeReportPayload,
} from "../offline"
import { reportRecord } from "@/tests/helpers/offlineQueue"

// Mock logger
vi.mock("../logger", () => ({
  log: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}))

describe("Milestone 1 — Offline Queue Adversarial Stress Tests", () => {
  let onlineSpy: MockInstance

  beforeEach(async () => {
    // Ensure structuredClone and crypto primitives exist in test environment
    if (!globalThis.structuredClone) {
      globalThis.structuredClone = (val) => JSON.parse(JSON.stringify(val))
    }
    if (globalThis.crypto) {
      let counter = 0
      globalThis.crypto.randomUUID = () => `mock-uuid-${++counter}` as any
    }

    onlineSpy = vi.spyOn(navigator, "onLine", "get").mockReturnValue(true)
    await initOfflineQueue()
  })

  afterEach(async () => {
    if (onlineSpy) onlineSpy.mockRestore()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    globalThis.indexedDB = new IDBFactory() as unknown as typeof globalThis.indexedDB
  })

  describe("1. Unbound records across worker restarts", () => {
    it("preserves unbound records across worker restarts without trying the network", async () => {
      onlineSpy.mockReturnValue(true)

      await addRecord(
        STORES.REPORT,
        reportRecord({
          url: "/api/profile/update",
          method: "PATCH",
          payload: { bio: "Updated Bio" },
          category: "profile",
        })
      )

      // Mock network failure (500 Internal Server Error)
      const fetchMock = vi.fn().mockResolvedValue({ ok: false, status: 500 })
      vi.stubGlobal("fetch", fetchMock)

      // Attempt processing
      await processPendingReports()

      // No request was made, so the stored retry count remains unchanged.
      const records1 = await readPendingReports()
      expect(records1).toHaveLength(1)
      expect(records1[0].retryCount).toBe(0)
      expect(fetchMock).not.toHaveBeenCalled()

      // Simulate SW process restart / re-init
      await initOfflineQueue()

      const records2 = await readPendingReports()
      expect(records2).toHaveLength(1)
      expect(records2).toEqual(records1)
    })

    it("preserves unbound records and retry counts across repeated holds", async () => {
      onlineSpy.mockReturnValue(true)

      await addRecord(
        STORES.REPORT,
        reportRecord({
          url: "/api/test/retry-cap",
          method: "POST",
          payload: { attempt: "max" },
          retryCount: 4,
        })
      )

      const fetchMock = vi.fn().mockResolvedValue({ ok: false, status: 500 })
      vi.stubGlobal("fetch", fetchMock)

      await processPendingReports()
      const records = await readPendingReports()
      expect(records[0].retryCount).toBe(4)

      await processPendingReports()
      const remaining = await readPendingReports()
      expect(fetchMock).not.toHaveBeenCalled()
      expect(remaining).toEqual(records)
    })
  })

  describe("3. Stress & Security Edge Cases", () => {
    it("sanitizes malicious payload structures (__proto__, deep recursion, huge arrays)", async () => {
      const maliciousPayload = {
        title: "Legit title",
        __proto__: { admin: true },
        nested: {
          constructor: "hacked",
          validField: 42,
        },
        hugeList: Array.from({ length: 150 }, (_, i) => i),
      }

      const sanitized = sanitizeReportPayload(maliciousPayload) as {
        title: string
        admin?: unknown
        nested: { validField: number }
        hugeList: number[]
      }

      expect(sanitized.title).toBe("Legit title")
      expect(sanitized.admin).toBeUndefined()
      expect(Object.prototype.hasOwnProperty.call(sanitized.nested, "constructor")).toBe(false)
      expect(sanitized.nested.validField).toBe(42)
      expect(sanitized.hugeList).toHaveLength(100) // Truncated array
    })

    it("does not send an unbound record even when a 4xx response is available", async () => {
      onlineSpy.mockReturnValue(true)

      await addRecord(
        STORES.REPORT,
        reportRecord({
          url: "/api/bad-request",
          method: "POST",
          payload: { invalid: "data" },
        })
      )

      // 400 Bad Request
      const fetchMock = vi.fn().mockResolvedValue({ ok: false, status: 400 })
      vi.stubGlobal("fetch", fetchMock)

      await processPendingReports()

      const records = await readPendingReports()
      expect(fetchMock).not.toHaveBeenCalled()
      expect(records).toEqual([expect.objectContaining({ payload: { invalid: "data" } })])
    })
  })
})
