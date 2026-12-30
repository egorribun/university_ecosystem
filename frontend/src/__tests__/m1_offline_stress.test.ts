import { describe, it, expect, beforeEach, afterEach, vi } from "vitest"
import { getDatabase, type AppDatabase } from "@/db"
import { createQueryClient } from "@/app/queryClient"
import type { PersistedClient } from "@tanstack/react-query-persist-client"
import { withExpectedConsole } from "@/tests/strictConsole"

describe("Milestone 1 — Adversarial Offline-First & Stress Test Suite", () => {
  beforeEach(() => {
    // Ensure structuredClone and crypto are present for offline storage tests
    if (!globalThis.structuredClone) {
      globalThis.structuredClone = (val) => JSON.parse(JSON.stringify(val))
    }
    let counter = 0
    if (globalThis.crypto) {
      vi.spyOn(globalThis.crypto, "randomUUID").mockImplementation(
        () => `00000000-0000-4000-8000-${String(++counter).padStart(12, "0")}`
      )
    }
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  describe("1. RxDB Collection Operations", () => {
    it("initializes RxDB database with schedule and messages collections", async () => {
      const db: AppDatabase = await withExpectedConsole("warn", /RxDB Open Core RxStorage/i, () =>
        getDatabase()
      )
      expect(db).toBeDefined()
      expect(db.collections.schedule).toBeDefined()
      expect(db.collections.messages).toBeDefined()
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
