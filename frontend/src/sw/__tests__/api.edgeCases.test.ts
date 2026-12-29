// Behavioral edge-case tests for sw/api.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { deferred } from "@/tests/helpers/testHarness"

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
  const names = new Set<string>()
  return {
    keys: vi.fn(async () => [...names]),
    delete: vi.fn(async (name: string) => names.delete(name)),
    open: vi.fn(async (name: string) => {
      names.add(name)
      return {
        match: vi.fn(),
        put: vi.fn(),
        delete: vi.fn(),
      }
    }),
  }
}

describe("service-worker api session state edge cases", () => {
  let api: typeof import("../api")

  beforeEach(async () => {
    vi.resetModules()
    const cachesMock = createMemoryCaches()
    vi.stubGlobal("caches", cachesMock)
    vi.stubGlobal("MessageChannel", TestMessageChannel)
    vi.stubGlobal("self", {
      caches: cachesMock,
      location: new URL("https://app.test/"),
    })
    api = await import("../api")
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it("clears the earlier suspension timer so a prior suspension cannot prematurely end a later one", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    api.setSessionHash("hash-a", "hash-a:scope-1")

    await api.suspendSessionCaches()
    await vi.advanceTimersByTimeAsync(1_000)
    api.setSessionHash("hash-a", "hash-a:scope-1")

    await vi.advanceTimersByTimeAsync(1_000)
    const fence = api.captureSessionFence()
    await api.suspendSessionCaches()

    let settled = false
    const pendingOwnership = api.ownsSession(fence.scope, fence.lineage).then((owned) => {
      settled = true
      return owned
    })

    await vi.advanceTimersByTimeAsync(2_500)
    expect(settled).toBe(false)

    api.setSessionHash("hash-a", "hash-a:scope-1")
    await expect(pendingOwnership).resolves.toBe(true)
  })

  it("clears the earlier identity-window timer so a prior window cannot prematurely close a later one", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })

    await api.suspendSessionCaches()
    await vi.advanceTimersByTimeAsync(1_000)
    api.setSessionHash("hash-a", "hash-a:scope-1")

    await vi.advanceTimersByTimeAsync(1_000)
    await api.suspendSessionCaches()

    let settled = false
    const pendingWait = api.waitForIdentityWindow().then((waited) => {
      settled = true
      return waited
    })

    await vi.advanceTimersByTimeAsync(2_500)
    expect(settled).toBe(false)

    api.setSessionHash("hash-a", "hash-a:scope-1")
    await expect(pendingWait).resolves.toBe(true)
  })

  it("resolves waitForIdentityWindow to false when no suspension window is open", async () => {
    await expect(api.waitForIdentityWindow()).resolves.toBe(false)
  })

  it("validates session hash presence, whitespace, and the 128-character length boundary", () => {
    api.setSessionHash("")
    expect(api.getSessionHash()).toBeNull()
    expect(api.getSessionCacheScope()).toBeNull()

    api.setSessionHash("   \t\n  ")
    expect(api.getSessionHash()).toBeNull()
    expect(api.getSessionCacheScope()).toBeNull()

    const exactLimitHash = "a".repeat(128)
    api.setSessionHash(exactLimitHash)
    expect(api.getSessionHash()).toBe(exactLimitHash)
    expect(api.getSessionCacheScope()?.startsWith(`${exactLimitHash}:`)).toBe(true)

    const overLimitHash = "b".repeat(129)
    api.setSessionHash(overLimitHash)
    expect(api.getSessionHash()).toBeNull()
    expect(api.getSessionCacheScope()).toBeNull()
  })

  it("validates restoredScope hash prefix and the 256-character length boundary", () => {
    api.setSessionHash("hash-a", "hash-b:nonce-1")
    expect(api.getSessionHash()).toBe("hash-a")
    expect(api.getSessionCacheScope()).not.toBe("hash-b:nonce-1")
    expect(api.getSessionCacheScope()?.startsWith("hash-a:")).toBe(true)

    api.setSessionHash("hash-c", "hash-c-missing-colon")
    expect(api.getSessionCacheScope()).not.toBe("hash-c-missing-colon")
    expect(api.getSessionCacheScope()?.startsWith("hash-c:")).toBe(true)

    const exactPrefix = "hash-d:"
    const exact256Scope = exactPrefix + "x".repeat(256 - exactPrefix.length)
    api.setSessionHash("hash-d", exact256Scope)
    expect(api.getSessionCacheScope()).toBe(exact256Scope)

    const overPrefix = "hash-e:"
    const over256Scope = overPrefix + "y".repeat(257 - overPrefix.length)
    api.setSessionHash("hash-e", over256Scope)
    expect(api.getSessionCacheScope()).not.toBe(over256Scope)
    expect(api.getSessionCacheScope()?.startsWith(overPrefix)).toBe(true)
  })

  it("preserves scope and lineage on idempotent setSessionHash calls and rotates on a new scope", async () => {
    api.setSessionHash("hash-a", "hash-a:scope-1")
    const initialFence = api.captureSessionFence()

    api.setSessionHash("hash-a")
    expect(api.captureSessionFence()).toEqual(initialFence)
    await expect(api.ownsSession(initialFence.scope, initialFence.lineage)).resolves.toBe(true)

    api.setSessionHash("hash-a", "hash-a:scope-1")
    expect(api.captureSessionFence()).toEqual(initialFence)
    await expect(api.ownsSession(initialFence.scope, initialFence.lineage)).resolves.toBe(true)

    api.setSessionHash("hash-a", "hash-a:scope-2")
    const rotatedFence = api.captureSessionFence()
    expect(rotatedFence.scope).toBe("hash-a:scope-2")
    expect(rotatedFence.lineage).not.toBe(initialFence.lineage)
    await expect(api.ownsSession(initialFence.scope, initialFence.lineage)).resolves.toBe(false)
  })

  it("abandons an in-flight ensureSessionIdentity lookup when clearSessionCaches clears an active session", async () => {
    api.setSessionHash("hash-a", "hash-a:scope-1")

    const clientLookup = deferred<{
      type: string
      postMessage: (msg: unknown, ports: Array<{ postMessage: (data: unknown) => void }>) => void
    }>()
    const postMessage = vi.fn(
      (_msg: unknown, ports: Array<{ postMessage: (data: unknown) => void }>) => {
        ports[0]?.postMessage({
          sessionHash: "hash-a",
          sessionScope: "hash-a:scope-1",
        })
      }
    )
    vi.stubGlobal("self", {
      clients: { get: () => clientLookup.promise },
      location: new URL("https://app.test/"),
    })

    const fetchEvent = Object.assign(new Event("fetch"), { clientId: "client-a" })
    const identityPromise = api.ensureSessionIdentity(fetchEvent)

    await api.clearSessionCaches()
    clientLookup.resolve({ type: "window", postMessage })

    await expect(identityPromise).resolves.toBe(false)
    expect(postMessage).not.toHaveBeenCalled()
    expect(api.getSessionHash()).toBeNull()
  })

  it("rejects a late ensureSessionIdentity reply when clearSessionCaches runs from a cold worker", async () => {
    expect(api.getSessionHash()).toBeNull()

    const replyPortDeferred = deferred<{ postMessage: (data: unknown) => void }>()
    const postMessage = vi.fn(
      (_msg: unknown, ports: Array<{ postMessage: (data: unknown) => void }>) => {
        replyPortDeferred.resolve(ports[0]!)
      }
    )
    vi.stubGlobal("self", {
      clients: { get: vi.fn(async () => ({ type: "window", postMessage })) },
      location: new URL("https://app.test/"),
    })

    const fetchEvent = Object.assign(new Event("fetch"), { clientId: "client-cold" })
    const identityPromise = api.ensureSessionIdentity(fetchEvent)
    const replyPort = await replyPortDeferred.promise

    await api.clearSessionCaches()
    replyPort.postMessage({
      sessionHash: "hash-a",
      sessionScope: "hash-a:scope-1",
    })

    await expect(identityPromise).resolves.toBe(false)
    expect(api.getSessionHash()).toBeNull()
    expect(api.getSessionCacheScope()).toBeNull()
  })

  it("never reuses a prior session lineage across repeated clears and same-scope login", async () => {
    const anonymousFence = api.captureSessionFence()

    api.setSessionHash("hash-a", "hash-a:scope-1")
    const authenticatedFence = api.captureSessionFence()

    await api.clearSessionCaches()
    await expect(api.ownsSession(anonymousFence.scope, anonymousFence.lineage)).resolves.toBe(false)

    await api.clearSessionCaches()
    api.setSessionHash("hash-a", "hash-a:scope-1")

    const reloginFence = api.captureSessionFence()
    expect(reloginFence.lineage).not.toBe(authenticatedFence.lineage)
    await expect(
      api.ownsSession(authenticatedFence.scope, authenticatedFence.lineage)
    ).resolves.toBe(false)
  })

  it("ends an active suspension immediately when setSessionHash establishes a different session", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    api.setSessionHash("hash-a", "hash-a:scope-1")
    const fenceA = api.captureSessionFence()

    await api.suspendSessionCaches()
    let settled = false
    const pendingOwnership = api.ownsSession(fenceA.scope, fenceA.lineage).then((owned) => {
      settled = true
      return owned
    })

    api.setSessionHash("hash-b", "hash-b:scope-2")
    await vi.advanceTimersByTimeAsync(0)

    expect(settled).toBe(true)
    await expect(pendingOwnership).resolves.toBe(false)

    api.setSessionHash("hash-a", "hash-a:scope-1")
    await expect(api.ownsSession(fenceA.scope, fenceA.lineage)).resolves.toBe(false)
  })

  it("owns a session only for a fence that matches both its scope and its lineage", async () => {
    api.setSessionHash("hash-a", "hash-a:scope-1")
    const fence = api.captureSessionFence()

    await expect(api.ownsSession(fence.scope, fence.lineage)).resolves.toBe(true)
    await expect(api.ownsSession("hash-a:scope-2", fence.lineage)).resolves.toBe(false)
    await expect(api.ownsSession(fence.scope, fence.lineage + 1)).resolves.toBe(false)
    await expect(api.ownsSession(null, fence.lineage)).resolves.toBe(false)
  })

  it("resolves ownsSession to false immediately when suspended with no active session", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    try {
      const fence = api.captureSessionFence()
      expect(fence.scope).toBeNull()

      await api.suspendSessionCaches()

      let settled = false
      const pendingOwnership = api.ownsSession(fence.scope, fence.lineage).then((owned) => {
        settled = true
        return owned
      })

      await vi.advanceTimersByTimeAsync(0)
      expect(settled).toBe(true)
      await expect(pendingOwnership).resolves.toBe(false)
    } finally {
      await api.clearSessionCaches()
    }
  })

  describe("while a suspension is waiting for the page to publish its identity", () => {
    async function suspendedFence() {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
      api.setSessionHash("hash-a", "hash-a:scope-1")
      const fence = api.captureSessionFence()
      await api.suspendSessionCaches()
      return fence
    }

    async function settlesWithin(promise: Promise<boolean>) {
      let settled = false
      void promise.then(() => {
        settled = true
      })
      await vi.advanceTimersByTimeAsync(10)
      return settled
    }

    it("answers a fence of another scope at once instead of waiting", async () => {
      const fence = await suspendedFence()
      const otherScope = api.ownsSession("hash-b:scope-2", fence.lineage)

      expect(await settlesWithin(otherScope)).toBe(true)
      await expect(otherScope).resolves.toBe(false)
    })

    it("answers a fence of another lineage at once instead of waiting", async () => {
      const fence = await suspendedFence()
      const otherLineage = api.ownsSession(fence.scope, fence.lineage + 1_000)

      expect(await settlesWithin(otherLineage)).toBe(true)
      await expect(otherLineage).resolves.toBe(false)
    })

    it("refuses a waiting fence when a clear and a login of the same scope follow in one turn", async () => {
      const fence = await suspendedFence()
      const waiting = api.ownsSession(fence.scope, fence.lineage)

      void api.clearSessionCaches()
      api.setSessionHash("hash-a", "hash-a:scope-1")

      expect(api.getSessionCacheScope()).toBe(fence.scope)
      await expect(waiting).resolves.toBe(false)
    })
  })

  describe("ensureSessionIdentity handshake", () => {
    const event = Object.assign(new Event("fetch"), { clientId: "client-a" })

    function answeringWindow(reply: unknown) {
      return {
        type: "window",
        postMessage: vi.fn(
          (_message: unknown, ports: Array<{ postMessage: (data: unknown) => void }>) => {
            ports[0]?.postMessage(reply)
          }
        ),
      }
    }

    function stubWorkerClient(client: unknown) {
      vi.stubGlobal("self", {
        clients: { get: vi.fn(async () => client) },
        location: new URL("https://app.test/"),
      })
    }

    async function settlesWithin(promise: Promise<boolean>) {
      let settled = false
      void promise.then(
        () => {
          settled = true
        },
        () => {
          settled = true
        }
      )
      await vi.advanceTimersByTimeAsync(10)
      return settled
    }

    it.each([
      ["no client registry", undefined],
      ["a client registry that cannot look a client up", {}],
    ])("fails closed with %s", async (_label, clients) => {
      vi.stubGlobal("self", { clients, location: new URL("https://app.test/") })

      await expect(api.ensureSessionIdentity(event)).resolves.toBe(false)
    })

    it("fails closed without any event to identify the page by", async () => {
      await expect(api.ensureSessionIdentity()).resolves.toBe(false)
    })

    it("does not ask a client that is not a window", async () => {
      const worker = answeringWindow({ sessionHash: "hash-a", sessionScope: "hash-a:scope-1" })
      stubWorkerClient({ ...worker, type: "worker" })

      await expect(api.ensureSessionIdentity(event)).resolves.toBe(false)
      expect(worker.postMessage).not.toHaveBeenCalled()
      expect(api.getSessionHash()).toBeNull()
    })

    it("adopts the identity a window publishes and answers true", async () => {
      stubWorkerClient(answeringWindow({ sessionHash: "hash-a", sessionScope: "hash-a:scope-1" }))

      await expect(api.ensureSessionIdentity(event)).resolves.toBe(true)
      expect(api.getSessionHash()).toBe("hash-a")
      expect(api.getSessionCacheScope()).toBe("hash-a:scope-1")
    })

    it.each([
      ["a hash that is not a string", { sessionHash: 5, sessionScope: "5:scope-1" }],
      ["a scope that is not a string", { sessionHash: "hash-b", sessionScope: 7 }],
      [
        "a scope that does not start with the hash",
        { sessionHash: "hash-b", sessionScope: "other:scope-1" },
      ],
    ])("rejects %s and keeps the established session", async (_label, reply) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
      api.setSessionHash("hash-a", "hash-a:scope-1")
      stubWorkerClient(answeringWindow(reply))

      const identity = api.ensureSessionIdentity(event)

      expect(await settlesWithin(identity)).toBe(true)
      await expect(identity).resolves.toBe(false)
      expect(api.getSessionHash()).toBe("hash-a")
      expect(api.getSessionCacheScope()).toBe("hash-a:scope-1")
    })

    it("does not confirm a scope beyond the length limit, which is replaced by a fresh one", async () => {
      const longScope = `hash-b:${"x".repeat(250)}`
      stubWorkerClient(answeringWindow({ sessionHash: "hash-b", sessionScope: longScope }))

      await expect(api.ensureSessionIdentity(event)).resolves.toBe(false)
      expect(api.getSessionCacheScope()).not.toBe(longScope)
    })

    it("leaves no timer behind once a window has answered", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
      stubWorkerClient(answeringWindow({ sessionHash: "hash-a", sessionScope: "hash-a:scope-1" }))

      await expect(api.ensureSessionIdentity(event)).resolves.toBe(true)

      expect(vi.getTimerCount()).toBe(0)
    })

    it("answers false at once and leaves no timer behind when the window cannot be messaged", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
      stubWorkerClient({
        type: "window",
        postMessage: () => {
          throw new DOMException("Detached client")
        },
      })

      const identity = api.ensureSessionIdentity(event)

      expect(await settlesWithin(identity)).toBe(true)
      await expect(identity).resolves.toBe(false)
      expect(vi.getTimerCount()).toBe(0)
    })

    it("closes both ends of the reply channel when the handshake ends", async () => {
      const closed: string[] = []
      vi.stubGlobal(
        "MessageChannel",
        class {
          readonly port1 = {
            onmessage: null as ((event: { data: unknown }) => void) | null,
            close: () => closed.push("port1"),
          }
          readonly port2 = {
            postMessage: (data: unknown) => {
              queueMicrotask(() => this.port1.onmessage?.({ data }))
            },
            close: () => closed.push("port2"),
          }
        }
      )
      stubWorkerClient(answeringWindow({ sessionHash: "hash-a", sessionScope: "hash-a:scope-1" }))

      await api.ensureSessionIdentity(event)

      expect([...closed].sort()).toEqual(["port1", "port2"])
    })
  })
})

interface CapturedRouteMatchOptions {
  url: URL
  request: Request
  event: ExtendableEvent
  sameOrigin: boolean
}

interface CapturedRouteHandlerOptions {
  url: URL
  request: Request
  event: ExtendableEvent
}

interface CapturedApiRoute {
  match: (options: CapturedRouteMatchOptions) => unknown
  handler: (options: CapturedRouteHandlerOptions) => Promise<Response>
}

function createTrackedCaches() {
  const names = new Set<string>()
  const match = vi.fn(async () => undefined)
  const put = vi.fn(async () => undefined)
  const del = vi.fn(async () => true)
  const cache = { match, put, delete: del }
  return {
    cache,
    keys: vi.fn(async () => [...names]),
    delete: vi.fn(async (name: string) => names.delete(name)),
    match: vi.fn(async () => undefined),
    open: vi.fn(async (name: string) => {
      names.add(name)
      return cache
    }),
  }
}

function createFetchEvent(request: Request, clientId = "client-a") {
  const waitUntilTasks: Array<Promise<unknown>> = []
  const event = Object.assign(new Event("fetch"), {
    clientId,
    request,
    waitUntil: (promise: Promise<unknown>) => {
      waitUntilTasks.push(promise)
    },
  })
  return { event, waitUntilTasks }
}

function createNavigateRequest(href: string): Request {
  const request = new Request(href, { method: "GET" })
  Object.defineProperty(request, "mode", { value: "navigate", configurable: true })
  return request
}

async function flushMicrotasks(turns = 20): Promise<void> {
  for (let index = 0; index < turns; index += 1) {
    await Promise.resolve()
  }
}

describe("service-worker precaching and route bypass", () => {
  let trackedCaches: ReturnType<typeof createTrackedCaches>
  let registeredApiRoutes: CapturedApiRoute[]
  let registeredNavigationRoutes: unknown[]
  let windowClient: {
    type: "window"
    postMessage: ReturnType<typeof vi.fn>
  }

  beforeEach(() => {
    vi.resetModules()
    trackedCaches = createTrackedCaches()
    registeredApiRoutes = []
    registeredNavigationRoutes = []
    windowClient = {
      type: "window",
      postMessage: vi.fn(
        (_message: unknown, ports: Array<{ postMessage: (data: unknown) => void }>) => {
          ports[0]?.postMessage({ sessionHash: "hash-a", sessionScope: "hash-a:scope-1" })
        }
      ),
    }

    vi.stubGlobal("caches", trackedCaches)
    vi.stubGlobal("MessageChannel", TestMessageChannel)
    vi.stubGlobal("self", {
      __WB_MANIFEST: [],
      caches: trackedCaches,
      clients: { get: vi.fn(async () => windowClient) },
      location: new URL("https://app.test/"),
      addEventListener: vi.fn(),
    })

    vi.doMock("workbox-precaching", () => ({
      precacheAndRoute: vi.fn(),
      cleanupOutdatedCaches: vi.fn(),
      matchPrecache: vi.fn(
        async () => new Response("<html>shell</html>", { headers: { "Content-Type": "text/html" } })
      ),
    }))

    vi.doMock("workbox-routing", async () => {
      const actual = await vi.importActual<typeof import("workbox-routing")>("workbox-routing")
      return {
        ...actual,
        registerRoute: vi.fn(
          (
            capture:
              | ((options: CapturedRouteMatchOptions) => unknown)
              | InstanceType<typeof actual.NavigationRoute>,
            handler?: (options: CapturedRouteHandlerOptions) => Promise<Response>
          ) => {
            if (capture instanceof actual.NavigationRoute) {
              registeredNavigationRoutes.push(capture)
            } else if (typeof handler === "function") {
              registeredApiRoutes.push({ match: capture, handler })
            }
            return capture
          }
        ),
      }
    })
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.doUnmock("workbox-routing")
    vi.doUnmock("workbox-precaching")
    vi.resetModules()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it("excludes API file downloads from NavigationRoute while still matching SPA routes", async () => {
    const { NavigationRoute } = await import("workbox-routing")
    const { initPrecaching } = await import("../precaching")

    initPrecaching()

    const navRoute = registeredNavigationRoutes[0]
    expect(navRoute).toBeInstanceOf(NavigationRoute)
    if (!(navRoute instanceof NavigationRoute)) {
      throw new Error("Expected NavigationRoute")
    }

    const dashboardUrl = new URL("https://app.test/dashboard")
    const dashboardRequest = createNavigateRequest(dashboardUrl.href)
    const dashboardEvent = createFetchEvent(dashboardRequest).event
    expect(
      navRoute.match({
        url: dashboardUrl,
        request: dashboardRequest,
        event: dashboardEvent,
        sameOrigin: true,
      })
    ).toBe(true)

    const apiFileUrl = new URL("https://app.test/api/v1/events/123/files/report.pdf")
    const apiFileRequest = createNavigateRequest(apiFileUrl.href)
    const apiFileEvent = createFetchEvent(apiFileRequest).event
    expect(
      navRoute.match({
        url: apiFileUrl,
        request: apiFileRequest,
        event: apiFileEvent,
        sameOrigin: true,
      })
    ).toBe(false)

    const chatFileUrl = new URL("https://app.test/api/v1/chats/chat-1/attachments/file.pdf")
    const chatFileRequest = createNavigateRequest(chatFileUrl.href)
    const chatFileEvent = createFetchEvent(chatFileRequest).event
    expect(
      navRoute.match({
        url: chatFileUrl,
        request: chatFileRequest,
        event: chatFileEvent,
        sameOrigin: true,
      })
    ).toBe(false)
  })

  it.each(["/api/v1/chats/123/attachments/photo.png", "/api/v1/events/123/files/doc.pdf"])(
    "bypasses CacheStorage and the 6s timeout for private file %s",
    async (pathname) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
      const pendingFetch = deferred<Response>()
      const fetchMock = vi.fn().mockReturnValueOnce(pendingFetch.promise)
      vi.stubGlobal("fetch", fetchMock)

      const api = await import("../api")
      api.initApiCaching()
      const route = registeredApiRoutes[0]
      expect(route).toBeDefined()

      const url = new URL(`https://app.test${pathname}`)
      const request = new Request(url.href, { method: "GET" })
      const { event, waitUntilTasks } = createFetchEvent(request)
      expect(route!.match({ url, request, event, sameOrigin: true })).toBe(true)

      let settled = false
      const handlerPromise = route!.handler({ url, request, event }).then((response) => {
        settled = true
        return response
      })

      try {
        await flushMicrotasks()
        expect(fetchMock).toHaveBeenCalledTimes(1)

        await vi.advanceTimersByTimeAsync(6_500)
        expect(settled).toBe(false)
        expect(trackedCaches.open).not.toHaveBeenCalled()
        expect(trackedCaches.cache.match).not.toHaveBeenCalled()
        expect(trackedCaches.cache.put).not.toHaveBeenCalled()

        pendingFetch.resolve(new Response("file-bytes", { status: 200 }))
        const response = await handlerPromise
        expect(response.status).toBe(200)
        expect(await response.text()).toBe("file-bytes")

        await Promise.allSettled(waitUntilTasks)
        expect(trackedCaches.open).not.toHaveBeenCalled()
        expect(trackedCaches.cache.match).not.toHaveBeenCalled()
        expect(trackedCaches.cache.put).not.toHaveBeenCalled()
      } finally {
        pendingFetch.resolve(new Response("cleanup", { status: 200 }))
      }
    }
  )

  it.each(["/api/v1/chats/123/attachments/photo.png", "/api/v1/events/123/files/doc.pdf"])(
    "fences private file %s with Response.error() when the session ends in flight",
    async (pathname) => {
      const pendingFetch = deferred<Response>()
      const fetchMock = vi.fn().mockReturnValueOnce(pendingFetch.promise)
      vi.stubGlobal("fetch", fetchMock)

      const api = await import("../api")
      api.initApiCaching()
      const route = registeredApiRoutes[0]
      expect(route).toBeDefined()

      const url = new URL(`https://app.test${pathname}`)
      const request = new Request(url.href, { method: "GET" })
      const { event, waitUntilTasks } = createFetchEvent(request)
      expect(route!.match({ url, request, event, sameOrigin: true })).toBe(true)

      const handlerPromise = route!.handler({ url, request, event })
      try {
        await flushMicrotasks()
        expect(fetchMock).toHaveBeenCalledTimes(1)

        await api.clearSessionCaches()
        pendingFetch.resolve(new Response("private-bytes", { status: 200 }))

        const response = await handlerPromise
        expect(response.type).toBe("error")

        await Promise.allSettled(waitUntilTasks)
        expect(trackedCaches.open).not.toHaveBeenCalled()
        expect(trackedCaches.cache.match).not.toHaveBeenCalled()
        expect(trackedCaches.cache.put).not.toHaveBeenCalled()
      } finally {
        pendingFetch.resolve(new Response("cleanup", { status: 200 }))
      }
    }
  )

  it.each([
    "/api/v1/admin/audit",
    "/api/v1/users",
    "/api/v1/users/123",
    "/api/v1/push/admin/topics/123",
  ])("evicts stale cache without reading or writing CacheStorage for %s", async (pathname) => {
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: {
            "Content-Type": "application/json",
            "Cache-Control": "private, no-store",
          },
        })
    )
    vi.stubGlobal("fetch", fetchMock)

    const api = await import("../api")
    api.initApiCaching()
    const route = registeredApiRoutes[0]
    expect(route).toBeDefined()

    const url = new URL(`https://app.test${pathname}`)
    const request = new Request(url.href, { method: "GET" })
    const { event, waitUntilTasks } = createFetchEvent(request)

    expect(route!.match({ url, request, event, sameOrigin: true })).toBe(true)
    const response = await route!.handler({ url, request, event })
    expect(response.status).toBe(200)
    await Promise.allSettled(waitUntilTasks)

    expect(trackedCaches.match).not.toHaveBeenCalled()
    expect(trackedCaches.cache.match).not.toHaveBeenCalled()
    expect(trackedCaches.cache.put).not.toHaveBeenCalled()
    expect(trackedCaches.open).toHaveBeenCalledWith("api-cache:hash-a:scope-1")
    expect(trackedCaches.cache.delete).toHaveBeenCalledWith(request)
  })

  it.each([
    "/api/v1/%75sers/123",
    "/api/v1/chats/chat-1/attachments%2Fsecret.pdf",
    "/api/v1/events/ev-1/files%2Fdoc.pdf",
    "/api/v1/search/",
    "/api/v1/admin",
    "/api/v1/push/admin",
  ])("never reads from or writes to CacheStorage for bypass path %s", async (pathname) => {
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
    )
    vi.stubGlobal("fetch", fetchMock)

    const api = await import("../api")
    api.initApiCaching()
    const route = registeredApiRoutes[0]
    expect(route).toBeDefined()

    const url = new URL(`https://app.test${pathname}`)
    const request = new Request(url.href, { method: "GET" })
    const { event, waitUntilTasks } = createFetchEvent(request)

    expect(route!.match({ url, request, event, sameOrigin: true })).toBe(true)
    const response = await route!.handler({ url, request, event })
    expect(response.status).toBe(200)
    await Promise.allSettled(waitUntilTasks)

    expect(trackedCaches.open).not.toHaveBeenCalled()
    expect(trackedCaches.match).not.toHaveBeenCalled()
    expect(trackedCaches.cache.match).not.toHaveBeenCalled()
    expect(trackedCaches.cache.put).not.toHaveBeenCalled()
  })

  it("clears session caches on 401 for an uncached private path", async () => {
    await trackedCaches.open("api-cache:hash-a:scope-1")
    await trackedCaches.open("media-private:hash-a:scope-1")
    trackedCaches.open.mockClear()

    const fetchMock = vi.fn(async () => new Response("unauthorized", { status: 401 }))
    vi.stubGlobal("fetch", fetchMock)

    const api = await import("../api")
    api.initApiCaching()
    const route = registeredApiRoutes[0]
    expect(route).toBeDefined()

    const url = new URL("https://app.test/api/v1/users/123")
    const request = new Request(url.href, { method: "GET" })
    const { event, waitUntilTasks } = createFetchEvent(request)

    expect(route!.match({ url, request, event, sameOrigin: true })).toBe(true)
    const response = await route!.handler({ url, request, event })
    expect(response.status).toBe(401)
    await Promise.allSettled(waitUntilTasks)

    expect(api.getSessionHash()).toBeNull()
    expect(api.getSessionCacheScope()).toBeNull()
    expect(trackedCaches.delete).toHaveBeenCalledWith("api-cache:hash-a:scope-1")
    expect(trackedCaches.delete).toHaveBeenCalledWith("media-private:hash-a:scope-1")
    expect(trackedCaches.open).not.toHaveBeenCalled()
    expect(trackedCaches.cache.match).not.toHaveBeenCalled()
    expect(trackedCaches.cache.put).not.toHaveBeenCalled()
  })
})
