import { NOTIFICATION_INTERACTIONS_DB_VERSION } from "@/constants/notificationInteractionsDb"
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
    ExpirationPlugin: class ExpirationPluginMock {},
    CacheExpiration,
  }
})

type PendingNavigation = {
  id?: number
  url: string
  action?: string | null
  timestamp: number
}

type PendingReport = PendingNavigation & {
  reportUrl: string
  payload?: Record<string, unknown>
}

type CacheEntryStore = Map<string, Response>

type CacheStorageMock = CacheStorage & { __store: Map<string, CacheEntryStore> }

type SyncEvent = Event & {
  tag: string
  waitUntil: (promise: Promise<unknown>) => void
}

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

type ServiceWorkerTestingApi = {
  storePendingNavigation: (record: PendingNavigation) => Promise<void>
  storePendingReport: (record: PendingReport) => Promise<void>
  readPendingNavigations: () => Promise<PendingNavigation[]>
  readPendingReports: () => Promise<PendingReport[]>
  processPendingNavigations: () => Promise<void>
  processPendingReports: () => Promise<void>
  processAllQueues: () => Promise<void>
  handleMediaRequest: (input: RequestInfo | URL, event?: Event) => Promise<Response>
}

type SwModule = typeof import("@/sw")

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
  const testing = (
    self as unknown as ServiceWorkerGlobalScope & {
      __SW_TESTING__?: ServiceWorkerTestingApi
    }
  ).__SW_TESTING__
  if (!testing) {
    throw new Error("Service worker testing helpers were not registered")
  }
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
    ...testing,
    handleMediaRequest: (input: RequestInfo | URL) =>
      testing.handleMediaRequest(input, { clientId: "controlled" } as FetchEvent),
  }
}

let listeners: Map<string, ((event: Event) => void)[]>
let swModule: SwModule | undefined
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
  // Every worker fixture owns its queues, including records deliberately left
  // pending by offline tests. Module resets do not clear IndexedDB databases.
  vi.stubGlobal("indexedDB", new IDBFactory())
  const created = createServiceWorkerScope()
  listeners = created.listeners
  vi.stubGlobal("self", created.scope)
  vi.stubGlobal("caches", created.scope.caches)
  swModule = await import("@/sw")
  // Bootstrap starts asynchronously on import. Its testing API is installed
  // only after both cache cleanup and IndexedDB initialization have finished.
  await vi.waitFor(() => expect(created.scope.__SW_TESTING__).toBeDefined())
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
    swModule = undefined
  }
})

const getListener = (type: string) => {
  const registered = listeners.get(type)
  if (!registered?.length) {
    throw new Error(`Expected listener for ${type}`)
  }
  return registered[registered.length - 1]!
}

const getSwModule = () => {
  if (!swModule) {
    throw new Error("SW module was not loaded")
  }
  return swModule
}

const getQueueModules = () => {
  const module = getSwModule()
  return {
    stores: module.queueStores,
    processors: module.queueProcessors,
    sanitizers: module.queueSanitizers,
    syncTags: module.queueSyncTags,
  }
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

describe("queue helper module exports", () => {
  test("sanitizes report payloads deeply", () => {
    const { sanitizers } = getQueueModules()
    const payload = {
      ok: "value",
      nested: {
        valid: 1,
        invalid: () => {},
      },
    }

    const sanitized = sanitizers.sanitizeReportPayload(payload)

    expect(sanitized).toEqual({
      ok: "value",
      nested: { valid: 1 },
    })
    expect("invalid" in ((sanitized as any)?.nested as Record<string, unknown>)).toBe(false)
  })

  test("truncates extremely deep report payloads to prevent stack overflow", () => {
    const { sanitizers } = getQueueModules()
    // Create an object nested 12 levels deep (MAX_SANITIZE_DEPTH = 10)
    let payload: any = { value: "leaf" }
    for (let i = 0; i < 12; i++) {
      payload = { child: payload }
    }

    const sanitized = sanitizers.sanitizeReportPayload(payload) as any
    // Verify that at level 11, it is replaced by "[truncated]"
    let current = sanitized
    for (let i = 0; i < 10; i++) {
      current = current.child
    }
    expect(current.child).toBe("[truncated]")
  })

  test("report queue retains unbound data after connectivity returns", async () => {
    const { stores, processors } = getQueueModules()
    const scope = self as unknown as TestServiceWorkerScope
    scope.navigator.setOnline(false)

    await stores.storePendingReport({
      url: "https://example.com/events",
      reportUrl: "https://example.com/api/report",
      timestamp: Date.now(),
      payload: { keep: true },
    })

    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue({ ok: true } as Response)

    await processors.processPendingReports()
    expect(fetchMock).not.toHaveBeenCalled()

    scope.navigator.setOnline(true)
    await processors.processPendingReports()

    expect(fetchMock).not.toHaveBeenCalled()
    expect(await stores.readPendingReports()).toEqual([
      expect.objectContaining({
        reportUrl: "https://example.com/api/report",
        payload: { keep: true },
      }),
    ])
  })
})

describe("background sync integration", () => {
  test("navigation sync retains unbound targets once back online", async () => {
    const { stores, syncTags } = getQueueModules()
    const scope = self as unknown as TestServiceWorkerScope
    scope.navigator.setOnline(false)
    scope.clients.openWindow = vi.fn(async () => null)

    await stores.storePendingNavigation({
      url: "https://example.com/home",
      timestamp: Date.now(),
    })

    scope.navigator.setOnline(true)

    const syncListener = getListener("sync")
    const waitUntil = createWaitUntil()

    const syncEvent = Object.assign(new Event("sync"), {
      tag: syncTags.navigation,
      waitUntil,
    }) as SyncEvent

    syncListener(syncEvent)

    const pending = waitUntil.mock.calls[0]?.[0]
    if (pending instanceof Promise) {
      await pending
    }

    expect(await stores.readPendingNavigations()).toEqual([
      expect.objectContaining({ url: "https://example.com/home" }),
    ])
    expect(scope.clients.openWindow).not.toHaveBeenCalled()
  })
})

describe("service worker offline queues", () => {
  test("storePendingNavigation persists navigation requests", async () => {
    const sw = await loadServiceWorker()
    const record: PendingNavigation = {
      url: "https://example.com/profile",
      action: null,
      timestamp: Date.now(),
    }

    await sw.storePendingNavigation(record)
    const stored = await sw.readPendingNavigations()

    expect(stored).toHaveLength(1)
    expect(stored[0]).toMatchObject({ url: record.url, action: record.action })
    expect(typeof stored[0]!.id).toBe("number")
  })

  test("direct processors retain unbound navigation and report entries", async () => {
    const sw = await loadServiceWorker()
    const timestamp = Date.now()

    await sw.storePendingNavigation({ url: "https://example.com/dashboard", timestamp })
    await sw.storePendingReport({
      url: "https://example.com/dashboard",
      timestamp,
      reportUrl: "https://example.com/api/report",
    })

    const scope = self as unknown as TestServiceWorkerScope

    scope.navigator.setOnline(true)
    scope.clients.matchAll = vi.fn(async () => [])
    scope.clients.openWindow = vi.fn(async () => null)

    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue({ ok: true } as Response)

    await sw.processPendingNavigations()
    await sw.processPendingReports()

    expect(await sw.readPendingNavigations()).toEqual([
      expect.objectContaining({ url: "https://example.com/dashboard", timestamp }),
    ])
    expect(await sw.readPendingReports()).toEqual([
      expect.objectContaining({ reportUrl: "https://example.com/api/report", timestamp }),
    ])
    expect(scope.clients.openWindow).not.toHaveBeenCalled()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  test("notificationclick queues offline interactions and the worker retains unbound records", async () => {
    const scope = self as unknown as TestServiceWorkerScope

    scope.navigator.setOnline(false)
    scope.clients.matchAll = vi.fn(async () => [])
    scope.clients.openWindow = vi.fn(async () => {
      throw new Error("offline")
    })

    const notificationClick = getListener("notificationclick")
    const waitUntil = createWaitUntil()

    await notificationClick({
      action: undefined,
      notification: {
        close: vi.fn(),
        data: {
          url: "/courses",
          reportUrl: "/api/notifications/report",
        },
      },
      waitUntil,
    } as unknown as NotificationEvent)

    const waitResult = waitUntil.mock.results[0]?.value
    if (waitResult instanceof Promise) {
      await waitResult
    }

    const sw = await loadServiceWorker()
    const navigationsBefore = await sw.readPendingNavigations()
    const reportsBefore = await sw.readPendingReports()

    expect(navigationsBefore).toHaveLength(1)
    expect(navigationsBefore[0]).toMatchObject({ url: "https://example.com/courses" })
    expect(reportsBefore).toHaveLength(1)
    expect(reportsBefore[0]).toMatchObject({
      reportUrl: "https://example.com/api/notifications/report",
    })

    scope.navigator.setOnline(true)
    scope.clients.openWindow = vi.fn(async () => null)
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue({ ok: true } as Response)

    await sw.processAllQueues()

    expect(await sw.readPendingNavigations()).toEqual(navigationsBefore)
    expect(await sw.readPendingReports()).toEqual(reportsBefore)
    expect(scope.clients.openWindow).not.toHaveBeenCalled()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  test("notificationclick sanitizes report payloads before sending", async () => {
    const scope = self as unknown as TestServiceWorkerScope
    scope.navigator.setOnline(true)
    // A controlled window must supply the CSRF token before a report can be sent.
    const controlledWindow = {
      postMessage: vi.fn((_message: unknown, transfer: MessagePort[]) => {
        transfer[0]?.postMessage({ csrfToken: "csrf-sanitize", sessionNonce: "session-sanitize" })
      }),
    }
    scope.clients.matchAll = vi.fn(async () => [controlledWindow as unknown as WindowClient])
    scope.clients.openWindow = vi.fn(async () => null)

    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue({ ok: true } as Response)

    const notificationClick = getListener("notificationclick")
    const waitUntil = createWaitUntil()
    const timestamp = Date.now()

    notificationClick({
      action: undefined,
      notification: {
        close: vi.fn(),
        data: {
          url: "/sanitized",
          reportUrl: "/api/notifications/report",
          reportPayload: {
            keep: "yes",
            nested: { ok: true, drop: () => {} },
            arr: [1, { keep: "a", drop: () => {} }],
          },
          notificationId: "abc",
        },
      },
      waitUntil,
      timeStamp: timestamp,
    } as unknown as NotificationEvent)

    const pending = waitUntil.mock.calls[0]?.[0]
    if (pending instanceof Promise) {
      await pending
    }

    const [, requestInit] = fetchMock.mock.calls[0]!
    expect(requestInit?.headers).toMatchObject({ "X-CSRF-Token": "csrf-sanitize" })
    const parsed = JSON.parse((requestInit?.body as string) ?? "{}")
    expect(parsed.keep).toBe("yes")
    expect(parsed.nested).toEqual({ ok: true })
    expect(parsed.arr).toEqual([1, { keep: "a" }])
    expect(parsed.drop).toBeUndefined()
    expect(parsed.notificationId).toBe("abc")
  })
})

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
    expect(scope.caches.__store.has("media-public:v2")).toBe(true)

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
    expect(scope.caches.__store.has("media-public:v2")).toBe(true)
    expect(
      [...scope.caches.__store.keys()].some((name) => name.startsWith("media-private:gamma:"))
    ).toBe(true)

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

  test("idempotent report deduplication skips duplicates", async () => {
    const offline = await import("@/sw/offline")
    const idb = await import("idb")
    const db = await idb.openDB("notification-interactions", NOTIFICATION_INTERACTIONS_DB_VERSION)
    await db.clear(offline.STORES.REPORT)

    await offline.storePendingReport({
      url: "https://example.com/nav",
      reportUrl: "https://example.com/api/report",
      timestamp: Date.now(),
      payload: { action: "click" },
      method: "PUT",
    })

    const firstReports = await offline.readPendingReports()
    expect(firstReports).toHaveLength(1)

    await offline.storePendingReport({
      url: "https://example.com/nav",
      reportUrl: "https://example.com/api/report",
      timestamp: Date.now(),
      payload: { action: "click" },
      method: "PUT",
    })

    const secondReports = await offline.readPendingReports()
    expect(secondReports).toHaveLength(1)
  })

  test("IndexedDB upgrade from version 3 creates dedupeKey index", async () => {
    const offline = await import("@/sw/offline")
    const idb = await import("idb")

    const testDbName = "notification-interactions-upgrade-test"

    // Create the database at version 3 without the index
    const db3 = await idb.openDB(testDbName, 3, {
      upgrade(db) {
        db.createObjectStore(offline.STORES.REPORT, { keyPath: "id", autoIncrement: true })
      },
    })
    db3.close()

    // Redirect indexedDB.open calls from "notification-interactions" to testDbName
    const origOpen = globalThis.indexedDB.open
    vi.spyOn(globalThis.indexedDB, "open").mockImplementation(function (name, version) {
      const targetName = name === "notification-interactions" ? testDbName : name
      return origOpen.call(globalThis.indexedDB, targetName, version)
    })

    // Call initOfflineQueue which upgrades the test database to the current version and adds the index
    await offline.initOfflineQueue()

    // Reopen database and verify the index exists
    const db4 = await idb.openDB(testDbName, NOTIFICATION_INTERACTIONS_DB_VERSION)
    const tx = db4.transaction(offline.STORES.REPORT, "readonly")
    const store = tx.objectStore(offline.STORES.REPORT)
    expect(store.indexNames.contains("dedupeKey")).toBe(true)
    db4.close()
  })

  test("the worker retains unbound news interactions without fetching", async () => {
    const offline = await import("@/sw/offline")
    const idb = await import("idb")
    const db = await idb.openDB("notification-interactions", NOTIFICATION_INTERACTIONS_DB_VERSION)
    await db.clear(offline.STORES.NEWS_INTERACTION)

    await db.add(offline.STORES.NEWS_INTERACTION, {
      url: "https://example.com/api/news/1/like",
      method: "POST",
      payload: { value: true },
    })
    await db.add(offline.STORES.NEWS_INTERACTION, {
      url: "https://example.com/api/news/2/like",
      method: "POST",
      payload: { value: true },
    })
    const before = await db.getAll(offline.STORES.NEWS_INTERACTION)

    server.use(
      http.post("https://example.com/api/news/1/like", () => HttpResponse.json({ ok: true })),
      http.post("https://example.com/api/news/2/like", () =>
        HttpResponse.json({ error: "bad" }, { status: 400 })
      )
    )

    const scope = self as unknown as TestServiceWorkerScope
    scope.navigator.setOnline(true)
    const fetchMock = vi.spyOn(globalThis, "fetch")

    // Clear navigation and reports to isolate news interaction queue test
    await db.clear(offline.STORES.NAVIGATION)
    await db.clear(offline.STORES.REPORT)

    await offline.processOfflineQueues()

    const remaining = await db.getAll(offline.STORES.NEWS_INTERACTION)
    expect(fetchMock).not.toHaveBeenCalled()
    expect(remaining).toEqual(before)
  })

  test("push click handles fetch failure and offline states by enqueuing reports", async () => {
    const scope = self as unknown as TestServiceWorkerScope
    const clickListener = listeners.get("notificationclick")?.[0]
    expect(clickListener).toBeDefined()

    const event = {
      notification: {
        data: {
          url: "/chat/1",
          reportUrl: "https://example.com/api/report-click",
          reportPayload: { test: true },
          notificationId: "123",
        },
        close: vi.fn(),
      },
      waitUntil: createWaitUntil(),
    }

    scope.navigator.setOnline(true)
    server.use(http.post("https://example.com/api/report-click", () => HttpResponse.error()))

    await clickListener!(event as any)
    await Promise.all(event.waitUntil.mock.calls.map(([promise]) => promise))

    const offline = await import("@/sw/offline")
    const reportsA = await offline.readPendingReports()
    expect(reportsA.length).toBeGreaterThan(0)

    scope.navigator.setOnline(false)
    const idb = await import("idb")
    const db = await idb.openDB("notification-interactions", NOTIFICATION_INTERACTIONS_DB_VERSION)
    await db.clear(offline.STORES.REPORT)

    const eventB = {
      ...event,
      waitUntil: createWaitUntil(),
    }

    await clickListener!(eventB as any)
    await Promise.all(eventB.waitUntil.mock.calls.map(([promise]) => promise))

    const reportsB = await offline.readPendingReports()
    expect(reportsB.length).toBeGreaterThan(0)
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

  test("offline processors return early when offline", async () => {
    const offline = await import("@/sw/offline")
    const scope = self as unknown as TestServiceWorkerScope
    scope.navigator.setOnline(false)

    // Verify they do not throw and return early/do nothing when navigator.onLine is false
    await expect(offline.processOfflineQueues()).resolves.toBeUndefined()
    await expect(offline.processPendingNavigations()).resolves.toBeUndefined()
    await expect(offline.processPendingReports()).resolves.toBeUndefined()
  })

  test("storePendingReport keeps its default method and the worker holds unbound GET news", async () => {
    const offline = await import("@/sw/offline")
    const idb = await import("idb")
    const db = await idb.openDB("notification-interactions", NOTIFICATION_INTERACTIONS_DB_VERSION)
    await db.clear(offline.STORES.REPORT)
    await db.clear(offline.STORES.NEWS_INTERACTION)

    // Test default POST method when not specified
    await offline.storePendingReport({
      url: "https://example.com/url",
      reportUrl: "https://example.com/api/report-default",
      timestamp: Date.now(),
    })
    const reports = await offline.readPendingReports()
    expect(reports[0]!.method).toBe("POST")

    // A legacy GET is also held because its origin session is unknown.
    await db.add(offline.STORES.NEWS_INTERACTION, {
      url: "https://example.com/api/news/get-test",
      method: "GET",
      payload: { value: true },
    })

    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue({ ok: true } as Response)
    const scope = self as unknown as TestServiceWorkerScope
    scope.navigator.setOnline(true)

    // Clear navigation and reports to isolate
    await db.clear(offline.STORES.NAVIGATION)
    await db.clear(offline.STORES.REPORT)

    await offline.processOfflineQueues()

    expect(fetchMock).not.toHaveBeenCalled()
    expect(await db.getAll(offline.STORES.NEWS_INTERACTION)).toEqual([
      expect.objectContaining({ method: "GET", payload: { value: true } }),
    ])

    fetchMock.mockRestore()
  })
})
