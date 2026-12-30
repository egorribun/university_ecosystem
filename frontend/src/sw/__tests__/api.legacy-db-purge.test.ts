import { IDBFactory } from "fake-indexeddb"
import { openDB } from "idb"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { purgeLegacyOfflineDatabase } from "../api"

const LEGACY_DB_NAME = "notification-interactions"
const LEGACY_STORE_NAME = "pending-reports"

interface FakeDeleteRequest {
  onsuccess: ((event: Event) => void) | null
  onerror: ((event: Event) => void) | null
  onblocked: ((event: IDBVersionChangeEvent) => void) | null
}

describe("purgeLegacyOfflineDatabase", () => {
  beforeEach(() => {
    vi.stubGlobal("indexedDB", new IDBFactory())
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it("deletes an existing notification-interactions database", async () => {
    const legacyDb = await openDB(LEGACY_DB_NAME, 5, {
      upgrade(db) {
        db.createObjectStore(LEGACY_STORE_NAME)
      },
    })
    legacyDb.close()

    await expect(purgeLegacyOfflineDatabase()).resolves.toBeUndefined()

    const databases = await indexedDB.databases()
    expect(databases.some((db) => db.name === LEGACY_DB_NAME)).toBe(false)

    const reopened = await openDB(LEGACY_DB_NAME)
    try {
      expect(reopened.objectStoreNames.contains(LEGACY_STORE_NAME)).toBe(false)
    } finally {
      reopened.close()
    }
  })

  it("resolves cleanly when the database does not exist", async () => {
    await expect(purgeLegacyOfflineDatabase()).resolves.toBeUndefined()
  })

  it("resolves immediately when a live connection blocks deletion", async () => {
    const openDb = await openDB(LEGACY_DB_NAME, 5, {
      upgrade(db) {
        db.createObjectStore(LEGACY_STORE_NAME)
      },
    })
    try {
      await expect(purgeLegacyOfflineDatabase()).resolves.toBeUndefined()
      const databases = await indexedDB.databases()
      expect(databases.some((db) => db.name === LEGACY_DB_NAME)).toBe(true)
    } finally {
      openDb.close()
    }
  })

  it("resolves when onblocked fires without waiting for onsuccess", async () => {
    const request: FakeDeleteRequest = {
      onsuccess: null,
      onerror: null,
      onblocked: null,
    }
    const deleteDatabase = vi.fn(() => {
      queueMicrotask(() => {
        request.onblocked?.(new Event("blocked") as IDBVersionChangeEvent)
      })
      return request as unknown as IDBOpenDBRequest
    })
    vi.stubGlobal("indexedDB", { deleteDatabase })

    await expect(purgeLegacyOfflineDatabase()).resolves.toBeUndefined()
    expect(deleteDatabase).toHaveBeenCalledWith(LEGACY_DB_NAME)
  })

  it("resolves cleanly when deleteDatabase fires onerror", async () => {
    const request: FakeDeleteRequest = {
      onsuccess: null,
      onerror: null,
      onblocked: null,
    }
    const deleteDatabase = vi.fn(() => {
      queueMicrotask(() => {
        request.onerror?.(new Event("error"))
      })
      return request as unknown as IDBOpenDBRequest
    })
    vi.stubGlobal("indexedDB", { deleteDatabase })

    await expect(purgeLegacyOfflineDatabase()).resolves.toBeUndefined()
    expect(deleteDatabase).toHaveBeenCalledWith(LEGACY_DB_NAME)
  })

  it("resolves cleanly when deleteDatabase throws synchronously", async () => {
    const deleteDatabase = vi.fn(() => {
      throw new Error("blocked")
    })
    vi.stubGlobal("indexedDB", { deleteDatabase })

    await expect(purgeLegacyOfflineDatabase()).resolves.toBeUndefined()
    expect(deleteDatabase).toHaveBeenCalledWith(LEGACY_DB_NAME)
  })

  it("resolves cleanly when indexedDB is undefined", async () => {
    vi.stubGlobal("indexedDB", undefined)

    await expect(purgeLegacyOfflineDatabase()).resolves.toBeUndefined()
  })

  it("resolves cleanly when indexedDB has no deleteDatabase method", async () => {
    vi.stubGlobal("indexedDB", {})

    await expect(purgeLegacyOfflineDatabase()).resolves.toBeUndefined()
  })
})
