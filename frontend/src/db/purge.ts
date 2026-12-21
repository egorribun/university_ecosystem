import { logError, logWarning } from "@/app/logger"

import { messagesSchema } from "./schemas/messages"
import { notesSchema } from "./schemas/notes"
import { SCHEDULE_SCHEMA_VERSION } from "./schemas/schedule"

/** Name of the application's RxDB database; every IndexedDB name below derives from it. */
export const OFFLINE_DATABASE_NAME = "university_ecosystem_rxdb"

// RxDB's Dexie storage keeps one IndexedDB database per collection, named
// `rxdb-dexie-<database>--<schema version>--<collection>`. Deleting those
// databases is the only purge that leaves no document text behind: removing
// documents only tombstones them, and the storage's own remove() merely clears
// the documents table of each collection.
const STORAGE_PREFIX = `rxdb-dexie-${OFFLINE_DATABASE_NAME}--`
// Used only where IndexedDB cannot list its databases.
const KNOWN_STORAGE_NAMES = [
  `${STORAGE_PREFIX}0--_rxdb_internal`,
  `${STORAGE_PREFIX}${messagesSchema.version}--messages`,
  `${STORAGE_PREFIX}${notesSchema.version}--notes`,
  `${STORAGE_PREFIX}${SCHEDULE_SCHEMA_VERSION}--schedule`,
]

let closeOpenDatabase: (() => Promise<void>) | null = null
let purgeInFlight: Promise<void> | null = null

/** The database module registers how to release its live instance without being imported here. */
export function registerOfflineDatabaseCloser(close: () => Promise<void>): void {
  closeOpenDatabase = close
}

/** The purge still running, if any, so a fresh database is never opened under a deletion. */
export function pendingOfflineDatabasePurge(): Promise<void> | null {
  return purgeInFlight
}

async function storageNames(): Promise<string[]> {
  if (typeof indexedDB.databases !== "function") return KNOWN_STORAGE_NAMES
  const databases = await indexedDB.databases()
  return databases
    .map(({ name }) => name)
    .filter((name): name is string => name?.startsWith(STORAGE_PREFIX) === true)
}

function deleteStorage(name: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.deleteDatabase(name)
    request.onsuccess = () => resolve()
    request.onerror = () => reject(request.error)
    // The browser finishes the deletion once the other connection closes.
    request.onblocked = () => logWarning("[offline-db] Deletion waits for an open connection", name)
  })
}

async function removeOfflineDatabase(): Promise<void> {
  try {
    await closeOpenDatabase?.()
  } catch (error) {
    logError("[offline-db] Closing the database before its purge failed", error)
  }
  let names: string[]
  try {
    names = await storageNames()
  } catch (error) {
    logError("[offline-db] Listing the offline databases failed", error)
    return
  }
  await Promise.all(
    names.map(async (name) => {
      try {
        await deleteStorage(name)
      } catch (error) {
        logError(`[offline-db] Deleting ${name} failed`, error)
      }
    })
  )
}

/**
 * Deletes the offline RxDB data of this browser, whether or not the database
 * module was loaded in this tab. Never rejects: failures are logged.
 */
export function purgeOfflineDatabase(): Promise<void> {
  const run = (purgeInFlight ?? Promise.resolve()).then(removeOfflineDatabase)
  purgeInFlight = run
  void run.finally(() => {
    if (purgeInFlight === run) purgeInFlight = null
  })
  return run
}
