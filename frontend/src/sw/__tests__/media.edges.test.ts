// Additional behavioral edge-case tests for sw/media.ts storeMediaResponse.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("workbox-routing", () => ({
  registerRoute: () => undefined,
}))

vi.mock("workbox-cacheable-response", () => ({
  CacheableResponsePlugin: class {},
}))

vi.mock("workbox-expiration", () => ({
  ExpirationPlugin: class {},
  CacheExpiration: class {
    delete = async () => undefined
  },
}))

vi.mock("workbox-strategies", () => ({
  CacheFirst: class {},
  StaleWhileRevalidate: class {},
}))

class TestMessageChannel {
  readonly port1: {
    onmessage: ((event: { data: unknown }) => void) | null
    close: () => void
  } = {
    onmessage: null,
    close: () => undefined,
  }

  readonly port2 = {
    postMessage: (data: unknown) => {
      queueMicrotask(() => {
        this.port1.onmessage?.({ data })
      })
    },
    close: () => undefined,
  }
}

type CacheDouble = {
  match: (request: Request) => Promise<Response | undefined>
  put: (request: Request, response: Response) => Promise<void>
  delete: (request: Request) => Promise<boolean>
  keys: () => Promise<Request[]>
}

type CacheOverride = (base: CacheDouble, store: Map<string, Response>) => CacheDouble

function createMemoryCaches() {
  const stores = new Map<string, Map<string, Response>>()
  const deletedUrls = new Map<string, string[]>()
  const overrides = new Map<string, CacheOverride>()

  const getOrCreateStore = (name: string) => {
    let store = stores.get(name)
    if (!store) {
      store = new Map()
      stores.set(name, store)
    }
    return store
  }

  const getDeletedUrls = (name: string) => {
    let urls = deletedUrls.get(name)
    if (!urls) {
      urls = []
      deletedUrls.set(name, urls)
    }
    return urls
  }

  const open = vi.fn(async (name: string) => {
    const store = getOrCreateStore(name)
    const urls = getDeletedUrls(name)
    const base: CacheDouble = {
      match: async (request: Request) => store.get(request.url)?.clone() ?? undefined,
      put: async (request: Request, response: Response) => {
        store.set(request.url, response.clone())
      },
      delete: async (request: Request) => {
        urls.push(request.url)
        return store.delete(request.url)
      },
      keys: async () => [...store.keys()].map((url) => new Request(url)),
    }
    const wrap = overrides.get(name)
    return wrap ? wrap(base, store) : base
  })

  return {
    stores,
    deletedUrls,
    overrides,
    open,
    keys: vi.fn(async () => [...stores.keys()]),
    delete: vi.fn(async (name: string) => stores.delete(name)),
    has: vi.fn(async (name: string) => stores.has(name)),
  }
}

function makeFetchEvent(clientId: string): Event {
  return Object.assign(new Event("fetch"), { clientId })
}

describe("service-worker media storage edge cases", () => {
  let api: typeof import("../api")
  let media: typeof import("../media")
  let cachesMock: ReturnType<typeof createMemoryCaches>
  let fetchMock: ReturnType<typeof vi.fn<typeof fetch>>

  const confirmPrivateSession = () => {
    api.setSessionHash("hash-a", "hash-a:scope-1")
    const postMessage = vi.fn(
      (_msg: unknown, ports: Array<{ postMessage: (data: unknown) => void }>) => {
        ports[0]?.postMessage({ sessionHash: "hash-a", sessionScope: "hash-a:scope-1" })
      }
    )
    vi.stubGlobal("self", {
      caches: cachesMock,
      location: new URL("https://app.test/"),
      clients: {
        get: vi.fn(async () => ({ type: "window", postMessage })),
      },
    })
  }

  const seedCache = (name: string, prefix: string, count: number) => {
    const store = new Map<string, Response>()
    for (let i = 0; i < count; i += 1) {
      store.set(
        `https://app.test/media/${prefix}-${i}.png`,
        new Response(`${prefix}-${i}`, { status: 200 })
      )
    }
    cachesMock.stores.set(name, store)
    return store
  }

  beforeEach(async () => {
    vi.resetModules()
    cachesMock = createMemoryCaches()
    fetchMock = vi.fn<typeof fetch>()
    vi.stubGlobal("MessageChannel", TestMessageChannel)
    vi.stubGlobal("caches", cachesMock)
    vi.stubGlobal("fetch", fetchMock)
    vi.stubGlobal("self", {
      caches: cachesMock,
      location: new URL("https://app.test/"),
      clients: {
        get: vi.fn(async () => null),
      },
    })
    api = await import("../api")
    media = await import("../media")
  })

  afterEach(async () => {
    if (api) await api.clearSessionCaches()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it("evicts multiple overflowing public entries in FIFO order", async () => {
    const publicStore = seedCache("media-public:v2", "public", 202)
    const url = "https://app.test/media/public-202.png"
    fetchMock.mockResolvedValueOnce(
      new Response("public-202", {
        status: 200,
        headers: { "Cache-Control": "public, max-age=60" },
      })
    )

    const response = await media.handleMediaRequest(url, makeFetchEvent("client-a"))

    expect(response.status).toBe(200)
    expect(publicStore.size).toBe(200)
    expect(cachesMock.deletedUrls.get("media-public:v2")).toEqual([
      "https://app.test/media/public-0.png",
      "https://app.test/media/public-1.png",
      "https://app.test/media/public-2.png",
    ])
    expect(publicStore.get("https://app.test/media/public-0.png")).toBeUndefined()
    expect(publicStore.get("https://app.test/media/public-1.png")).toBeUndefined()
    expect(publicStore.get("https://app.test/media/public-2.png")).toBeUndefined()
    expect(publicStore.get("https://app.test/media/public-3.png")).toBeDefined()
    expect(publicStore.get(url)).toBeDefined()
  })

  it("clones responses so a body-consuming cache.put leaves both readable", async () => {
    cachesMock.overrides.set("media-public:v2", (base, store) => ({
      ...base,
      put: async (request: Request, response: Response) => {
        const body = await response.text()
        store.set(
          request.url,
          new Response(body, { status: response.status, headers: response.headers })
        )
      },
    }))
    const url = "https://app.test/media/clone-check.png"
    fetchMock.mockResolvedValueOnce(
      new Response("clone-safe-body", {
        status: 200,
        headers: { "Cache-Control": "public, max-age=60" },
      })
    )

    const response = await media.handleMediaRequest(url, makeFetchEvent("client-a"))

    expect(response.status).toBe(200)
    await expect(response.text()).resolves.toBe("clone-safe-body")
    const stored = cachesMock.stores.get("media-public:v2")?.get(url)
    expect(stored).toBeDefined()
    await expect(stored?.text()).resolves.toBe("clone-safe-body")
  })

  it("serves a public media response when cache.keys rejects", async () => {
    const keysSpy = vi.fn(async () => {
      await Promise.resolve()
      throw new DOMException("Keys unavailable", "UnknownError")
    })
    cachesMock.overrides.set("media-public:v2", (base) => ({
      ...base,
      keys: keysSpy,
    }))
    const url = "https://app.test/media/public-keys-error.png"
    fetchMock.mockResolvedValueOnce(
      new Response("public-keys-failed", {
        status: 200,
        headers: { "Cache-Control": "public, max-age=60" },
      })
    )

    const response = await media.handleMediaRequest(url, makeFetchEvent("client-a"))

    expect(response.status).toBe(200)
    await expect(response.text()).resolves.toBe("public-keys-failed")
    expect(keysSpy).toHaveBeenCalledTimes(1)
    const stored = cachesMock.stores.get("media-public:v2")?.get(url)
    expect(stored).toBeDefined()
  })

  it("serves a private media response when cache.keys rejects", async () => {
    confirmPrivateSession()
    const cacheName = "media-private:hash-a:scope-1"
    const keysSpy = vi.fn(async () => {
      await Promise.resolve()
      throw new DOMException("Keys unavailable", "UnknownError")
    })
    cachesMock.overrides.set(cacheName, (base) => ({
      ...base,
      keys: keysSpy,
    }))
    const url = "https://app.test/media/private-keys-error.png"
    fetchMock.mockResolvedValueOnce(
      new Response("private-keys-failed", {
        status: 200,
        headers: { "Cache-Control": "private" },
      })
    )

    const response = await media.handleMediaRequest(url, makeFetchEvent("client-a"))

    expect(response.status).toBe(200)
    await expect(response.text()).resolves.toBe("private-keys-failed")
    expect(keysSpy).toHaveBeenCalledTimes(1)
    const stored = cachesMock.stores.get(cacheName)?.get(url)
    expect(stored).toBeDefined()
  })

  it("serves a public media response when cache.delete rejects during eviction", async () => {
    const publicStore = seedCache("media-public:v2", "public", 200)
    const deleteSpy = vi.fn(async () => {
      await Promise.resolve()
      throw new DOMException("Delete failed", "UnknownError")
    })
    cachesMock.overrides.set("media-public:v2", (base) => ({
      ...base,
      delete: deleteSpy,
    }))
    const url = "https://app.test/media/public-delete-error.png"
    fetchMock.mockResolvedValueOnce(
      new Response("public-delete-failed", {
        status: 200,
        headers: { "Cache-Control": "public, max-age=60" },
      })
    )

    const response = await media.handleMediaRequest(url, makeFetchEvent("client-a"))

    expect(response.status).toBe(200)
    await expect(response.text()).resolves.toBe("public-delete-failed")
    expect(deleteSpy).toHaveBeenCalledTimes(1)
    expect(publicStore.get(url)).toBeDefined()
  })

  it("serves a private media response when cache.delete rejects during eviction", async () => {
    confirmPrivateSession()
    const cacheName = "media-private:hash-a:scope-1"
    const privateStore = seedCache(cacheName, "private", 100)
    const deleteSpy = vi.fn(async () => {
      await Promise.resolve()
      throw new DOMException("Delete failed", "UnknownError")
    })
    cachesMock.overrides.set(cacheName, (base) => ({
      ...base,
      delete: deleteSpy,
    }))
    const url = "https://app.test/media/private-delete-error.png"
    fetchMock.mockResolvedValueOnce(
      new Response("private-delete-failed", {
        status: 200,
        headers: { "Cache-Control": "private" },
      })
    )

    const response = await media.handleMediaRequest(url, makeFetchEvent("client-a"))

    expect(response.status).toBe(200)
    await expect(response.text()).resolves.toBe("private-delete-failed")
    expect(deleteSpy).toHaveBeenCalledTimes(1)
    expect(privateStore.get(url)).toBeDefined()
  })
})
