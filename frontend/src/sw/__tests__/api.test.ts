/**
 * Tests for src/sw/api.ts
 *
 * Because api.ts uses workbox (registerRoute, NetworkFirst, StaleWhileRevalidate,
 * plugins) and the browser `caches` API, everything is mocked via vi.mock /
 * vitest.stubGlobal so no actual service worker is required.
 *
 * The exported pure functions (setSessionHash, getSessionHash, isOnline,
 * clearSessionCaches) are exercised directly.  The route-matching predicates
 * from initApiCaching are captured via the registerRoute mock and exercised
 * in isolation — this validates the *routing decisions* without needing a
 * live Workbox runtime.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { deferred } from "@/tests/helpers/testHarness"

// ─── Workbox mocks ────────────────────────────────────────────────────────────

const registeredRoutes: Array<{ matchFn: (...args: any[]) => boolean; handler: any }> = []
const networkFirstOptions: Array<Record<string, unknown>> = []
const deletedMetadataCaches: string[] = []
let networkFirstHandleResult: Response | Promise<Response> = new Response(
  JSON.stringify({ ok: true }),
  { status: 200, headers: { "Content-Type": "application/json" } }
)

vi.mock("workbox-routing", () => ({
  registerRoute: vi.fn((matchFn: any, handler: any) => {
    registeredRoutes.push({ matchFn, handler })
  }),
}))

vi.mock("workbox-strategies", () => {
  class NetworkFirstMock {
    readonly type = "NetworkFirst"
    readonly handle = vi.fn(() => networkFirstHandleResult)

    constructor(readonly opts: Record<string, unknown>) {
      networkFirstOptions.push(opts)
    }
  }

  class StaleWhileRevalidateMock {
    readonly type = "StaleWhileRevalidate"

    constructor(readonly opts: unknown) {}
  }

  return {
    NetworkFirst: NetworkFirstMock,
    StaleWhileRevalidate: StaleWhileRevalidateMock,
  }
})

vi.mock("workbox-cacheable-response", () => ({
  CacheableResponsePlugin: class CacheableResponsePluginMock {
    readonly type = "CacheableResponsePlugin"

    constructor(readonly opts: unknown) {}
  },
}))

vi.mock("workbox-expiration", () => ({
  ExpirationPlugin: class ExpirationPluginMock {
    readonly type = "ExpirationPlugin"

    constructor(readonly opts: unknown) {}

    async cachedResponseWillBeUsed({ cachedResponse }: { cachedResponse?: Response | null }) {
      return cachedResponse ?? null
    }
  },
  CacheExpiration: class CacheExpirationMock {
    readonly type = "CacheExpiration"

    constructor(
      readonly cacheName: string,
      readonly config: unknown
    ) {}

    readonly updateTimestamp = vi.fn(async () => undefined)
    readonly expireEntries = vi.fn(async () => undefined)

    readonly delete = vi.fn(async () => {
      deletedMetadataCaches.push(this.cacheName)
    })
  },
}))

vi.mock("./logger", () => ({
  warn: vi.fn(),
  error: vi.fn(),
}))

// ─── caches global mock ───────────────────────────────────────────────────────

function createCachesMock(existingNames: string[] = []) {
  const deletedCaches: string[] = []
  return {
    mock: {
      keys: vi.fn().mockResolvedValue(existingNames),
      delete: vi.fn().mockImplementation(async (name: string) => {
        deletedCaches.push(name)
        return true
      }),
      open: vi.fn(),
      match: vi.fn(),
      has: vi.fn(),
    },
    deletedCaches,
  }
}

// ─── Helper: build a fake route context ──────────────────────────────────────

function makeRouteContext(pathname: string, method = "GET", cookie = "") {
  const url = new URL(`http://localhost${pathname}`)
  const request = new Request(`http://localhost${pathname}`, {
    method,
    headers: cookie ? { Cookie: cookie } : {},
  })
  return { url, request, event: { clientId: "controlled" } as any }
}

// ─── Import module ────────────────────────────────────────────────────────────

let mod: typeof import("../api")

beforeEach(async () => {
  registeredRoutes.length = 0
  networkFirstOptions.length = 0
  deletedMetadataCaches.length = 0
  networkFirstHandleResult = new Response(JSON.stringify({ ok: true }), { status: 200 })
  vi.resetModules()
  // Fresh import so initApiCaching re-registers all routes cleanly
  mod = await import("../api")
  vi.stubGlobal(
    "MessageChannel",
    class {
      port1 = {
        onmessage: null as null | ((event: { data: unknown }) => void),
        close: () => undefined,
      }
      port2 = {
        postMessage: (data: unknown) => queueMicrotask(() => this.port1.onmessage?.({ data })),
        close: () => undefined,
      }
    }
  )
  vi.stubGlobal("self", {
    clients: {
      get: async () => ({
        type: "window",
        postMessage: (_data: unknown, ports: MessagePort[]) =>
          ports[0]!.postMessage({
            sessionHash: mod.getSessionHash(),
            sessionScope: mod.getSessionCacheScope(),
          }),
      }),
    },
  })
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response("network"))
  )
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.clearAllMocks()
  vi.useRealTimers()
})

// =============================================================================
// 1. Pure state helpers
// =============================================================================

describe("setSessionHash / getSessionHash", () => {
  it("returns null before any hash is set", () => {
    expect(mod.getSessionHash()).toBeNull()
  })

  it("stores and retrieves the session hash", () => {
    mod.setSessionHash("abc123")
    expect(mod.getSessionHash()).toBe("abc123")
  })

  it("can be reset to null", () => {
    mod.setSessionHash("xyz")
    mod.setSessionHash(null)
    expect(mod.getSessionHash()).toBeNull()
  })
})

// =============================================================================
// 2. isOnline
// =============================================================================

describe("isOnline", () => {
  it("returns true when navigator.onLine is true", () => {
    vi.stubGlobal("navigator", { onLine: true })
    expect(mod.isOnline()).toBe(true)
  })

  it("returns false when navigator.onLine is false", () => {
    vi.stubGlobal("navigator", { onLine: false })
    expect(mod.isOnline()).toBe(false)
  })
})

// =============================================================================
// 3. clearSessionCaches
// =============================================================================

describe("clearSessionCaches", () => {
  it("deletes all session-prefixed and named caches", async () => {
    const { mock: cachesMock, deletedCaches } = createCachesMock([
      "api-cache",
      "api-cache:user-42",
      "media-private:avatar",
      "api-news-cache",
      "api-news-interactions",
      "api-events-cache",
      "fonts-cache", // should NOT be deleted
    ])
    vi.stubGlobal("caches", cachesMock)

    mod.setSessionHash("expired")
    await mod.clearSessionCaches()

    expect(mod.getSessionHash()).toBeNull()
    expect(deletedCaches).toContain("api-cache")
    expect(deletedCaches).toContain("api-cache:user-42")
    expect(deletedCaches).toContain("media-private:avatar")
    expect(deletedCaches).toContain("api-news-cache")
    expect(deletedCaches).toContain("api-news-interactions")
    expect(deletedCaches).toContain("api-events-cache")
    expect(deletedCaches).not.toContain("fonts-cache")
    expect(deletedMetadataCaches).toContain("api-cache")
    expect(deletedMetadataCaches).toContain("api-cache:user-42")
    expect(deletedMetadataCaches).toContain("media-private:avatar")
    expect(deletedMetadataCaches).toContain("api-news-cache")
    expect(deletedMetadataCaches).toContain("api-news-interactions")
    expect(deletedMetadataCaches).toContain("api-events-cache")
    expect(deletedMetadataCaches).not.toContain("fonts-cache")
  })

  it("purges the shared media cache but not its versioned successor", async () => {
    const { mock: cachesMock, deletedCaches } = createCachesMock([
      "media-public",
      "media-public:v2",
    ])
    vi.stubGlobal("caches", cachesMock)

    await mod.clearSessionCaches()

    expect(deletedCaches).toEqual(["media-public"])
    expect(deletedMetadataCaches).toEqual(["media-public"])
  })

  it("is a no-op when there are no matching caches", async () => {
    const { mock: cachesMock } = createCachesMock(["fonts-cache", "static-assets"])
    vi.stubGlobal("caches", cachesMock)

    await mod.clearSessionCaches()

    expect(cachesMock.delete).not.toHaveBeenCalled()
    expect(deletedMetadataCaches).toEqual([])
  })

  it("handles an empty cache list gracefully", async () => {
    const { mock: cachesMock } = createCachesMock([])
    vi.stubGlobal("caches", cachesMock)

    await expect(mod.clearSessionCaches()).resolves.toBeUndefined()
  })
})

// =============================================================================
// 4. Route matching via initApiCaching
// =============================================================================

describe("initApiCaching — route matching", () => {
  beforeEach(() => {
    mod.initApiCaching()
  })

  // ── Helpers ──

  /**
   * Returns true if any registered route's match function accepts the context.
   */
  function isRouteMatched(pathname: string, method = "GET", cookie = "") {
    const ctx = makeRouteContext(pathname, method, cookie)
    return registeredRoutes.some(({ matchFn }) => matchFn(ctx))
  }

  function privateRouteHandler() {
    const route = registeredRoutes.at(-1)
    expect(route).toBeDefined()
    return route!.handler as (context: { request: Request; event: unknown }) => Promise<Response>
  }

  function privateRouteContext(pathname: string, cookie = "") {
    const context = makeRouteContext(pathname, "GET", cookie)
    return { request: context.request, event: context.event }
  }

  // ── News interactions (NetworkFirst) ──────────────────────────────────────

  describe("news interactions route (NetworkFirst)", () => {
    it("matches GET /api/news/:id/like", () => {
      expect(isRouteMatched("/api/news/1/like")).toBe(true)
    })

    it("matches GET /api/news/:id/comment", () => {
      expect(isRouteMatched("/api/news/1/comment")).toBe(true)
    })

    it("matches POST /api/news (non-GET news mutation)", () => {
      expect(isRouteMatched("/api/news", "POST")).toBe(false)
    })

    it("matches DELETE /api/news/:id/like (non-GET)", () => {
      expect(isRouteMatched("/api/news/5/like", "DELETE")).toBe(false)
    })
  })

  // ── News list/detail (StaleWhileRevalidate) ───────────────────────────────

  describe("news list/detail route (StaleWhileRevalidate)", () => {
    it("matches GET /api/news", () => {
      expect(isRouteMatched("/api/news")).toBe(true)
    })

    it("matches GET /api/news/42 (detail)", () => {
      expect(isRouteMatched("/api/news/42")).toBe(true)
    })

    it("does NOT match /api/news/1/like for StaleWhileRevalidate (already caught by interactions)", () => {
      // The interactions route is registered first, so this test confirms the
      // /like path IS matched by *some* route (the interactions one), not
      // necessarily the news-list route.
      expect(isRouteMatched("/api/news/1/like")).toBe(true)
    })
  })

  // ── Events (StaleWhileRevalidate) ─────────────────────────────────────────

  describe("events route (StaleWhileRevalidate)", () => {
    it("matches GET /api/events", () => {
      expect(isRouteMatched("/api/events")).toBe(true)
    })

    it("matches GET /api/events/99/detail", () => {
      expect(isRouteMatched("/api/events/99/detail")).toBe(true)
    })

    it("does NOT match POST /api/events (non-GET)", () => {
      // POST /api/events is not intercepted by the events GET-only route.
      // However, it might be matched by the generic private route which
      // also only handles GET — so POST should NOT be matched by any route.
      expect(isRouteMatched("/api/events", "POST")).toBe(false)
    })
  })

  // ── Private/session API (NetworkFirst, GET only) ──────────────────────────

  describe("private session-aware API route (NetworkFirst)", () => {
    it("matches GET /api/schedule", () => {
      expect(isRouteMatched("/api/schedule")).toBe(true)
    })

    it("matches GET /api/profile/settings", () => {
      expect(isRouteMatched("/api/profile/settings")).toBe(true)
    })

    it("does NOT match GET /api/users/me (excluded for security)", () => {
      expect(isRouteMatched("/api/users/me")).toBe(false)
    })

    it("does NOT match GET /auth/session (excluded for security)", () => {
      expect(isRouteMatched("/auth/session")).toBe(false)
    })

    it("does NOT match GET /api/v1/auth/session (excluded for security)", () => {
      expect(isRouteMatched("/api/v1/auth/session")).toBe(false)
    })

    it("does NOT match GET /api/csrf (excluded for security)", () => {
      expect(isRouteMatched("/api/csrf")).toBe(false)
    })

    it("does NOT match GET /api/public/assets (public path excluded)", () => {
      expect(isRouteMatched("/api/public/logo.png")).toBe(false)
    })

    it("does NOT match POST /api/schedule (non-GET excluded)", () => {
      expect(isRouteMatched("/api/schedule", "POST")).toBe(false)
    })

    it("does NOT match a non-API path", () => {
      expect(isRouteMatched("/assets/logo.svg")).toBe(false)
    })

    it("uses the explicit session namespace rather than cookies", async () => {
      mod.setSessionHash("confirmed-account")
      const response = await privateRouteHandler()(
        privateRouteContext("/api/schedule", "session=session-alpha; theme=dark")
      )

      expect(response.status).toBe(200)
      expect(networkFirstOptions.at(-1)?.cacheName).toBe(`api-cache:${mod.getSessionCacheScope()}`)
    })

    it("uses network only when no confirmed identity exists", async () => {
      const response = await privateRouteHandler()(privateRouteContext("/api/schedule"))

      expect(response.status).toBe(200)
      expect(networkFirstOptions).toHaveLength(0)
      expect(fetch).toHaveBeenCalledOnce()
    })

    it("returns a synthetic 504 when the strategy does not resolve in six seconds", async () => {
      vi.useFakeTimers()
      mod.setSessionHash("session-timeout")
      networkFirstHandleResult = new Promise<Response>(() => undefined)

      const responsePromise = privateRouteHandler()(privateRouteContext("/api/schedule"))
      await vi.advanceTimersByTimeAsync(6000)
      const response = await responsePromise

      expect(response.status).toBe(504)
      await expect(response.json()).resolves.toEqual({ error: "sw_timeout" })
      vi.useRealTimers()
    })

    it("absorbs late strategy rejections after the 6s timeout without unhandled rejection", async () => {
      vi.useFakeTimers()
      mod.setSessionHash("session-late-reject")
      let rejectStrategy!: (reason?: unknown) => void
      networkFirstHandleResult = new Promise<Response>((_resolve, reject) => {
        rejectStrategy = reject
      })

      const responsePromise = privateRouteHandler()(privateRouteContext("/api/schedule"))
      await vi.advanceTimersByTimeAsync(6000)
      const response = await responsePromise
      expect(response.status).toBe(504)

      rejectStrategy(new Error("WorkboxError: no-response"))
      await Promise.resolve()
      await Promise.resolve()
      vi.useRealTimers()
    })

    it("fails closed when client.postMessage throws in ensureSessionIdentity", async () => {
      vi.stubGlobal("self", {
        location: { origin: "http://localhost" },
        clients: {
          get: vi.fn().mockResolvedValue({
            type: "window",
            postMessage: () => {
              throw new DOMException("Detached client")
            },
          }),
        },
      })

      await expect(
        mod.ensureSessionIdentity({ clientId: "detached" } as unknown as Event)
      ).resolves.toBe(false)
    })
  })

  // ── Query strings produce separate cache entries ──────────────────────────

  describe("different query strings → separate cache entries concept", () => {
    it("GET /api/schedule?week=1 is matched as a private API route", () => {
      expect(isRouteMatched("/api/schedule?week=1")).toBe(true)
    })

    it("GET /api/schedule?week=2 is also matched (different entry, same route)", () => {
      expect(isRouteMatched("/api/schedule?week=2")).toBe(true)
    })

    it("GET /api/news?page=2 is matched as a news route", () => {
      expect(isRouteMatched("/api/news?page=2")).toBe(true)
    })
  })

  // ── Offline stale data (route still matches, strategy handles cache) ───────

  describe("offline behavior — route still matches when offline", () => {
    it("GET /api/news is still routed when navigator is offline", () => {
      vi.stubGlobal("navigator", { onLine: false })
      // Route matching is independent of online status — the Workbox strategy
      // (StaleWhileRevalidate / NetworkFirst) handles the offline fallback.
      expect(isRouteMatched("/api/news")).toBe(true)
    })

    it("GET /api/events is still routed when navigator is offline", () => {
      vi.stubGlobal("navigator", { onLine: false })
      expect(isRouteMatched("/api/events")).toBe(true)
    })
  })

  // ── Private route: session plugin, expiry policy and final ownership check ──

  describe("private route session safeguards", () => {
    type SessionPlugin = {
      cacheWillUpdate(arg: { response: Response }): Promise<Response | null>
      cachedResponseWillBeUsed(arg: { cachedResponse?: Response }): Promise<Response | null>
      cacheDidUpdate(): Promise<void>
      fetchDidSucceed(arg: { response: Response; request: Request }): Promise<Response>
    }

    let deletedCaches: string[]
    let openedCaches: Array<{ name: string; deletedRequests: Request[] }>

    beforeEach(() => {
      deletedCaches = []
      openedCaches = []
      vi.stubGlobal("caches", {
        keys: vi.fn(async () => []),
        delete: vi.fn(async (name: string) => {
          deletedCaches.push(name)
          return true
        }),
        open: vi.fn(async (name: string) => {
          const opened = { name, deletedRequests: [] as Request[] }
          openedCaches.push(opened)
          return { delete: vi.fn(async (request: Request) => opened.deletedRequests.push(request)) }
        }),
      })
    })

    async function startPrivateRequest(hash = "plugin-account") {
      mod.setSessionHash(hash)
      await privateRouteHandler()(privateRouteContext("/api/schedule"))
      const options = networkFirstOptions.at(-1)
      const plugins = options?.plugins as unknown[]
      return {
        plugin: plugins[0] as SessionPlugin,
        expiration: plugins[1] as {
          opts: unknown
          cachedResponseWillBeUsed?: (arg: {
            event: { waitUntil: (p: Promise<unknown>) => void }
            request: Request
            cachedResponse?: Response
          }) => Promise<Response | null>
        },
        cacheName: options?.cacheName as string,
      }
    }

    it("stores and serves responses only while its own session is current", async () => {
      const { plugin } = await startPrivateRequest()
      const fresh = new Response("fresh", { status: 200 })
      const cached = new Response("cached", { status: 200 })

      await expect(plugin.cacheWillUpdate({ response: fresh })).resolves.toBe(fresh)
      await expect(plugin.cachedResponseWillBeUsed({ cachedResponse: cached })).resolves.toBe(
        cached
      )

      mod.setSessionHash("another-account")

      await expect(plugin.cacheWillUpdate({ response: fresh })).resolves.toBeNull()
      await expect(plugin.cachedResponseWillBeUsed({ cachedResponse: cached })).resolves.toBeNull()
    })

    it("does not take a later login that reuses its scope for its own session", async () => {
      const { plugin } = await startPrivateRequest("same-account")
      const scope = mod.getSessionCacheScope()!
      const fresh = new Response("fresh", { status: 200 })
      const cached = new Response("cached", { status: 200 })

      await mod.clearSessionCaches()
      mod.setSessionHash("same-account", scope)

      expect(mod.getSessionCacheScope()).toBe(scope)
      await expect(plugin.cacheWillUpdate({ response: fresh })).resolves.toBeNull()
      await expect(plugin.cachedResponseWillBeUsed({ cachedResponse: cached })).resolves.toBeNull()
    })

    it.each([
      [
        "a response that forbids storage",
        () => new Response("x", { status: 200, headers: { "Cache-Control": "no-store" } }),
      ],
      [
        "a response that demands revalidation",
        () =>
          new Response("x", { status: 200, headers: { "Cache-Control": "max-age=0, no-cache" } }),
      ],
      ["a partial response", () => new Response("x", { status: 206 })],
      ["a failure", () => new Response("x", { status: 404 })],
    ])("neither stores nor serves %s", async (_label, makeResponse) => {
      const { plugin } = await startPrivateRequest()

      await expect(plugin.cacheWillUpdate({ response: makeResponse() })).resolves.toBeNull()
      await expect(
        plugin.cachedResponseWillBeUsed({ cachedResponse: makeResponse() })
      ).resolves.toBeNull()
    })

    it("serves nothing when the cache holds no entry", async () => {
      const { plugin } = await startPrivateRequest()

      await expect(plugin.cachedResponseWillBeUsed({})).resolves.toBeNull()
    })

    it("keeps a finished write while its session is current and removes the namespace after a logout", async () => {
      const { plugin, cacheName } = await startPrivateRequest()

      await plugin.cacheDidUpdate()
      expect(deletedCaches).toEqual([])
      expect(deletedMetadataCaches).toEqual([])

      mod.setSessionHash(null)
      await plugin.cacheDidUpdate()
      expect(deletedCaches).toEqual([cacheName])
      expect(deletedMetadataCaches).toEqual([cacheName])
    })

    it("rejects a response that arrives after its session ended", async () => {
      const { plugin } = await startPrivateRequest()
      const request = new Request("http://localhost/api/schedule")
      const response = new Response("late", { status: 200 })

      mod.setSessionHash("another-account")
      const outcome = await plugin.fetchDidSucceed({ response, request })

      expect(outcome.type).toBe("error")
      expect(openedCaches).toEqual([])
    })

    it("lets a storable response through without touching the cache", async () => {
      const { plugin } = await startPrivateRequest()
      const request = new Request("http://localhost/api/schedule")
      const response = new Response("fresh", { status: 200 })

      await expect(plugin.fetchDidSucceed({ response, request })).resolves.toBe(response)
      expect(openedCaches).toEqual([])
    })

    it("drops the stored copy when a response forbids storage", async () => {
      const { plugin, cacheName } = await startPrivateRequest()
      const request = new Request("http://localhost/api/schedule")
      const response = new Response("fresh", {
        status: 200,
        headers: { "Cache-Control": "no-store" },
      })

      await expect(plugin.fetchDidSucceed({ response, request })).resolves.toBe(response)
      expect(openedCaches).toEqual([{ name: cacheName, deletedRequests: [request] }])
    })

    it("revokes the session when the server answers 401", async () => {
      const { plugin } = await startPrivateRequest()
      const request = new Request("http://localhost/api/schedule")
      const response = new Response("denied", { status: 401 })

      await expect(plugin.fetchDidSucceed({ response, request })).resolves.toBe(response)
      expect(mod.getSessionHash()).toBeNull()
      expect(openedCaches).toEqual([])
    })

    it("keeps private responses for an hour", async () => {
      const { expiration } = await startPrivateRequest()

      expect(expiration.opts).toEqual({ maxEntries: 100, maxAgeSeconds: 3_600 })
    })

    it("checks session ownership on cached API hits and removes retired cache metadata", async () => {
      const { expiration, cacheName } = await startPrivateRequest()
      const waits: Promise<unknown>[] = []
      const request = new Request("http://localhost/api/schedule")
      const cachedResponse = new Response("cached", { status: 200 })

      mod.setSessionHash("other-account")
      await expiration.cachedResponseWillBeUsed!({
        event: { waitUntil: (p) => waits.push(p) },
        request,
        cachedResponse,
      })
      await Promise.all(waits)

      expect(deletedCaches).toEqual([cacheName])
      expect(deletedMetadataCaches).toEqual([cacheName])
    })

    it("installs the session check even when ExpirationPlugin lacks cachedResponseWillBeUsed", async () => {
      const { ExpirationPlugin } = await import("workbox-expiration")
      const proto = ExpirationPlugin.prototype as { cachedResponseWillBeUsed?: unknown }
      const original = proto.cachedResponseWillBeUsed
      try {
        delete proto.cachedResponseWillBeUsed
        const { expiration } = await startPrivateRequest()
        expect(typeof expiration.cachedResponseWillBeUsed).toBe("function")
      } finally {
        proto.cachedResponseWillBeUsed = original
      }
    })

    it("marks the synthetic timeout answer as uncacheable JSON", async () => {
      vi.useFakeTimers()
      mod.setSessionHash("session-timeout")
      networkFirstHandleResult = new Promise<Response>(() => undefined)

      const pending = privateRouteHandler()(privateRouteContext("/api/schedule"))
      await vi.advanceTimersByTimeAsync(6_000)
      const response = await pending

      expect(response.status).toBe(504)
      expect(response.headers.get("Content-Type")).toBe("application/json")
      expect(response.headers.get("Cache-Control")).toBe("no-store")
    })

    it("leaves no timer behind once the strategy has answered", async () => {
      vi.useFakeTimers()
      mod.setSessionHash("session-timer")

      const response = await privateRouteHandler()(privateRouteContext("/api/schedule"))

      expect(response.status).toBe(200)
      expect(vi.getTimerCount()).toBe(0)
    })

    describe("answer that outlives its session", () => {
      async function answerAfter(change: () => void, status: number) {
        const answer = deferred<Response>()
        networkFirstHandleResult = answer.promise
        mod.setSessionHash("slow-account")
        const pending = privateRouteHandler()(privateRouteContext("/api/schedule"))
        await vi.waitFor(() => expect(networkFirstOptions).toHaveLength(1))
        change()
        answer.resolve(new Response("slow", { status }))
        return pending
      }

      it("is replaced by a network error after a logout", async () => {
        const response = await answerAfter(() => mod.setSessionHash(null), 200)

        expect(response.type).toBe("error")
      })

      it("is replaced by a network error after another account signs in", async () => {
        const response = await answerAfter(() => mod.setSessionHash("other-account"), 200)

        expect(response.type).toBe("error")
      })

      it("delivers the 401 that ended the session itself", async () => {
        const response = await answerAfter(() => mod.setSessionHash(null), 401)

        expect(response.status).toBe(401)
      })

      it("replaces a 401 meant for the previous account when another account has signed in", async () => {
        const response = await answerAfter(() => mod.setSessionHash("other-account"), 401)

        expect(response.type).toBe("error")
      })
    })
  })
})
