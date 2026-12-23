import { createRxDatabase, type RxDatabase, addRxPlugin } from "rxdb"
import { getRxStorageDexie } from "rxdb/plugins/storage-dexie"
import { disableWarnings, RxDBDevModePlugin } from "rxdb/plugins/dev-mode"
import { wrappedValidateZSchemaStorage } from "rxdb/plugins/validate-z-schema"

import { createScheduleSchema, type ScheduleDoc } from "./schemas/schedule"
import { createNotesSchema, type NoteDoc } from "./schemas/notes"
import { createMessagesSchema, type MessageDoc } from "./schemas/messages"
import {
  offlineDatabaseName,
  pendingOfflineDatabasePurge,
  registerOfflineDatabaseCloser,
} from "./purge"

if (import.meta.env.DEV && import.meta.env.MODE !== "test") {
  // Keep the dev-mode checks but drop their console banner, which otherwise
  // repeats on every development load. Production builds never reach here.
  disableWarnings()
  addRxPlugin(RxDBDevModePlugin)
}

import type { RxCollection } from "rxdb"

export type AppCollections = {
  schedule: RxCollection<ScheduleDoc>
  notes: RxCollection<NoteDoc>
  messages: RxCollection<MessageDoc>
}

export type AppDatabase = RxDatabase<AppCollections>

let dbPromise: Promise<AppDatabase> | null = null

// A purge deletes the database from under this module, so it releases the
// instance first and the next getDatabase() opens a fresh one.
async function closeDatabase(): Promise<void> {
  const pending = dbPromise
  dbPromise = null
  const db = await pending?.catch(() => null)
  await db?.close()
}

export async function getDatabase(): Promise<AppDatabase> {
  for (let purge = pendingOfflineDatabasePurge(); purge; purge = pendingOfflineDatabasePurge()) {
    await purge
  }
  if (!dbPromise) {
    // Registered here, not while the module loads: until a database opens there is nothing to close.
    registerOfflineDatabaseCloser(closeDatabase)
    const pending: Promise<AppDatabase> = createRxDatabase<AppCollections>({
      name: offlineDatabaseName(),
      // The Ajv validator compiles with new Function, which the production CSP blocks.
      storage: wrappedValidateZSchemaStorage({ storage: getRxStorageDexie() }),
    }).then(
      async (db) => {
        try {
          await db.addCollections({
            schedule: { schema: createScheduleSchema() },
            notes: { schema: createNotesSchema() },
            messages: { schema: createMessagesSchema() },
          })
          return db
        } catch (error) {
          try {
            // Release the failed instance without deleting persisted documents.
            await db.close()
          } catch {
            // Unproven cleanup must not open another instance or replace the cause.
            throw error
          }
          if (dbPromise === pending) dbPromise = null
          throw error
        }
      },
      (error: unknown) => {
        if (dbPromise === pending) dbPromise = null
        throw error
      }
    )
    dbPromise = pending
  }
  return dbPromise
}

export async function resetDatabaseForTesting(): Promise<void> {
  // Keep the reset operation total even when initialization has not started or
  // the previous attempt rejected.  Resolving a null sentinel avoids a second
  // branch that could accidentally touch a rejected promise.
  const pending = dbPromise ?? Promise.resolve(null)
  const db = await pending.catch(() => null)
  if (db === null) {
    dbPromise = null
    return
  }

  // Await initialization before cleanup, then clear the cache regardless of
  // whether the underlying remove/close operation succeeds so a later test
  // can create a fresh database instead of reusing a half-cleaned instance.
  const dbObj = db as unknown as Record<string, unknown>
  const cleanup = [
    ...(["remove", "close"] as const).map((method) => dbObj[method]),
    async () => undefined,
  ].find((candidate): candidate is () => Promise<void> => typeof candidate === "function")!
  try {
    await cleanup.call(db)
    dbPromise = null
  } catch (_e) {
    dbPromise = null
  }
}

export type { ScheduleDoc, NoteDoc, MessageDoc }
