import { beforeEach, describe, expect, it, vi } from "vitest"

import { withExpectedConsole } from "@/tests/strictConsole"
import { getDatabase, resetDatabaseForTesting } from "../index"
import { pendingOfflineDatabasePurge, purgeOfflineDatabase } from "../purge"

// Spelled out: browsers already hold data under this name.
const STORAGE_PREFIX = "rxdb-dexie-university_ecosystem_rxdb--"
const PRIVATE_TEXT = "purge-probe-7f3a9c private chat text"

const openRaw = (name: string): Promise<IDBDatabase> =>
  new Promise((resolve, reject) => {
    const request = indexedDB.open(name)
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })

const readStore = (db: IDBDatabase, store: string): Promise<unknown[]> =>
  new Promise((resolve, reject) => {
    const request = db.transaction(store).objectStore(store).getAll()
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })

const databaseNames = async (prefix = ""): Promise<string[]> =>
  (await indexedDB.databases())
    .map(({ name }) => name ?? "")
    .filter((name) => name.startsWith(prefix))
    .sort()

/** Everything the application database keeps on disk, read below the RxDB layer. */
async function rawStoredText(): Promise<string> {
  let text = ""
  for (const name of await databaseNames(STORAGE_PREFIX)) {
    const db = await openRaw(name)
    for (const store of Array.from(db.objectStoreNames)) {
      text += JSON.stringify(await readStore(db, store))
    }
    db.close()
  }
  return text
}

async function createRawDatabase(name: string, record: unknown): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const request = indexedDB.open(name, 1)
    request.onupgradeneeded = () => request.result.createObjectStore("docs", { keyPath: "id" })
    request.onsuccess = () => {
      const db = request.result
      const write = db.transaction("docs", "readwrite")
      write.objectStore("docs").put(record)
      write.oncomplete = () => {
        db.close()
        resolve()
      }
      write.onerror = () => reject(write.error)
    }
    request.onerror = () => reject(request.error)
  })
}

// RxDB announces its open-core storage once per runtime.
let storageAnnounced = false
async function openOfflineDatabase() {
  if (storageAnnounced) return getDatabase()
  storageAnnounced = true
  return withExpectedConsole("warn", /RxDB Open Core RxStorage/i, () => getDatabase())
}

const privateMessage = {
  id: "message-1",
  chat_id: "chat-1",
  sender_id: "user-a",
  content: PRIVATE_TEXT,
  created_at: "2026-12-13T10:00:00.000Z",
}

beforeEach(async () => {
  await resetDatabaseForTesting()
  for (const name of await databaseNames(STORAGE_PREFIX)) {
    await new Promise<void>((resolve) => {
      indexedDB.deleteDatabase(name).onsuccess = () => resolve()
    })
  }
})

describe("purging the offline RxDB data", () => {
  it("stops reporting a purge once it has finished", async () => {
    const purging = purgeOfflineDatabase()
    expect(pendingOfflineDatabasePurge()).toBe(purging)

    await purging

    expect(pendingOfflineDatabasePurge()).toBeNull()
  })

  it("removes the stored message text that removing the documents leaves behind", async () => {
    const db = await openOfflineDatabase()
    await db.messages.insert(privateMessage)
    expect(await rawStoredText()).toContain(PRIVATE_TEXT)

    await db.messages.find().remove()
    expect(await rawStoredText()).toContain(PRIVATE_TEXT)

    await purgeOfflineDatabase()

    expect(await rawStoredText()).not.toContain(PRIVATE_TEXT)
    expect(await databaseNames(STORAGE_PREFIX)).toEqual([])
  })

  it("opens a fresh, empty database for the next account", async () => {
    const first = await openOfflineDatabase()
    await first.messages.insert(privateMessage)

    await purgeOfflineDatabase()
    const second = await openOfflineDatabase()

    expect(second).not.toBe(first)
    await expect(second.messages.find().exec()).resolves.toEqual([])
    await second.messages.insert({ ...privateMessage, content: "next account" })
    await expect(second.messages.find().exec()).resolves.toHaveLength(1)
  })

  it("holds back a database opened while a purge is running", async () => {
    const first = await openOfflineDatabase()
    await first.messages.insert(privateMessage)

    const purging = purgeOfflineDatabase()
    expect(pendingOfflineDatabasePurge()).toBe(purging)
    const reopened = getDatabase()
    await purging

    const second = await reopened
    expect(second).not.toBe(first)
    await expect(second.messages.find().exec()).resolves.toEqual([])
    expect(pendingOfflineDatabasePurge()).toBeNull()
  })

  it("runs a purge requested during another purge after it", async () => {
    const db = await openOfflineDatabase()
    await db.messages.insert(privateMessage)

    const first = purgeOfflineDatabase()
    const second = purgeOfflineDatabase()
    expect(pendingOfflineDatabasePurge()).toBe(second)
    await first
    // The earlier purge finishing must not hide the one still running behind it.
    expect(pendingOfflineDatabasePurge()).toBe(second)
    await second

    await expect(first).resolves.toBeUndefined()
    expect(await databaseNames(STORAGE_PREFIX)).toEqual([])
    expect(pendingOfflineDatabasePurge()).toBeNull()
  })

  it("works when the database module never opened a database in this tab", async () => {
    await createRawDatabase(`${STORAGE_PREFIX}0--messages`, { id: "m", content: PRIVATE_TEXT })
    await createRawDatabase("rxdb-dexie-another_database--0--messages", { id: "m" })
    await createRawDatabase("keyval-store", { id: "m" })
    expect(await rawStoredText()).toContain(PRIVATE_TEXT)

    vi.resetModules()
    const untouched = await import("../purge")
    await untouched.purgeOfflineDatabase()

    expect(await rawStoredText()).not.toContain(PRIVATE_TEXT)
    expect(await databaseNames(STORAGE_PREFIX)).toEqual([])
    expect(await databaseNames("rxdb-dexie-another_database")).toHaveLength(1)
    expect(await databaseNames("keyval-store")).toHaveLength(1)
    for (const name of ["rxdb-dexie-another_database--0--messages", "keyval-store"]) {
      indexedDB.deleteDatabase(name)
    }
  })

  it("deletes the known databases where IndexedDB cannot list them", async () => {
    const db = await openOfflineDatabase()
    await db.messages.insert(privateMessage)
    await createRawDatabase(`${STORAGE_PREFIX}0--notes`, { id: "n", text: "legacy note" })
    const realNames = await databaseNames(STORAGE_PREFIX)
    expect(realNames.length).toBeGreaterThan(0)

    Object.defineProperty(indexedDB, "databases", { value: undefined, configurable: true })
    try {
      await purgeOfflineDatabase()
    } finally {
      Reflect.deleteProperty(indexedDB, "databases")
    }

    expect(await databaseNames(STORAGE_PREFIX)).toEqual([])
    expect(await rawStoredText()).not.toContain(PRIVATE_TEXT)
  })

  it("waits for a connection that is still open and then finishes the deletion", async () => {
    const name = `${STORAGE_PREFIX}0--messages`
    await createRawDatabase(name, { id: "m", content: PRIVATE_TEXT })
    const stubborn = await openRaw(name)

    let announceBlocked!: () => void
    const blocked = new Promise<void>((resolve) => {
      announceBlocked = resolve
    })
    await withExpectedConsole(
      "warn",
      ([message]) => {
        const waiting = String(message).includes("Deletion waits for an open connection")
        if (waiting) announceBlocked()
        return waiting
      },
      async () => {
        const purging = purgeOfflineDatabase()
        await blocked
        stubborn.close()
        await purging
      }
    )

    expect(await databaseNames(STORAGE_PREFIX)).toEqual([])
  })

  it("logs a database that fails to close and still deletes the data", async () => {
    await createRawDatabase(`${STORAGE_PREFIX}0--messages`, { id: "m", content: PRIVATE_TEXT })
    vi.resetModules()
    const isolated = await import("../purge")
    isolated.registerOfflineDatabaseCloser(async () => {
      throw new Error("close failed")
    })

    await withExpectedConsole("error", /Closing the database before its purge failed/, () =>
      isolated.purgeOfflineDatabase()
    )

    expect(await databaseNames(STORAGE_PREFIX)).toEqual([])
  })

  it("logs an unlistable database set and leaves the purge settled", async () => {
    const databases = vi
      .spyOn(indexedDB, "databases")
      .mockRejectedValue(new Error("listing failed"))

    await withExpectedConsole("error", /Listing the offline databases failed/, () =>
      expect(purgeOfflineDatabase()).resolves.toBeUndefined()
    )

    databases.mockRestore()
    expect(pendingOfflineDatabasePurge()).toBeNull()
  })

  it("logs a database that cannot be deleted without blocking the others", async () => {
    await createRawDatabase(`${STORAGE_PREFIX}0--messages`, { id: "m" })
    await createRawDatabase(`${STORAGE_PREFIX}0--notes`, { id: "n" })
    const realDelete = indexedDB.deleteDatabase.bind(indexedDB)
    const deleteDatabase = vi.spyOn(indexedDB, "deleteDatabase").mockImplementation((name) => {
      if (!name.endsWith("--messages")) return realDelete(name)
      const request = new EventTarget() as IDBOpenDBRequest
      Object.defineProperty(request, "error", { value: new DOMException("denied") })
      queueMicrotask(() => request.onerror?.(new Event("error")))
      return request
    })

    await withExpectedConsole(
      "error",
      ([message]) => message === `[offline-db] Deleting ${STORAGE_PREFIX}0--messages failed`,
      () => purgeOfflineDatabase()
    )

    deleteDatabase.mockRestore()
    expect(await databaseNames(STORAGE_PREFIX)).toEqual([`${STORAGE_PREFIX}0--messages`])
  })

  it("deletes all known legacy databases without RxDB when IndexedDB cannot list them", async () => {
    const knownLegacyDatabases = [
      `${STORAGE_PREFIX}0--_rxdb_internal`,
      `${STORAGE_PREFIX}0--messages`,
      `${STORAGE_PREFIX}0--notes`,
      `${STORAGE_PREFIX}0--schedule`,
    ]
    const unrelatedDatabase = "rxdb-dexie-another_database--0--messages"
    const originalDatabases = Object.getOwnPropertyDescriptor(indexedDB, "databases")

    for (const name of knownLegacyDatabases) {
      await createRawDatabase(name, { id: "legacy", content: PRIVATE_TEXT })
    }
    await createRawDatabase(unrelatedDatabase, { id: "other", content: "unrelated" })
    expect(await databaseNames(STORAGE_PREFIX)).toEqual(knownLegacyDatabases)
    expect(await databaseNames("rxdb-dexie-another_database")).toEqual([unrelatedDatabase])

    try {
      vi.resetModules()
      const untouched = await import("../purge")
      Object.defineProperty(indexedDB, "databases", { value: undefined, configurable: true })
      try {
        await untouched.purgeOfflineDatabase()
      } finally {
        if (originalDatabases) {
          Object.defineProperty(indexedDB, "databases", originalDatabases)
        } else {
          Reflect.deleteProperty(indexedDB, "databases")
        }
      }

      expect(await databaseNames(STORAGE_PREFIX)).toEqual([])
      expect(await rawStoredText()).not.toContain(PRIVATE_TEXT)
      expect(await databaseNames("rxdb-dexie-another_database")).toEqual([unrelatedDatabase])
    } finally {
      await new Promise<void>((resolve, reject) => {
        const request = indexedDB.deleteDatabase(unrelatedDatabase)
        request.onsuccess = () => resolve()
        request.onerror = () => reject(request.error)
      })
    }
  })
})
