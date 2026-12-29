import { MessageChannel } from "node:worker_threads"
import { IDBFactory } from "fake-indexeddb"
import { openDB, type DBSchema } from "idb"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

interface WorkboxExpirationDB extends DBSchema {
  "cache-entries": {
    key: string
    value: {
      id: string
      url: string
      cacheName: string
      timestamp: number
    }
    indexes: {
      cacheName: string
      timestamp: number
    }
  }
}

const routes = vi.hoisted(
  () =>
    [] as Array<{
      match: (context: { url: URL; request: Request }) => boolean
      handle: (context: { request: Request; event: ExtendableEvent }) => Promise<Response>
    }>
)

vi.mock("workbox-routing", () => ({
  registerRoute: (
    match: (typeof routes)[number]["match"],
    handle: (typeof routes)[number]["handle"]
  ) => routes.push({ match, handle }),
}))

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

function createFailingIndexedDB() {
  return {
    open() {
      throw new DOMException("IndexedDB blocked", "SecurityError")
    },
  }
}

const entries = new Map<string, Map<string, Response>>()
let beforePut: (() => Promise<void>) | undefined

const storage = {
  async open(name: string) {
    let cache = entries.get(name)
    if (!cache) {
      cache = new Map()
      entries.set(name, cache)
    }
    return {
      async match(request: Request | string) {
        return cache.get(typeof request === "string" ? request : request.url)?.clone()
      },
      async put(request: Request, response: Response) {
        await beforePut?.()
        cache.set(request.url, response.clone())
      },
      async delete(request: Request | string) {
        return cache.delete(typeof request === "string" ? request : request.url)
      },
      async keys() {
        return [...cache.keys()].map((url) => new Request(url))
      },
    }
  },
  async keys() {
    return [...entries.keys()]
  },
  async delete(name: string) {
    return entries.delete(name)
  },
  async match(request: Request, options: { cacheName: string }) {
    return (await this.open(options.cacheName)).match(request)
  },
}

async function readMetadataCacheNames(): Promise<string[]> {
  const db = await openDB<WorkboxExpirationDB>("workbox-expiration", 1, {
    upgrade(database) {
      const store = database.createObjectStore("cache-entries", { keyPath: "id" })
      store.createIndex("cacheName", "cacheName", { unique: false })
      store.createIndex("timestamp", "timestamp", { unique: false })
    },
  })
  try {
    const rows = await db.getAll("cache-entries")
    return rows.map((row) => row.cacheName)
  } finally {
    db.close()
  }
}

let api: typeof import("../api")
let CacheExpirationCtor: typeof import("workbox-expiration").CacheExpiration
const fetchMock = vi.fn<typeof fetch>()

async function seedCache(name: string, url = "https://app.test/api/v1/private/item") {
  const cache = await storage.open(name)
  await cache.put(new Request(url), new Response("cached"))
  const expiration = new CacheExpirationCtor(name, { maxEntries: 100, maxAgeSeconds: 3600 })
  await expiration.updateTimestamp(url)
}

beforeEach(async () => {
  entries.clear()
  routes.length = 0
  beforePut = undefined
  vi.resetModules()
  vi.stubGlobal("indexedDB", new IDBFactory())
  vi.stubGlobal("MessageChannel", MessageChannel)
  vi.stubGlobal("caches", storage)
  vi.stubGlobal("self", {
    caches: storage,
    location: new URL("https://app.test/"),
    __WB_DISABLE_DEV_LOGS: true,
    clients: {
      get: async () => ({
        type: "window",
        postMessage: (_data: unknown, ports: MessagePort[]) =>
          ports[0]!.postMessage({
            sessionHash: api.getSessionHash(),
            sessionScope: api.getSessionCacheScope(),
          }),
      }),
    },
  })
  vi.stubGlobal("FetchEvent", class extends Event {})
  vi.stubGlobal("ExtendableEvent", Event)
  vi.stubGlobal("fetch", fetchMock)
  fetchMock.mockReset().mockImplementation(async () => new Response("private data"))
  const expiration = await import("workbox-expiration")
  CacheExpirationCtor = expiration.CacheExpiration
  api = await import("../api")
  api.initApiCaching()
})

afterEach(async () => {
  await api.clearSessionCaches()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe("service-worker expiration metadata cleanup", () => {
  it("removes session cache expiration metadata on clearSessionCaches while preserving unrelated caches", async () => {
    await seedCache("api-cache:hash-a:scope-1")
    await seedCache("media-private:hash-a:scope-1")
    await seedCache("fonts-cache")

    await api.clearSessionCaches()

    const cacheNames = await storage.keys()
    expect(cacheNames).not.toContain("api-cache:hash-a:scope-1")
    expect(cacheNames).not.toContain("media-private:hash-a:scope-1")
    expect(cacheNames).toContain("fonts-cache")

    const metadataCacheNames = await readMetadataCacheNames()
    expect(metadataCacheNames).not.toContain("api-cache:hash-a:scope-1")
    expect(metadataCacheNames).not.toContain("media-private:hash-a:scope-1")
    expect(metadataCacheNames).toContain("fonts-cache")
  })

  it("removes legacy cache expiration metadata on purgeLegacyCaches while preserving unrelated caches", async () => {
    await seedCache("api-cache")
    await seedCache("api-news-cache")
    await seedCache("fonts-cache")

    await api.purgeLegacyCaches()

    const cacheNames = await storage.keys()
    expect(cacheNames).not.toContain("api-cache")
    expect(cacheNames).not.toContain("api-news-cache")
    expect(cacheNames).toContain("fonts-cache")

    const metadataCacheNames = await readMetadataCacheNames()
    expect(metadataCacheNames).not.toContain("api-cache")
    expect(metadataCacheNames).not.toContain("api-news-cache")
    expect(metadataCacheNames).toContain("fonts-cache")
  })

  it("leaves no cache bucket or expiration metadata for a retired session write finishing after logout", async () => {
    api.setSessionHash("hash-b")
    const scope = api.getSessionCacheScope()
    expect(scope).toBeTruthy()
    const retiredCacheName = `api-cache:${scope}`

    const putStarted = deferred<void>()
    const releasePut = deferred<void>()
    beforePut = async () => {
      putStarted.resolve()
      await releasePut.promise
    }

    const req = new Request("https://app.test/api/v1/events/private")
    const waits: Promise<unknown>[] = []
    const event = Object.assign(new Event("fetch"), {
      clientId: "client-a",
      waitUntil: (pending: Promise<unknown>) => {
        waits.push(pending)
      },
    }) as unknown as ExtendableEvent
    const route = routes.find((item) => item.match({ url: new URL(req.url), request: req }))
    expect(route).toBeDefined()

    const responsePromise = route!.handle({ request: req, event })
    await putStarted.promise
    await api.clearSessionCaches()
    releasePut.resolve()

    await responsePromise
    await Promise.all(waits)

    expect(await storage.keys()).not.toContain(retiredCacheName)
    expect(await readMetadataCacheNames()).not.toContain(retiredCacheName)
  })

  it("delivers a 401 response and clears session caches when IndexedDB rejects", async () => {
    api.setSessionHash("hash-idb-401")
    const scope = api.getSessionCacheScope()
    expect(scope).toBeTruthy()
    await seedCache(`api-cache:${scope}`)
    await seedCache(`media-private:${scope}`)
    await seedCache("fonts-cache")

    fetchMock.mockResolvedValueOnce(new Response("unauthorized", { status: 401 }))

    try {
      vi.stubGlobal("indexedDB", createFailingIndexedDB())
      const req = new Request("https://app.test/api/v1/events/private")
      const waits: Promise<unknown>[] = []
      const event = Object.assign(new Event("fetch"), {
        clientId: "client-a",
        waitUntil: (pending: Promise<unknown>) => {
          waits.push(pending)
        },
      }) as unknown as ExtendableEvent
      const route = routes.find((item) => item.match({ url: new URL(req.url), request: req }))
      expect(route).toBeDefined()

      const response = await route!.handle({ request: req, event })
      await Promise.all(waits)

      expect(response.status).toBe(401)
      expect(api.getSessionCacheScope()).toBeNull()

      const cacheNames = await storage.keys()
      expect(cacheNames).not.toContain(`api-cache:${scope}`)
      expect(cacheNames).not.toContain(`media-private:${scope}`)
      expect(cacheNames).toContain("fonts-cache")
    } finally {
      vi.stubGlobal("indexedDB", new IDBFactory())
    }
  })

  it("completes purgeLegacyCaches and suspendSessionCaches when IndexedDB rejects", async () => {
    await seedCache("api-cache")
    await seedCache("api-news-cache")
    await seedCache("fonts-cache")

    try {
      vi.stubGlobal("indexedDB", createFailingIndexedDB())
      await expect(api.purgeLegacyCaches()).resolves.toBeUndefined()

      const legacyCacheNames = await storage.keys()
      expect(legacyCacheNames).not.toContain("api-cache")
      expect(legacyCacheNames).not.toContain("api-news-cache")
      expect(legacyCacheNames).toContain("fonts-cache")

      vi.stubGlobal("indexedDB", new IDBFactory())
      api.setSessionHash("hash-idb-suspend")
      const scope = api.getSessionCacheScope()
      expect(scope).toBeTruthy()
      await seedCache(`api-cache:${scope}`)
      await seedCache(`media-private:${scope}`)

      vi.stubGlobal("indexedDB", createFailingIndexedDB())
      await expect(api.suspendSessionCaches()).resolves.toBeUndefined()

      const sessionCacheNames = await storage.keys()
      expect(sessionCacheNames).not.toContain(`api-cache:${scope}`)
      expect(sessionCacheNames).not.toContain(`media-private:${scope}`)
      expect(sessionCacheNames).toContain("fonts-cache")
    } finally {
      vi.stubGlobal("indexedDB", new IDBFactory())
    }
  })

  it("does not hide a caches.delete failure during cache purge", async () => {
    await seedCache("api-cache:hash-del-fail:scope-1")
    const deleteSpy = vi
      .spyOn(storage, "delete")
      .mockRejectedValueOnce(new Error("cache delete failed"))

    try {
      await expect(api.clearSessionCaches()).rejects.toThrow("cache delete failed")
    } finally {
      deleteSpy.mockRestore()
    }
  })
})
