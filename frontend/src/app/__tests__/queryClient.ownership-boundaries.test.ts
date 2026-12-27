import { QueryObserver, dehydrate, type QueryKey } from "@tanstack/react-query"
import type { PersistedClient } from "@tanstack/react-query-persist-client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { testUser } from "@/tests/mocks/handlers"
import { invalidateSessionEpoch, rotateBrowserSession } from "@/stores/sessionEpoch"
import { useAuthStore } from "@/stores/useAuthStore"

const store = vi.hoisted(() => new Map<IDBValidKey, unknown>())
const io = vi.hoisted(() => ({
  afterKeys: undefined as undefined | (() => void | Promise<void>),
  afterGet: undefined as undefined | ((key: IDBValidKey, value: unknown) => void | Promise<void>),
  keysError: undefined as Error | undefined,
  keysCalls: 0,
  setCalls: [] as Array<{ key: IDBValidKey; value: unknown }>,
  delCalls: [] as IDBValidKey[],
}))

vi.mock("idb-keyval", () => ({
  keys: async () => {
    io.keysCalls += 1
    if (io.keysError) throw io.keysError
    const result = Array.from(store.keys())
    await io.afterKeys?.()
    return result
  },
  get: async <T>(key: IDBValidKey): Promise<T | undefined> => {
    const raw = store.get(key)
    const result = raw === undefined ? undefined : structuredClone(raw)
    await io.afterGet?.(key, result)
    return result as T | undefined
  },
  set: async (key: IDBValidKey, value: unknown) => {
    const cloned = structuredClone(value)
    store.set(key, cloned)
    io.setCalls.push({ key, value: cloned })
  },
  del: async (key: IDBValidKey) => {
    io.delCalls.push(key)
    store.delete(key)
  },
  clear: async () => {
    store.clear()
  },
}))

vi.mock("@/db/purge", () => ({
  purgeOfflineDatabase: vi.fn(() => Promise.resolve()),
}))

import {
  clearQueryClient,
  createQueryClient,
  idbPersister,
  isQueryCacheIdentity,
  setQueryCacheIdentity,
} from "../queryClient"

const accountKey = (owner: string) => `reactQuery:v2:${encodeURIComponent(owner)}`

function resetIoHooks() {
  io.afterKeys = undefined
  io.afterGet = undefined
  io.keysError = undefined
}

function resetIoTracking() {
  io.keysCalls = 0
  io.setCalls.length = 0
  io.delCalls.length = 0
}

function publishAccount(id: string | null) {
  useAuthStore.setState({
    user: id === null ? null : { ...testUser, id },
    loading: false,
  })
}

async function drainQueueFor(owner: string) {
  publishAccount(owner)
  await idbPersister.removeClient()
  store.clear()
  resetIoTracking()
}

function buildSnapshot(entries: ReadonlyArray<readonly [QueryKey, unknown]>): PersistedClient {
  const source = createQueryClient()
  for (const [queryKey, data] of entries) {
    source.setQueryData(queryKey, data)
  }
  const saved: PersistedClient = {
    timestamp: Date.now(),
    buster: "1.0.0",
    clientState: dehydrate(source, { shouldDehydrateQuery: () => true }),
  }
  source.clear()
  return saved
}

function snapshotWithProfile(owner: string): PersistedClient {
  return buildSnapshot([
    [["users", "me"], { ...testUser, id: owner }],
    [["schedule"], [`schedule-${owner}`]],
  ])
}

describe("queryClient ownership and persistence boundaries", () => {
  beforeEach(() => {
    resetIoHooks()
    resetIoTracking()
    rotateBrowserSession()
    publishAccount(null)
    store.clear()
  })

  afterEach(() => {
    resetIoHooks()
    vi.useRealTimers()
    publishAccount(null)
    store.clear()
    resetIoTracking()
  })

  it("reports identity matches and whether setQueryCacheIdentity changed the committed owner", () => {
    expect(isQueryCacheIdentity(null)).toBe(true)
    expect(isQueryCacheIdentity("A")).toBe(false)

    expect(setQueryCacheIdentity("A")).toBe(true)
    expect(isQueryCacheIdentity("A")).toBe(true)
    expect(isQueryCacheIdentity("B")).toBe(false)
    expect(isQueryCacheIdentity(null)).toBe(false)

    const beforeNotify = vi.fn()
    expect(setQueryCacheIdentity("A", beforeNotify)).toBe(false)
    expect(beforeNotify).toHaveBeenCalledOnce()
  })

  it("does not recreate entries for unmounted observers or re-apply options to rebuilt live observers", () => {
    vi.useFakeTimers()
    const client = createQueryClient()
    const computeInterval = vi.fn(() => false as const)

    const unmountedObserver = new QueryObserver(client, {
      queryKey: ["unmounted-entry"],
      queryFn: async () => "unmounted",
      enabled: false,
    })
    const unsubscribeUnmounted = unmountedObserver.subscribe(() => undefined)

    const liveObserver = new QueryObserver(client, {
      queryKey: ["rebuilt-entry"],
      queryFn: async () => "live",
      initialData: "live",
      staleTime: Infinity,
      refetchInterval: computeInterval,
    })
    const unsubscribeLive = liveObserver.subscribe(() => undefined)

    try {
      expect(client.getQueryCache().find({ queryKey: ["unmounted-entry"] })).toBeDefined()
      expect(client.getQueryCache().find({ queryKey: ["rebuilt-entry"] })).toBeDefined()

      clearQueryClient(client)
      unsubscribeUnmounted()

      // Simulate React re-rendering the mounted observer onto a fresh query before the task runs.
      liveObserver.setOptions(liveObserver.options)
      const rebuildIntervalCalls = computeInterval.mock.calls.length
      expect(rebuildIntervalCalls).toBeGreaterThan(0)
      computeInterval.mockClear()

      vi.advanceTimersByTime(0)

      expect(client.getQueryCache().find({ queryKey: ["unmounted-entry"] })).toBeUndefined()
      expect(computeInterval).not.toHaveBeenCalled()
    } finally {
      unsubscribeLive()
      client.clear()
    }
  })

  it("rejects persisted snapshots with non-string buster, non-string queryHash, or malformed query.meta", async () => {
    await drainQueueFor("A")
    const valid = buildSnapshot([[["schedule"], ["valid-entry"]]])

    const badBuster = structuredClone(valid)
    Reflect.set(badBuster, "buster", 123)

    const badQueryHash = structuredClone(valid)
    Reflect.set(badQueryHash.clientState.queries[0]!, "queryHash", 456)

    const badQueryMeta = structuredClone(valid)
    Reflect.set(badQueryMeta.clientState.queries[0]!, "meta", ["not-a-record"])

    for (const malformed of [badBuster, badQueryHash, badQueryMeta]) {
      await idbPersister.persistClient(malformed)
      expect(store.size).toBe(0)

      store.set(accountKey("A"), malformed)
      await expect(idbPersister.restoreClient()).resolves.toBeUndefined()
      expect(store.has(accountKey("A"))).toBe(false)
    }
  })

  it("excludes only exact ['users', 'me'] while preserving near-miss query keys", async () => {
    await drainQueueFor("A")
    const saved = buildSnapshot([
      [["users", "me"], { ...testUser, id: "A" }],
      [["users", "me", "extra"], "extra-value"],
      [["other", "me"], "other-me-value"],
      [["users", "other"], "users-other-value"],
    ])

    await idbPersister.persistClient(saved)

    const restored = await idbPersister.restoreClient()
    expect(restored?.clientState.queries.map((query) => query.queryKey)).toEqual([
      ["users", "me", "extra"],
      ["other", "me"],
      ["users", "other"],
    ])
  })

  it("validates exact news list keys and optional cursor fields during restore", async () => {
    await drainQueueFor("A")
    const saved = buildSnapshot([
      [["news", "list", { language: "en", limit: 12 }, "extra"], "near-miss-extra-segment"],
      [["events", "list", { language: "en", limit: 12 }], "near-miss-other-domain"],
      [["news", "detail", { language: "en", limit: 12 }], "near-miss-other-kind"],
      [["news", "list", { language: "en", limit: 1 }], "malformed-limit-one"],
      [
        ["news", "list", { language: "en", limit: 12 }],
        { pages: [{ items: [] }], pageParams: [null] },
      ],
      [
        ["news", "anonymous-list", { language: "en", limit: 12 }],
        { pages: [{ items: [], cursor: null, next_cursor: 42 }], pageParams: [null] },
      ],
    ])
    store.set(accountKey("A"), saved)

    const restored = await idbPersister.restoreClient()
    expect(restored?.clientState.queries.map((query) => query.queryKey)).toEqual([
      ["news", "list", { language: "en", limit: 12 }, "extra"],
      ["events", "list", { language: "en", limit: 12 }],
      ["news", "detail", { language: "en", limit: 12 }],
      ["news", "list", { language: "en", limit: 12 }],
    ])
  })

  it("deletes non-canonical encoded owner keys even when the snapshot belongs to that decoded owner", async () => {
    await drainQueueFor("A/B")
    const nonCanonicalKey = "reactQuery:v2:A%2fB"
    store.set(nonCanonicalKey, snapshotWithProfile("A/B"))

    await expect(idbPersister.restoreClient()).resolves.toBeUndefined()
    expect(store.has(nonCanonicalKey)).toBe(false)
    expect(io.delCalls).toContain(nonCanonicalKey)
  })

  it("aborts dormant snapshot migration without writing when ownership changes during read", async () => {
    await drainQueueFor("A")
    const dormantKey = accountKey("dormant")
    store.set(dormantKey, snapshotWithProfile("dormant"))
    io.afterGet = (key) => {
      if (key === dormantKey) invalidateSessionEpoch()
    }

    await expect(idbPersister.restoreClient()).resolves.toBeUndefined()
    expect(io.setCalls).toEqual([])
    const remaining = store.get(dormantKey) as PersistedClient | undefined
    expect(remaining?.clientState.queries.map((query) => query.queryKey)).toEqual([
      ["users", "me"],
      ["schedule"],
    ])
  })

  it("does not delete a key recreated concurrently after a migration read returned undefined", async () => {
    await drainQueueFor("A")
    const dormantKey = accountKey("dormant")
    const freshSnapshot = snapshotWithProfile("dormant")
    store.set(dormantKey, freshSnapshot)

    io.afterKeys = () => {
      io.afterKeys = undefined
      store.delete(dormantKey)
    }
    io.afterGet = (key, value) => {
      if (key === dormantKey && value === undefined) {
        store.set(dormantKey, freshSnapshot)
      }
    }

    await expect(idbPersister.restoreClient()).resolves.toBeUndefined()
    expect(io.delCalls).not.toContain(dormantKey)
    expect(store.has(dormantKey)).toBe(true)
  })

  it("rejects restore before calling keys() when confirmed auth owner diverges from cacheIdentity", async () => {
    await drainQueueFor("A")
    setQueryCacheIdentity("B")
    await idbPersister.removeClient()
    resetIoTracking()

    await expect(idbPersister.restoreClient()).resolves.toBeUndefined()
    expect(io.keysCalls).toBe(0)
  })

  it("drops a valid restored snapshot when ownership changes during the final read after sanitization", async () => {
    await drainQueueFor("A")
    const ownerKey = accountKey("A")
    store.set(ownerKey, buildSnapshot([[["schedule"], ["clean-schedule"]]]))

    let ownerReads = 0
    io.afterGet = (key) => {
      if (key === ownerKey) {
        ownerReads += 1
        if (ownerReads === 2) invalidateSessionEpoch()
      }
    }

    await expect(idbPersister.restoreClient()).resolves.toBeUndefined()
    expect(ownerReads).toBe(2)
  })

  it("returns the sanitized snapshot after restore-time sanitation when added after keys()", async () => {
    await drainQueueFor("A")
    const ownerKey = accountKey("A")

    io.afterKeys = () => {
      io.afterKeys = undefined
      store.set(ownerKey, snapshotWithProfile("A"))
    }

    const restored = await idbPersister.restoreClient()
    expect(restored?.clientState.queries.map((query) => query.queryKey)).toEqual([["schedule"]])
    expect(io.setCalls).toHaveLength(1)
    expect(io.setCalls[0]?.key).toBe(ownerKey)
  })

  it("clears both queries and mutations on the restored snapshot when the account changes", async () => {
    await drainQueueFor("A")
    store.set(accountKey("A"), buildSnapshot([[["schedule"], ["schedule-a"]]]))

    const restored = await idbPersister.restoreClient()
    expect(restored?.clientState.queries.map((query) => query.queryKey)).toEqual([["schedule"]])

    publishAccount("B")

    expect(restored?.clientState).toEqual({ queries: [], mutations: [] })
  })

  it("deletes a snapshot under a malformed percent-encoded owner key even without a profile query", async () => {
    await drainQueueFor("A")
    const malformedKey = "reactQuery:v2:%E0%A4%A"
    store.set(malformedKey, buildSnapshot([]))

    await expect(idbPersister.restoreClient()).resolves.toBeUndefined()
    expect(store.has(malformedKey)).toBe(false)
    expect(io.delCalls).toContain(malformedKey)
  })

  it("deletes a snapshot keyed as null when signing out", async () => {
    await drainQueueFor("A")
    const nullOwnerKey = "reactQuery:v2:null"
    store.set(nullOwnerKey, buildSnapshot([]))

    const keysRead = new Promise<void>((resolve) => {
      io.afterKeys = resolve
    })
    publishAccount(null)
    await keysRead
    // Flush the del() calls queued after keys() resolves without advancing timers.
    for (let i = 0; i < 4; i += 1) await Promise.resolve()

    expect(store.has(nullOwnerKey)).toBe(false)
    expect(io.delCalls).toContain(nullOwnerKey)
  })

  it("rejects a snapshot whose profile witness has undefined data without throwing", async () => {
    await drainQueueFor("A")
    const ownerKey = accountKey("A")
    const snapshot = snapshotWithProfile("A")
    snapshot.clientState.queries[0]!.state.data = undefined
    store.set(ownerKey, snapshot)

    await expect(idbPersister.restoreClient()).resolves.toBeUndefined()
    expect(io.delCalls).toContain(ownerKey)
  })

  it("keeps a news list query whose filters key slot is null without throwing", async () => {
    await drainQueueFor("A")
    const ownerKey = accountKey("A")
    store.set(ownerKey, buildSnapshot([[["news", "list", null], { invalid: true }]]))

    const restored = await idbPersister.restoreClient()
    expect(restored?.clientState.queries.map((query) => query.queryKey)).toEqual([
      ["news", "list", null],
    ])
  })

  it("drops news list queries whose pages or pageParams are array-like objects", async () => {
    await drainQueueFor("A")
    const ownerKey = accountKey("A")
    store.set(
      ownerKey,
      buildSnapshot([
        [
          ["news", "list", { language: "en", limit: 10 }],
          { pages: { 0: { items: [] }, length: 1 }, pageParams: [null] },
        ],
        [
          ["news", "list", { language: "ru", limit: 10 }],
          { pages: { 0: { items: [] }, length: 1 }, pageParams: { 0: null, length: 1 } },
        ],
        [["schedule"], ["ok"]],
      ])
    )

    const restored = await idbPersister.restoreClient()
    expect(restored?.clientState.queries.map((query) => query.queryKey)).toEqual([["schedule"]])
  })
})
