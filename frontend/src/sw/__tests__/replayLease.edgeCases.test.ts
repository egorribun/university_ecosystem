import { IDBFactory } from "fake-indexeddb"
import { openDB, type IDBPDatabase } from "idb"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import {
  claimReplayLease,
  renewReplayLease,
  REPLAY_ACTIVE_ATTEMPT_KEY,
  REPLAY_LEASE_KEY,
  REPLAY_LEASE_STORE,
  type ReplayActiveAttemptRecord,
  type ReplayLeaseRecord,
} from "../replayLease"
import { REPLAY_LEASE_TTL_MS, REPLAY_REQUEST_TIMEOUT_MS } from "../replayPolicy"

describe("replayLease edge cases", () => {
  let db: IDBPDatabase

  beforeEach(async () => {
    vi.stubGlobal("indexedDB", new IDBFactory())
    db = await openDB("replay-lease-edge-cases", 1, {
      upgrade(database) {
        database.createObjectStore("replay-lease", { keyPath: "id" })
      },
    })
  })

  afterEach(() => {
    db.close()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it("uses the literal object store name 'replay-lease' and active-attempt key 'active-attempt'", async () => {
    expect(REPLAY_LEASE_STORE).toBe("replay-lease")
    expect(REPLAY_ACTIVE_ATTEMPT_KEY).toBe("active-attempt")

    await expect(claimReplayLease(db, "worker-1", 1_000)).resolves.toBe(true)

    const lease = (await db.get("replay-lease", REPLAY_LEASE_KEY)) as ReplayLeaseRecord | undefined
    expect(lease).toEqual({
      id: "replay",
      owner: "worker-1",
      expiresAt: 1_000 + REPLAY_LEASE_TTL_MS,
    })

    await db.put("replay-lease", {
      id: "active-attempt",
      owner: "worker-1",
      attemptId: "attempt-1",
      expiresAt: 5_000,
    })

    await expect(renewReplayLease(db, "worker-1", 2_000)).resolves.toBe(true)

    const active = (await db.get("replay-lease", "active-attempt")) as
      ReplayActiveAttemptRecord | undefined
    expect(active).toEqual({
      id: "active-attempt",
      owner: "worker-1",
      attemptId: "attempt-1",
      expiresAt: 2_000 + REPLAY_LEASE_TTL_MS + REPLAY_REQUEST_TIMEOUT_MS,
    })
  })

  it("allows the current owner to re-claim and extend its unexpired lease while blocking others", async () => {
    await expect(claimReplayLease(db, "worker-1", 1_000)).resolves.toBe(true)

    await expect(claimReplayLease(db, "worker-1", 5_000)).resolves.toBe(true)
    const renewed = (await db.get("replay-lease", "replay")) as ReplayLeaseRecord | undefined
    expect(renewed).toEqual({
      id: "replay",
      owner: "worker-1",
      expiresAt: 5_000 + REPLAY_LEASE_TTL_MS,
    })

    await expect(claimReplayLease(db, "worker-2", 6_000)).resolves.toBe(false)
    const unchanged = (await db.get("replay-lease", "replay")) as ReplayLeaseRecord | undefined
    expect(unchanged).toEqual(renewed)
  })
})
