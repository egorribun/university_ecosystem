import "fake-indexeddb/auto"
import { IDBFactory } from "fake-indexeddb"
import { MessageChannel } from "node:worker_threads"
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"
import { http, HttpResponse } from "msw"
import { SERVICE_WORKER_MESSAGE_TYPES } from "@/constants/serviceWorkerMessages"
import { server } from "@/tests/mocks/server"

const routing = vi.hoisted(() => ({
  registeredRoutes: [] as any[],
  navigationRoute: undefined as any,
}))

vi.mock("workbox-precaching", () => ({
  cleanupOutdatedCaches: vi.fn(),
  matchPrecache: vi.fn(async () => undefined),
  precacheAndRoute: vi.fn(),
  createHandlerBoundToURL: vi.fn(() => vi.fn()),
}))

vi.mock("workbox-core", () => ({
  clientsClaim: vi.fn(),
}))

vi.mock("workbox-routing", () => {
  const NavigationRouteMock = vi.fn(function (this: any, strategy: any) {
    this.strategy = strategy
    this.handler = strategy
    this.match = vi.fn(() => true)
    routing.navigationRoute = this
  })
  return {
    registerRoute: vi.fn((match, handler) => {
      if (typeof match === "object" && match !== null && !handler) {
        routing.registeredRoutes.push(match)
      } else {
        routing.registeredRoutes.push({ match, handler })
      }
    }),
    NavigationRoute: NavigationRouteMock,
  }
})

vi.mock("workbox-strategies", () => {
  const mockHandle = vi.fn(async () => new Response("mocked strategy response"))
  const MockStrategy = vi.fn(function (this: any, options: any) {
    this.handle = mockHandle
    this.plugins = options?.plugins
  })
  return {
    StaleWhileRevalidate: MockStrategy,
    CacheFirst: MockStrategy,
    NetworkFirst: MockStrategy,
    NetworkOnly: MockStrategy,
  }
})

vi.mock("workbox-expiration", () => {
  class CacheExpiration {
    updateTimestamp = vi.fn(async () => {})
    expireEntries = vi.fn(async () => {})
    delete = vi.fn(async () => {})
  }

  return {
    ExpirationPlugin: class ExpirationPluginMock {
      async cachedResponseWillBeUsed({ cachedResponse }: { cachedResponse?: Response | null }) {
        return cachedResponse ?? null
      }
    },
    CacheExpiration,
  }
})

type CacheEntryStore = Map<string, Response>

type CacheStorageMock = CacheStorage & { __store: Map<string, CacheEntryStore> }

const resolveRequestKey = (request: RequestInfo | URL): string => {
  if (typeof request === "string") return request
  if (request instanceof URL) return request.toString()
  if (request instanceof Request) return request.url
  return String(request)
}

const createCacheInstance = (store: CacheEntryStore): Cache => {
  const put = async (request: RequestInfo | URL, response: Response) => {
    store.set(resolveRequestKey(request), response.clone())
  }

  return {
    match: async (request: RequestInfo | URL) => store.get(resolveRequestKey(request)),
    matchAll: async (
      request?: RequestInfo | URL,
      _options?: CacheQueryOptions
    ): Promise<readonly Response[]> => {
      if (typeof request === "undefined") {
        return Array.from(store.values())
      }
      const match = store.get(resolveRequestKey(request))
      return match ? [match] : []
    },
    put,
    delete: async (request: RequestInfo | URL) => store.delete(resolveRequestKey(request)),
    keys: async () => Array.from(store.keys()).map((url) => new Request(url)),
    add: async (request: RequestInfo | URL) => {
      if (typeof request === "string") {
        const response = await fetch(request)
        await put(request, response)
      }
    },
    addAll: async (requests: (RequestInfo | URL)[]) => {
      await Promise.all(requests.map((entry) => put(entry, new Response(null))))
    },
  } as Cache
}

const createCacheStorageMock = (): CacheStorageMock => {
  const cacheStore = new Map<string, CacheEntryStore>()
  const ensureStore = (name: string) => {
    let store = cacheStore.get(name)
    if (!store) {
      store = new Map<string, Response>()
      cacheStore.set(name, store)
    }
    return store
  }

  return {
    __store: cacheStore,
    match: async (request: RequestInfo | URL) => {
      const key = resolveRequestKey(request)
      for (const store of cacheStore.values()) {
        if (store.has(key)) {
          return store.get(key)
        }
      }
      return undefined
    },
    has: async (name: string) => cacheStore.has(name),
    open: async (name: string) => createCacheInstance(ensureStore(name)),
    delete: async (name: string) => cacheStore.delete(name),
    keys: async () => Array.from(cacheStore.keys()),
  }
}

type TestServiceWorkerScope = ServiceWorkerGlobalScope &
  typeof globalThis & {
    clients: {
      matchAll: ReturnType<typeof vi.fn>
      openWindow?: (url: string | URL) => Promise<WindowClient | null>
    }
    navigator: Navigator & { setOnline: (value: boolean) => void }
    caches: CacheStorageMock
  }

const createServiceWorkerScope = () => {
  const listeners = new Map<string, ((event: Event) => void)[]>()

  let online = true
  const navigator = Object.assign(Object.create(null), {
    sendBeacon: undefined,
    setOnline: (value: boolean) => {
      online = value
    },
  }) as Navigator & { setOnline: (value: boolean) => void }

  Object.defineProperty(navigator, "onLine", {
    configurable: true,
    get: () => online,
  })

  const caches = createCacheStorageMock()

  const scope: TestServiceWorkerScope = Object.assign(Object.create(null), {
    __WB_MANIFEST: [],
    addEventListener: vi.fn(<T extends Event>(type: string, listener: (event: T) => void) => {
      const existing = listeners.get(type) ?? []
      existing.push(listener as (event: Event) => void)
      listeners.set(type, existing)
    }),
    clients: {
      matchAll: vi.fn(async () => []),
      openWindow: undefined,
    },
    console,
    fetch: globalThis.fetch.bind(globalThis),
    indexedDB: globalThis.indexedDB,
    IDBKeyRange: globalThis.IDBKeyRange,
    location: new URL("https://example.com/"),
    navigator,
    registration: {
      scope: "https://example.com/",
      showNotification: vi.fn(),
      sync: undefined,
    },
    skipWaiting: vi.fn(),
    caches,
  })

  return { scope, listeners }
}

const loadServiceWorker = async () => {
  const { handleMediaRequest } = await import("@/sw/media")
  const api = await import("@/sw/api")
  const scope = self as unknown as TestServiceWorkerScope
  vi.stubGlobal("MessageChannel", MessageChannel)
  scope.clients.get = vi.fn(
    async () =>
      ({
        type: "window",
        postMessage: (_data: unknown, ports: MessagePort[]) =>
          ports[0]!.postMessage({
            sessionHash: api.getSessionHash(),
            sessionScope: api.getSessionCacheScope(),
          }),
      }) as unknown as WindowClient
  )
  return {
    handleMediaRequest: (input: RequestInfo | URL) =>
      handleMediaRequest(input, { clientId: "controlled" } as FetchEvent),
  }
}

let listeners: Map<string, ((event: Event) => void)[]>
const pendingEvents: Promise<unknown>[] = []
const eventErrors: unknown[] = []

const createWaitUntil = () =>
  vi.fn((promise: Promise<unknown>) => {
    // Keep ownership even when an assertion fails before the test awaits the
    // event. Record rejections immediately and report them during teardown.
    pendingEvents.push(promise.catch((error: unknown) => eventErrors.push(error)))
    return promise
  })

beforeEach(async () => {
  vi.resetModules()
  routing.registeredRoutes.length = 0
  routing.navigationRoute = undefined
  // Every worker fixture owns its IndexedDB databases. Module resets do not clear them.
  vi.stubGlobal("indexedDB", new IDBFactory())
  const created = createServiceWorkerScope()
  listeners = created.listeners
  vi.stubGlobal("self", created.scope)
  vi.stubGlobal("caches", created.scope.caches)
  const cachesKeysSpy = vi.spyOn(created.scope.caches, "keys")
  const originalDelete = globalThis.indexedDB.deleteDatabase.bind(globalThis.indexedDB)
  let deleteSettled = false
  const deleteDatabaseSpy = vi
    .spyOn(globalThis.indexedDB, "deleteDatabase")
    .mockImplementation((name: string) => {
      const request = originalDelete(name)
      const markSettled = () => {
        deleteSettled = true
      }
      request.addEventListener("success", markSettled)
      request.addEventListener("error", markSettled)
      request.addEventListener("blocked", markSettled)
      return request
    })
  try {
    await import("@/sw")
    // Bootstrap starts asynchronously on import; wait until the message
    // listener is registered and legacy cache and database cleanup finish.
    await vi.waitFor(() => {
      expect(listeners.has("message")).toBe(true)
      expect(cachesKeysSpy).toHaveBeenCalled()
      expect(deleteSettled).toBe(true)
    })
  } finally {
    cachesKeysSpy.mockRestore()
    deleteDatabaseSpy.mockRestore()
  }
}, 30_000)

afterEach(async () => {
  try {
    await Promise.all(pendingEvents)
    if (eventErrors.length) throw new AggregateError(eventErrors, "Service worker event failed")
  } finally {
    vi.restoreAllMocks()
    vi.clearAllMocks()
    vi.unstubAllGlobals()
    pendingEvents.length = 0
    eventErrors.length = 0
    routing.registeredRoutes.length = 0
    routing.navigationRoute = undefined
  }
})

const getListener = (type: string) => {
  const registered = listeners.get(type)
  if (!registered?.length) {
    throw new Error(`Expected listener for ${type}`)
  }
  return registered[registered.length - 1]!
}

const dispatchSwMessage = async (data: Record<string, unknown>) => {
  const listener = getListener("message")
  const waitUntil = createWaitUntil()
  listener({
    data,
    origin: self.location.origin,
    source: { url: self.location.href } as unknown as Client,
    waitUntil,
  } as unknown as ExtendableMessageEvent)
  const pending = waitUntil.mock.calls[0]?.[0]
  if (pending instanceof Promise) {
    await pending
  }
}

describe("service worker push handling", () => {
  test("confirmed targeted push shows notification and refreshes open windows", async () => {
    const scope = self as unknown as TestServiceWorkerScope
    const recipientUserId = "00000000-0000-4000-8000-000000000001"
    const notificationId = "018f10c0-0000-7000-8000-000000000042"
    const postMessage = vi.fn()
    scope.clients.matchAll = vi.fn(async () => [
      {
        postMessage,
        visibilityState: "visible",
      } as unknown as WindowClient,
    ])
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ id: recipientUserId }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })
    )

    const pushListener = getListener("push")
    const waitUntil = createWaitUntil()

    pushListener({
      data: {
        json: () => ({
          title: "Campus alert",
          body: "Tap to view",
          url: "/alerts",
          data: {
            type: "news.published",
            notificationId,
            recipientUserId,
          },
        }),
      },
      waitUntil,
    } as unknown as PushEvent)

    const pending = waitUntil.mock.calls[0]?.[0]
    if (pending instanceof Promise) {
      await pending
    }

    expect(scope.registration.showNotification).toHaveBeenCalledExactlyOnceWith(
      "Campus alert",
      expect.objectContaining({
        body: "Tap to view",
        data: expect.objectContaining({
          url: "/alerts",
          type: "news.published",
          notificationId,
          recipientUserId,
        }),
      })
    )
    expect(postMessage).toHaveBeenCalledExactlyOnceWith({
      type: "PUSH_NOTIFICATION",
      notificationId,
      recipientUserId,
    })
  })
})

describe("service worker api cache controls", () => {
  test("clears cached news responses after session changes", async () => {
    const scope = self as unknown as TestServiceWorkerScope
    const cacheStorage = scope.caches
    const cacheName = "api-cache:session-test"
    const cache = await cacheStorage.open(cacheName)
    await cache.put("https://example.com/api/news", new Response(JSON.stringify({ id: 1 })))

    const messageListener = getListener("message")
    const waitUntil = createWaitUntil()
    messageListener({
      data: { type: SERVICE_WORKER_MESSAGE_TYPES.CLEAR_API_CACHE },
      origin: self.location.origin,
      source: { url: self.location.href } as unknown as Client,
      waitUntil,
    } as unknown as ExtendableMessageEvent)

    const pending = waitUntil.mock.calls[0]?.[0]
    if (pending instanceof Promise) {
      await pending
    }

    expect(cacheStorage.__store.has(cacheName)).toBe(false)
  })
})

describe("service worker media cache controls", () => {
  test("clears session-specific media caches when requested", async () => {
    const scope = self as unknown as TestServiceWorkerScope
    const cacheName = "media-private:session-alpha"
    const cache = await scope.caches.open(cacheName)
    await cache.put("https://example.com/media/private.png", new Response("alpha"))

    await dispatchSwMessage({ type: SERVICE_WORKER_MESSAGE_TYPES.CLEAR_API_CACHE })

    expect(scope.caches.__store.has(cacheName)).toBe(false)
  })

  test("private media responses are not reused across sessions", async () => {
    const sw = await loadServiceWorker()
    const scope = self as unknown as TestServiceWorkerScope
    const mediaUrl = "https://example.com/media/private.png"
    let requestCount = 0

    server.use(
      http.get(mediaUrl, () => {
        requestCount += 1
        return HttpResponse.text(`private-response-${requestCount}`, {
          headers: { "Cache-Control": "private" },
        })
      })
    )

    await dispatchSwMessage({
      type: SERVICE_WORKER_MESSAGE_TYPES.SET_API_SESSION_CACHE_KEY,
      sessionHash: "alpha",
    })

    const first = await sw.handleMediaRequest(mediaUrl)
    await expect(first.text()).resolves.toBe("private-response-1")
    expect(
      [...scope.caches.__store.keys()].some((name) => name.startsWith("media-private:alpha:"))
    ).toBe(true)

    await dispatchSwMessage({ type: SERVICE_WORKER_MESSAGE_TYPES.CLEAR_API_CACHE })
    expect(
      [...scope.caches.__store.keys()].some((name) => name.startsWith("media-private:alpha:"))
    ).toBe(false)

    await dispatchSwMessage({
      type: SERVICE_WORKER_MESSAGE_TYPES.SET_API_SESSION_CACHE_KEY,
      sessionHash: "beta",
    })

    server.use(
      http.get(mediaUrl, () => {
        return HttpResponse.error()
      })
    )

    await expect(sw.handleMediaRequest(mediaUrl)).rejects.toThrow()
    const betaCache = await scope.caches.open(
      `media-private:${(await import("@/sw/api")).getSessionCacheScope()}`
    )
    await expect(betaCache.match(mediaUrl)).resolves.toBeUndefined()
  })

  test("public media responses fall back to the shared cache when offline", async () => {
    const sw = await loadServiceWorker()
    const scope = self as unknown as TestServiceWorkerScope
    const mediaUrl = "https://example.com/media/banner.png"
    let requestCount = 0

    server.use(
      http.get(mediaUrl, () => {
        requestCount += 1
        if (requestCount === 1) {
          return HttpResponse.text("public-response", {
            headers: { "Cache-Control": "public, max-age=60" },
          })
        }
        return HttpResponse.error()
      })
    )

    const first = await sw.handleMediaRequest(mediaUrl)
    await expect(first.text()).resolves.toBe("public-response")
    const publicCache = await scope.caches.open("media-public:v2")
    const cachedPublic = await publicCache.match(mediaUrl)
    expect(await cachedPublic?.clone().text()).toBe("public-response")

    const second = await sw.handleMediaRequest(mediaUrl)
    await expect(second.text()).resolves.toBe("public-response")
  })

  test("signed media responses stay in the authenticated session namespace", async () => {
    const sw = await loadServiceWorker()
    const scope = self as unknown as TestServiceWorkerScope
    const mediaUrl = "https://example.com/media/signed.png"

    await dispatchSwMessage({
      type: SERVICE_WORKER_MESSAGE_TYPES.SET_API_SESSION_CACHE_KEY,
      sessionHash: "gamma",
    })

    server.use(
      http.get(mediaUrl, () =>
        HttpResponse.text("signed-media", {
          headers: { "x-media-signed-url": "true" },
        })
      )
    )

    const first = await sw.handleMediaRequest(mediaUrl)
    await expect(first.text()).resolves.toBe("signed-media")
    const publicCache = await scope.caches.open("media-public:v2")
    await expect(publicCache.match(mediaUrl)).resolves.toBeUndefined()
    const privateScope = (await import("@/sw/api")).getSessionCacheScope()
    expect(privateScope?.startsWith("gamma:")).toBe(true)
    const privateCache = await scope.caches.open(`media-private:${privateScope}`)
    const cachedPrivate = await privateCache.match(mediaUrl)
    expect(await cachedPrivate?.clone().text()).toBe("signed-media")

    server.use(
      http.get(mediaUrl, () => {
        return HttpResponse.error()
      })
    )

    const second = await sw.handleMediaRequest(mediaUrl)
    await expect(second.text()).resolves.toBe("signed-media")
  })

  test("private media cache hit returns match directly", async () => {
    const sw = await loadServiceWorker()
    const scope = self as unknown as TestServiceWorkerScope
    const mediaUrl = "https://example.com/media/cached-private.png"

    await dispatchSwMessage({
      type: SERVICE_WORKER_MESSAGE_TYPES.SET_API_SESSION_CACHE_KEY,
      sessionHash: "delta",
    })

    const cache = await scope.caches.open(
      `media-private:${(await import("@/sw/api")).getSessionCacheScope()}`
    )
    await cache.put(mediaUrl, new Response("cached-delta-val"))

    const response = await sw.handleMediaRequest(mediaUrl)
    await expect(response.text()).resolves.toBe("cached-delta-val")
  })

  test("NavigationRoute error handler returns the precached shell or Response.error", async () => {
    const instance = routing.navigationRoute
    expect(instance).toBeDefined()
    expect(instance.strategy).toBeDefined()

    const plugins = instance.strategy.plugins
    const handlerPlugin = plugins.find((p: any) => p.handlerDidError)
    expect(handlerPlugin).toBeDefined()

    const { matchPrecache } = await import("workbox-precaching")
    const matchPrecacheMock = vi.mocked(matchPrecache)
    matchPrecacheMock.mockResolvedValueOnce(new Response("cached-html"))

    const res1 = await handlerPlugin.handlerDidError()
    await expect(res1.text()).resolves.toBe("cached-html")

    matchPrecacheMock.mockResolvedValueOnce(undefined)
    const res2 = await handlerPlugin.handlerDidError()
    expect(res2.type).toBe("error")
    expect(matchPrecacheMock).toHaveBeenCalledWith("_shell.html")
  })

  test("captured workbox routes match and handle requests correctly", async () => {
    const registered = routing.registeredRoutes
    expect(registered).toBeDefined()
    expect(registered.length).toBeGreaterThan(0)

    const newsListRoute = registered.find((r: any) => {
      if (!r || typeof r.match !== "function") return false
      const matchResult = r.match({
        url: new URL("https://example.com/api/news"),
        request: new Request("https://example.com/api/news", { method: "GET" }),
      })
      return !!matchResult
    })
    expect(newsListRoute).toBeDefined()

    const privateApiRoute = registered.find((r: any) => {
      if (!r || typeof r.match !== "function") return false
      const url = new URL("https://example.com/api/chats")
      const req = new Request(url, { method: "GET" })
      const matchResult = r.match({ url, request: req })
      return !!matchResult
    })
    expect(privateApiRoute).toBeDefined()

    if (privateApiRoute && typeof privateApiRoute.handler === "function") {
      const mockEvent = {
        request: new Request("https://example.com/api/chats", {
          method: "GET",
          headers: { Cookie: "session=xyz123" },
        }),
        event: {},
      }
      const result = await privateApiRoute.handler(mockEvent)
      expect(result).toBeDefined()
    }
  })
})
