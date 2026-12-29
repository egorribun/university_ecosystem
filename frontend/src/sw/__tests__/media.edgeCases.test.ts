// Behavioral edge-case tests for sw/media.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

type RouteMatchContext = { url: URL; request: Request }
type RouteMatcher = (context: RouteMatchContext) => boolean

const registeredRoutes = vi.hoisted(() => [] as RouteMatcher[])

vi.mock("workbox-routing", () => ({
  registerRoute: (match: RouteMatcher) => {
    registeredRoutes.push(match)
  },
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

function createMemoryCaches() {
  const stores = new Map<string, Map<string, Response>>()
  const open = vi.fn(async (name: string) => {
    let store = stores.get(name)
    if (!store) {
      store = new Map()
      stores.set(name, store)
    }
    return {
      match: async (request: Request) => store.get(request.url)?.clone() ?? undefined,
      put: async (request: Request, response: Response) => {
        store.set(request.url, response.clone())
      },
      delete: async (request: Request) => store.delete(request.url),
      keys: async () => [...store.keys()].map((url) => new Request(url)),
    }
  })

  return {
    stores,
    open,
    keys: vi.fn(async () => [...stores.keys()]),
    delete: vi.fn(async (name: string) => stores.delete(name)),
    has: vi.fn(async (name: string) => stores.has(name)),
  }
}

function makeFetchEvent(clientId: string): Event {
  return Object.assign(new Event("fetch"), { clientId })
}

describe("service-worker media caching edge cases", () => {
  let api: typeof import("../api")
  let media: typeof import("../media")
  let cachesMock: ReturnType<typeof createMemoryCaches>
  let fetchMock: ReturnType<typeof vi.fn<typeof fetch>>

  beforeEach(async () => {
    registeredRoutes.length = 0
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
    await api.clearSessionCaches()
    vi.useRealTimers()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it("waits for an open identity window and stores privately after re-confirmation succeeds", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    await api.suspendSessionCaches()

    let clientReply: Record<string, unknown> = {}
    const postMessage = vi.fn(
      (_msg: unknown, ports: Array<{ postMessage: (data: unknown) => void }>) => {
        ports[0]?.postMessage(clientReply)
      }
    )
    vi.stubGlobal("self", {
      caches: cachesMock,
      location: new URL("https://app.test/"),
      clients: {
        get: vi.fn(async () => ({ type: "window", postMessage })),
      },
    })
    fetchMock.mockResolvedValueOnce(
      new Response("private-after-window", {
        status: 200,
        headers: { "Cache-Control": "private, max-age=60" },
      })
    )

    const url = "https://app.test/media/after-window.png"
    const pending = media.handleMediaRequest(url, makeFetchEvent("client-a"))
    await vi.advanceTimersByTimeAsync(0)

    expect(postMessage).toHaveBeenCalledTimes(1)
    expect(fetchMock).not.toHaveBeenCalled()

    clientReply = { sessionHash: "hash-a", sessionScope: "hash-a:scope-2" }
    api.setSessionHash("hash-a", "hash-a:scope-2")

    const response = await pending
    expect(response.status).toBe(200)
    await expect(response.text()).resolves.toBe("private-after-window")
    expect(postMessage).toHaveBeenCalledTimes(2)

    const stored = cachesMock.stores.get("media-private:hash-a:scope-2")?.get(url)
    expect(stored).toBeDefined()
    await expect(stored!.text()).resolves.toBe("private-after-window")
  })

  it("does not re-query session identity when initial confirmation fails and no window is open", async () => {
    let calls = 0
    const postMessage = vi.fn(
      (_msg: unknown, ports: Array<{ postMessage: (data: unknown) => void }>) => {
        calls += 1
        ports[0]?.postMessage(
          calls === 1 ? {} : { sessionHash: "hash-a", sessionScope: "hash-a:scope-1" }
        )
      }
    )
    vi.stubGlobal("self", {
      caches: cachesMock,
      location: new URL("https://app.test/"),
      clients: {
        get: vi.fn(async () => ({ type: "window", postMessage })),
      },
    })
    fetchMock.mockResolvedValueOnce(
      new Response("unconfirmed-private", {
        status: 200,
        headers: { "Cache-Control": "private, max-age=60" },
      })
    )

    const response = await media.handleMediaRequest(
      "https://app.test/media/no-window.png",
      makeFetchEvent("client-a")
    )

    expect(response.status).toBe(200)
    expect(postMessage).toHaveBeenCalledTimes(1)
    expect(cachesMock.stores.has("media-private:hash-a:scope-1")).toBe(false)
  })

  it("does not re-query session identity when the first confirmation already succeeded", async () => {
    api.setSessionHash("hash-a", "hash-a:scope-1")

    let calls = 0
    const postMessage = vi.fn(
      (_msg: unknown, ports: Array<{ postMessage: (data: unknown) => void }>) => {
        calls += 1
        ports[0]?.postMessage(
          calls === 1 ? { sessionHash: "hash-a", sessionScope: "hash-a:scope-1" } : {}
        )
      }
    )
    vi.stubGlobal("self", {
      caches: cachesMock,
      location: new URL("https://app.test/"),
      clients: {
        get: vi.fn(async () => ({ type: "window", postMessage })),
      },
    })
    fetchMock.mockResolvedValueOnce(
      new Response("confirmed-private", {
        status: 200,
        headers: { "Cache-Control": "private, max-age=60" },
      })
    )

    const url = "https://app.test/media/already-confirmed.png"
    const response = await media.handleMediaRequest(url, makeFetchEvent("client-a"))

    expect(response.status).toBe(200)
    expect(postMessage).toHaveBeenCalledTimes(1)
    const stored = cachesMock.stores.get("media-private:hash-a:scope-1")?.get(url)
    expect(stored).toBeDefined()
    await expect(stored!.text()).resolves.toBe("confirmed-private")
  })

  it("never opens or serves a null-scoped private cache when no confirmed private scope exists", async () => {
    const url = "https://app.test/media/unauth.png"
    const poisonedStore = new Map<string, Response>([
      [url, new Response("poisoned-null-scope", { status: 200 })],
    ])
    cachesMock.stores.set("media-private:null", poisonedStore)
    fetchMock.mockResolvedValueOnce(new Response("network-fresh", { status: 200 }))

    const response = await media.handleMediaRequest(url, makeFetchEvent("uncontrolled"))

    await expect(response.text()).resolves.toBe("network-fresh")
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(cachesMock.open).not.toHaveBeenCalledWith("media-private:null")
  })

  it("never stores a response marked both public and private in the public media cache", async () => {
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
    fetchMock.mockResolvedValueOnce(
      new Response("mixed-visibility", {
        status: 200,
        headers: { "Cache-Control": "public, private, max-age=60" },
      })
    )

    const url = "https://app.test/media/mixed-directives.png"
    const response = await media.handleMediaRequest(url, makeFetchEvent("client-a"))

    expect(response.status).toBe(200)
    expect(cachesMock.stores.get("media-public:v2")?.get(url)).toBeUndefined()
    const storedPrivate = cachesMock.stores.get("media-private:hash-a:scope-1")?.get(url)
    expect(storedPrivate).toBeDefined()
    await expect(storedPrivate!.text()).resolves.toBe("mixed-visibility")
  })

  it("excludes uppercase sensitive paths and non-image destinations from the image-cache route", () => {
    media.initMediaCaching()

    const imageMatcher = registeredRoutes[2]
    expect(imageMatcher).toBeDefined()

    const uppercaseApiImage = new Request("https://app.test/API/v1/secret.png")
    Object.defineProperty(uppercaseApiImage, "destination", { value: "image" })
    expect(imageMatcher!({ url: new URL(uppercaseApiImage.url), request: uppercaseApiImage })).toBe(
      false
    )

    const scriptRequest = new Request("https://app.test/assets/logo.png")
    Object.defineProperty(scriptRequest, "destination", { value: "script" })
    expect(imageMatcher!({ url: new URL(scriptRequest.url), request: scriptRequest })).toBe(false)

    const normalImage = new Request("https://app.test/assets/logo.png")
    Object.defineProperty(normalImage, "destination", { value: "image" })
    expect(imageMatcher!({ url: new URL(normalImage.url), request: normalImage })).toBe(true)
  })

  it("serves a public media response when cache.put throws QuotaExceededError", async () => {
    const originalOpen = cachesMock.open.getMockImplementation()!
    cachesMock.open.mockImplementation(async (name: string) => {
      const cache = await originalOpen(name)
      if (name === "media-public:v2") {
        return {
          ...cache,
          put: vi.fn(async () => {
            throw new DOMException("Quota exceeded", "QuotaExceededError")
          }),
        }
      }
      return cache
    })
    fetchMock.mockResolvedValueOnce(
      new Response("public-still-served", {
        status: 200,
        headers: { "Cache-Control": "public, max-age=60" },
      })
    )

    const response = await media.handleMediaRequest(
      "https://app.test/media/public-quota.png",
      makeFetchEvent("client-a")
    )

    expect(response.status).toBe(200)
    await expect(response.text()).resolves.toBe("public-still-served")
  })

  it("serves a private media response when cache.put throws QuotaExceededError and session remains active", async () => {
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
    const originalOpen = cachesMock.open.getMockImplementation()!
    cachesMock.open.mockImplementation(async (name: string) => {
      const cache = await originalOpen(name)
      if (name === "media-private:hash-a:scope-1") {
        return {
          ...cache,
          put: vi.fn(async () => {
            throw new DOMException("Quota exceeded", "QuotaExceededError")
          }),
        }
      }
      return cache
    })
    fetchMock.mockResolvedValueOnce(
      new Response("private-still-served", {
        status: 200,
        headers: { "Cache-Control": "private" },
      })
    )

    const response = await media.handleMediaRequest(
      "https://app.test/media/private-quota.png",
      makeFetchEvent("client-a")
    )

    expect(response.status).toBe(200)
    await expect(response.text()).resolves.toBe("private-still-served")
  })

  it("returns an error response and deletes the stale private cache when QuotaExceededError occurs after session rotation", async () => {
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
    const originalOpen = cachesMock.open.getMockImplementation()!
    cachesMock.open.mockImplementation(async (name: string) => {
      const cache = await originalOpen(name)
      if (name === "media-private:hash-a:scope-1") {
        return {
          ...cache,
          put: vi.fn(async () => {
            api.setSessionHash("hash-b", "hash-b:scope-2")
            throw new DOMException("Quota exceeded", "QuotaExceededError")
          }),
        }
      }
      return cache
    })
    fetchMock.mockResolvedValueOnce(
      new Response("rotated-private", {
        status: 200,
        headers: { "Cache-Control": "private" },
      })
    )

    const response = await media.handleMediaRequest(
      "https://app.test/media/private-quota-rotated.png",
      makeFetchEvent("client-a")
    )

    expect(response.type).toBe("error")
    expect(cachesMock.delete).toHaveBeenCalledWith("media-private:hash-a:scope-1")
  })

  it("caps the public media cache at 200 entries by evicting the oldest entry", async () => {
    for (let i = 0; i <= 200; i += 1) {
      fetchMock.mockResolvedValueOnce(
        new Response(`public-${i}`, {
          status: 200,
          headers: { "Cache-Control": "public, max-age=60" },
        })
      )
      const response = await media.handleMediaRequest(
        `https://app.test/media/public-${i}.png`,
        makeFetchEvent("client-a")
      )
      expect(response.status).toBe(200)
    }

    const publicStore = cachesMock.stores.get("media-public:v2")
    expect(publicStore?.size).toBe(200)
    expect(publicStore?.get("https://app.test/media/public-0.png")).toBeUndefined()
    expect(publicStore?.get("https://app.test/media/public-200.png")).toBeDefined()
  })

  it("caps the private media cache at 100 entries by evicting the oldest entry", async () => {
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

    for (let i = 0; i <= 100; i += 1) {
      fetchMock.mockResolvedValueOnce(
        new Response(`private-${i}`, {
          status: 200,
          headers: { "Cache-Control": "private" },
        })
      )
      const response = await media.handleMediaRequest(
        `https://app.test/media/private-${i}.png`,
        makeFetchEvent("client-a")
      )
      expect(response.status).toBe(200)
    }

    const privateStore = cachesMock.stores.get("media-private:hash-a:scope-1")
    expect(privateStore?.size).toBe(100)
    expect(privateStore?.get("https://app.test/media/private-0.png")).toBeUndefined()
    expect(privateStore?.get("https://app.test/media/private-100.png")).toBeDefined()
  })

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
      clients: { get: vi.fn(async () => ({ type: "window", postMessage })) },
    })
  }

  const seedCache = (name: string, prefix: string, count: number) => {
    const store = new Map(
      Array.from({ length: count }, (_, i) => [
        `https://app.test/media/${prefix}-${i}.png`,
        new Response(`${prefix}-${i}`, { status: 200 }),
      ])
    )
    cachesMock.stores.set(name, store)
    return store
  }

  const overrideCache = (
    target: string,
    wrap: (
      cache: Awaited<ReturnType<typeof cachesMock.open>>,
      store: Map<string, Response>
    ) => Awaited<ReturnType<typeof cachesMock.open>>
  ) => {
    const originalOpen = cachesMock.open.getMockImplementation()!
    cachesMock.open.mockImplementation(async (name: string) => {
      const cache = await originalOpen(name)
      return name === target ? wrap(cache, cachesMock.stores.get(name)!) : cache
    })
  }

  it("evicts multiple overflowing public entries in FIFO order", async () => {
    const publicStore = seedCache("media-public:v2", "public", 202)
    const deletedUrls: string[] = []
    overrideCache("media-public:v2", (cache) => ({
      ...cache,
      delete: async (request: Request) => {
        deletedUrls.push(request.url)
        return cache.delete(request)
      },
    }))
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
    expect(deletedUrls).toEqual([0, 1, 2].map((i) => `https://app.test/media/public-${i}.png`))
    expect(publicStore.get("https://app.test/media/public-3.png")).toBeDefined()
    expect(publicStore.get(url)).toBeDefined()
  })

  it("clones responses so a body-consuming cache.put leaves both readable", async () => {
    overrideCache("media-public:v2", (cache, store) => ({
      ...cache,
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
    await expect(cachesMock.stores.get("media-public:v2")?.get(url)?.text()).resolves.toBe(
      "clone-safe-body"
    )
  })

  const privCache = "media-private:hash-a:scope-1"
  it.each([
    { scope: "public", op: "keys", cacheName: "media-public:v2", header: "public, max-age=60" },
    { scope: "private", op: "keys", cacheName: privCache, header: "private" },
    { scope: "public", op: "delete", cacheName: "media-public:v2", header: "public, max-age=60" },
    { scope: "private", op: "delete", cacheName: privCache, header: "private" },
  ] as const)(
    "serves a $scope media response when cache.$op rejects",
    async ({ scope, op, cacheName, header }) => {
      if (scope === "private") confirmPrivateSession()
      if (op === "delete") seedCache(cacheName, scope, scope === "public" ? 200 : 100)
      const failingOp = vi.fn(async (): Promise<never> => {
        await Promise.resolve()
        throw new DOMException(`${op} failed`, "UnknownError")
      })
      overrideCache(cacheName, (cache) => ({
        ...cache,
        ...(op === "keys" ? { keys: failingOp } : { delete: failingOp }),
      }))
      const url = `https://app.test/media/${scope}-${op}-error.png`
      const body = `${scope}-${op}-failed`
      fetchMock.mockResolvedValueOnce(
        new Response(body, { status: 200, headers: { "Cache-Control": header } })
      )

      const response = await media.handleMediaRequest(url, makeFetchEvent("client-a"))

      expect(response.status).toBe(200)
      await expect(response.text()).resolves.toBe(body)
      expect(failingOp).toHaveBeenCalledTimes(1)
      expect(cachesMock.stores.get(cacheName)?.get(url)).toBeDefined()
    }
  )
})
