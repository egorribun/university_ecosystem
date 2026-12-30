import { MessageChannel } from "node:worker_threads"
import { act, renderHook, waitFor } from "@testing-library/react"
import { useSessionCrypto } from "@/hooks/auth/useSessionCrypto"
import http from "@/api/client"
import { cryptoWorker } from "@/utils/cryptoWorker"
import { fetchCampusTimezone } from "@/api/hooks/campusConfig"
import { SERVICE_WORKER_MESSAGE_TYPES } from "@/constants/serviceWorkerMessages"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

// Exercise the real Workbox NetworkFirst lifecycle, including asynchronous
// cache.put and event.waitUntil, rather than a mock strategy returning a fixture.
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
vi.mock("workbox-expiration", () => ({
  ExpirationPlugin: class {
    async cachedResponseWillBeUsed({ cachedResponse }: { cachedResponse?: Response | null }) {
      return cachedResponse ?? null
    }
  },
  CacheExpiration: class {
    updateTimestamp = async () => undefined
    expireEntries = async () => undefined
    delete = async () => undefined
  },
}))

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

const entries = new Map<string, Map<string, Response>>()
let beforePut: (() => Promise<void>) | undefined
const storage = {
  async open(name: string) {
    if (!entries.has(name)) entries.set(name, new Map())
    const cache = entries.get(name)!
    return {
      async match(request: Request | string) {
        return cache.get(typeof request === "string" ? request : request.url)?.clone()
      },
      async put(request: Request, response: Response) {
        await beforePut?.()
        cache.set(request.url, response.clone())
      },
      async delete(request: Request) {
        return cache.delete(request.url)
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
// Delivers the page's handshake reply synchronously, so that once the microtask
// queue drains a request has either started its fetch or is waiting for identity.
class ImmediateChannel {
  readonly port1 = { onmessage: null as ((event: { data: unknown }) => void) | null, close() {} }
  readonly port2 = { postMessage: (data: unknown) => this.port1.onmessage?.({ data }), close() {} }
}
function drainMicrotasks() {
  return new Promise<void>((done) => setTimeout(done, 0))
}

let api: typeof import("../api")
const fetchMock = vi.fn<typeof fetch>()
async function request(path = "/api/v1/events/my", init?: RequestInit, clientId = "client-a") {
  const req = new Request(`https://app.test${path}`, init)
  const waits: Promise<unknown>[] = []
  const event = Object.assign(new Event("fetch"), {
    clientId,

    waitUntil: (pending: Promise<unknown>) => {
      waits.push(pending)
    },
  }) as unknown as ExtendableEvent
  const route = routes.find((item) => item.match({ url: new URL(req.url), request: req }))!
  const response = await route.handle({ request: req, event })
  await Promise.all(waits)
  return response
}

beforeEach(async () => {
  entries.clear()
  routes.length = 0
  beforePut = undefined
  vi.resetModules()
  vi.stubGlobal("MessageChannel", MessageChannel)
  vi.stubGlobal("caches", storage)
  vi.stubGlobal("self", {
    caches: storage,
    location: new URL("https://app.test/"),
    __WB_DISABLE_DEV_LOGS: true,
    clients: {
      get: async () => ({
        type: "window",
        postMessage: (_data: unknown, ports: MessagePort[]) => {
          const scope = api.captureSessionFence().scope
          ports[0]!.postMessage({
            sessionHash: scope?.split(":", 1)[0] ?? null,
            sessionScope: scope,
          })
        },
      }),
    },
  })
  vi.stubGlobal("FetchEvent", class extends Event {})
  vi.stubGlobal("ExtendableEvent", Event)
  vi.stubGlobal("fetch", fetchMock)
  fetchMock.mockReset().mockImplementation(async () => new Response("private A"))
  api = await import("../api")
  api.initApiCaching()
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe("private API session isolation", () => {
  it("never stores a search answer, which names the user's own chats", async () => {
    api.setSessionHash("session-a")

    const found = await request("/api/v1/search?q=ann&type=all")
    await request("/api/v1/events")

    expect(await found.text()).toBe("private A")
    expect([...entries.values()].flatMap((cache) => [...cache.keys()])).toEqual([
      "https://app.test/api/v1/events",
    ])
  })

  it("stores revalidated private stats offline for the same session only and refuses no-cache", async () => {
    api.setSessionHash("session-a")
    const scopeA = api.captureSessionFence().scope
    expect(scopeA).not.toBeNull()

    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ attendance: 92 }), {
        status: 200,
        headers: {
          "Content-Type": "application/json",
          "Cache-Control": "private, max-age=0, must-revalidate",
          ETag: '"stats-v1"',
        },
      })
    )
    const online = await request("/api/v1/stats/attendance?period=30d")
    expect(await online.text()).toBe(JSON.stringify({ attendance: 92 }))
    expect(online.headers.get("ETag")).toBe('"stats-v1"')
    expect(
      entries.get(`api-cache:${scopeA}`)?.has("https://app.test/api/v1/stats/attendance?period=30d")
    ).toBe(true)

    fetchMock.mockRejectedValueOnce(new TypeError("offline"))
    const offlineSame = await request("/api/v1/stats/attendance?period=30d")
    expect(await offlineSame.text()).toBe(JSON.stringify({ attendance: 92 }))
    expect(offlineSame.headers.get("ETag")).toBe('"stats-v1"')

    api.setSessionHash("session-b")
    fetchMock.mockRejectedValueOnce(new TypeError("offline"))
    await expect(request("/api/v1/stats/attendance?period=30d")).rejects.toThrow()

    api.setSessionHash("session-a")
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ attendance: 88 }), {
        status: 200,
        headers: {
          "Content-Type": "application/json",
          "Cache-Control": "private, no-cache",
          ETag: '"stats-v2"',
        },
      })
    )
    const uncacheable = await request("/api/v1/stats/grades?period=30d")
    expect(await uncacheable.text()).toBe(JSON.stringify({ attendance: 88 }))
    expect(
      [...entries.values()].every(
        (cache) => !cache.has("https://app.test/api/v1/stats/grades?period=30d")
      )
    ).toBe(true)
    fetchMock.mockRejectedValueOnce(new TypeError("offline"))
    await expect(request("/api/v1/stats/grades?period=30d")).rejects.toThrow()

    await api.clearSessionCaches()
    expect(entries.size).toBe(0)
  })

  it("keeps two protected requests in flight across a same-session page bootstrap", async () => {
    localStorage.clear()
    vi.spyOn(cryptoWorker, "pbkdf2").mockImplementation(async ({ value }) => `hash-${value}`)
    const listeners = new Map<string, (event: MessageEvent) => void>()
    const posted: string[] = []
    const controller = {
      postMessage: (
        message: { type: string; sessionHash?: string; sessionScope?: string },
        ports?: MessagePort[]
      ) => {
        posted.push(message.type)
        if (message.type === SERVICE_WORKER_MESSAGE_TYPES.CLEAR_API_CACHE)
          void api.clearSessionCaches()
        if (message.type === SERVICE_WORKER_MESSAGE_TYPES.SUSPEND_API_CACHE)
          void api.suspendSessionCaches()
        if (
          message.type === SERVICE_WORKER_MESSAGE_TYPES.SET_API_SESSION_CACHE_KEY &&
          message.sessionHash
        )
          api.setSessionHash(message.sessionHash, message.sessionScope)
        if (
          message.type === SERVICE_WORKER_MESSAGE_TYPES.SET_API_SESSION_CACHE_KEY &&
          message.sessionHash
        )
          ports?.[0]?.postMessage(true)
      },
    }
    Object.defineProperty(navigator, "serviceWorker", {
      configurable: true,
      value: {
        controller,
        addEventListener: (type: string, callback: (event: MessageEvent) => void) =>
          listeners.set(type, callback),
        removeEventListener: (type: string) => listeners.delete(type),
      },
    })
    const previousPage = renderHook(() => useSessionCrypto())
    await act(() => previousPage.result.current.updateSessionSigningKey("same-session-key"))
    const priorScope = api.captureSessionFence().scope
    previousPage.unmount()
    posted.length = 0
    const freshPage = renderHook(() => useSessionCrypto())
    vi.stubGlobal("self", {
      caches: storage,
      location: new URL("https://app.test/"),
      __WB_DISABLE_DEV_LOGS: true,
      clients: {
        get: async () => ({
          type: "window",
          postMessage: (data: unknown, ports: MessagePort[]) =>
            listeners.get("message")!({
              source: controller,
              data,
              ports,
            } as unknown as MessageEvent),
        }),
      },
    })
    const notificationsResponse = deferred<Response>()
    const eventsResponse = deferred<Response>()
    const entered = deferred<void>()
    let enteredCount = 0
    fetchMock.mockImplementation((request) => {
      enteredCount += 1
      if (enteredCount === 2) entered.resolve()
      return String((request as Request).url).includes("notifications")
        ? notificationsResponse.promise
        : eventsResponse.promise
    })
    const notifications = request("/api/v1/notifications", { cache: "no-store" })
    const events = request("/api/v1/events", { cache: "no-store" })
    await entered.promise
    vi.spyOn(http, "get").mockResolvedValueOnce({ data: { signing_key: "same-session-key" } })
    await act(async () => {
      expect(await freshPage.result.current.ensureSessionSigningKey()).toBe("same-session-key")
    })
    expect(posted).toEqual([
      SERVICE_WORKER_MESSAGE_TYPES.SUSPEND_API_CACHE,
      SERVICE_WORKER_MESSAGE_TYPES.SET_API_SESSION_CACHE_KEY,
    ])
    expect(api.captureSessionFence().scope).toBe(priorScope)
    notificationsResponse.resolve(new Response("private notifications"))
    eventsResponse.resolve(new Response("private events"))
    // The page restored exactly the suspended scope: its own reads are not fenced.
    expect(await (await notifications).text()).toBe("private notifications")
    expect(await (await events).text()).toBe("private events")
    freshPage.unmount()
  })

  it("never delivers an old protected response to a newly fetched key's session", async () => {
    localStorage.clear()
    const hashing = deferred<string>()
    const hashingStarted = deferred<void>()
    vi.spyOn(cryptoWorker, "pbkdf2").mockImplementation(({ value }) => {
      if (value === "new-session-key") {
        hashingStarted.resolve()
        return hashing.promise
      }
      return Promise.resolve(`hash-${value}`)
    })
    const listeners = new Map<string, (event: MessageEvent) => void>()
    const controller = {
      postMessage: (
        message: { type: string; sessionHash?: string; sessionScope?: string },
        ports?: MessagePort[]
      ) => {
        if (message.type === SERVICE_WORKER_MESSAGE_TYPES.CLEAR_API_CACHE)
          void api.clearSessionCaches()
        if (message.type === SERVICE_WORKER_MESSAGE_TYPES.SUSPEND_API_CACHE)
          void api.suspendSessionCaches()
        if (
          message.type === SERVICE_WORKER_MESSAGE_TYPES.SET_API_SESSION_CACHE_KEY &&
          message.sessionHash
        )
          api.setSessionHash(message.sessionHash, message.sessionScope)
        if (
          message.type === SERVICE_WORKER_MESSAGE_TYPES.SET_API_SESSION_CACHE_KEY &&
          message.sessionHash
        )
          ports?.[0]?.postMessage(true)
      },
    }
    Object.defineProperty(navigator, "serviceWorker", {
      configurable: true,
      value: {
        controller,
        addEventListener: (type: string, callback: (event: MessageEvent) => void) =>
          listeners.set(type, callback),
        removeEventListener: (type: string) => listeners.delete(type),
      },
    })
    const previousPage = renderHook(() => useSessionCrypto())
    await act(() => previousPage.result.current.updateSessionSigningKey("old-session-key"))
    const priorScope = api.captureSessionFence().scope
    previousPage.unmount()
    const freshPage = renderHook(() => useSessionCrypto())
    vi.stubGlobal("self", {
      caches: storage,
      location: new URL("https://app.test/"),
      __WB_DISABLE_DEV_LOGS: true,
      clients: {
        get: async () => ({
          type: "window",
          postMessage: (data: unknown, ports: MessagePort[]) =>
            listeners.get("message")!({
              source: controller,
              data,
              ports,
            } as unknown as MessageEvent),
        }),
      },
    })
    const privateResponse = deferred<Response>()
    const entered = deferred<void>()
    fetchMock.mockImplementationOnce(() => {
      entered.resolve()
      return privateResponse.promise
    })
    const pending = request("/api/v1/events", { cache: "no-store" })
    await entered.promise
    vi.spyOn(http, "get").mockResolvedValueOnce({ data: { signing_key: "new-session-key" } })
    await act(async () => {
      const installation = freshPage.result.current.ensureSessionSigningKey()
      await hashingStarted.promise
      expect(api.captureSessionFence().scope).toBeNull()
      privateResponse.resolve(new Response("private old session"))
      let settled = false
      void pending.then(() => {
        settled = true
      })
      await Promise.resolve()
      await Promise.resolve()
      // Held, never delivered, while the page has not named its session.
      expect(settled).toBe(false)
      hashing.resolve("hash-new-session-key")
      await installation
      expect((await pending).type).toBe("error")
    })
    expect(api.captureSessionFence().scope).not.toBe(priorScope)
    freshPage.unmount()
  })

  it.each(["worker messages delivered first", "readiness reply delivered first"])(
    "sequences in-flight bootstrap with protected reads: %s",
    async (ordering) => {
      localStorage.clear()
      vi.spyOn(cryptoWorker, "pbkdf2").mockImplementation(async ({ value }) => `hash-${value}`)
      const listeners = new Map<string, (event: MessageEvent) => void>()
      const queued: Array<{
        message: { type: string; sessionHash?: string; sessionScope?: string }
        ports?: MessagePort[]
      }> = []
      let queueWorkerMessages = false
      const deliver = (
        message: { type: string; sessionHash?: string; sessionScope?: string },
        ports?: MessagePort[]
      ) => {
        if (message.type === SERVICE_WORKER_MESSAGE_TYPES.CLEAR_API_CACHE)
          void api.clearSessionCaches()
        if (message.type === SERVICE_WORKER_MESSAGE_TYPES.SUSPEND_API_CACHE)
          void api.suspendSessionCaches()
        if (
          message.type === SERVICE_WORKER_MESSAGE_TYPES.SET_API_SESSION_CACHE_KEY &&
          message.sessionHash
        )
          api.setSessionHash(message.sessionHash, message.sessionScope)
        if (
          message.type === SERVICE_WORKER_MESSAGE_TYPES.SET_API_SESSION_CACHE_KEY &&
          message.sessionHash
        )
          ports?.[0]?.postMessage(true)
      }
      const controller = {
        postMessage: (
          message: { type: string; sessionHash?: string; sessionScope?: string },
          ports?: MessagePort[]
        ) => {
          if (queueWorkerMessages) queued.push({ message, ports })
          else deliver(message, ports)
        },
      }
      Object.defineProperty(navigator, "serviceWorker", {
        configurable: true,
        value: {
          controller,
          addEventListener: (type: string, callback: (event: MessageEvent) => void) =>
            listeners.set(type, callback),
          removeEventListener: (type: string) => listeners.delete(type),
        },
      })
      const previous = renderHook(() => useSessionCrypto())
      await act(() => previous.result.current.updateSessionSigningKey("same-key"))
      previous.unmount()
      const page = renderHook(() => useSessionCrypto())
      const keyResponse = deferred<{ data: { signing_key: string } }>()
      vi.spyOn(http, "get").mockReturnValueOnce(keyResponse.promise as never)
      let initialization!: Promise<string | null>
      act(() => {
        initialization = page.result.current.ensureSessionSigningKey()
      })
      const witnessed = deferred<void>()
      let witnessCount = 0
      vi.stubGlobal("self", {
        caches: storage,
        location: new URL("https://app.test/"),
        __WB_DISABLE_DEV_LOGS: true,
        clients: {
          get: async () => ({
            type: "window",
            postMessage: (data: unknown, ports: MessagePort[]) => {
              listeners.get("message")!({
                source: controller,
                data,
                ports,
              } as unknown as MessageEvent)
              if (++witnessCount === 2) witnessed.resolve()
            },
          }),
        },
      })
      const firstResponse = deferred<Response>()
      const secondResponse = deferred<Response>()
      const entered = deferred<void>()
      let enteredCount = 0
      fetchMock.mockImplementation((request) => {
        if (++enteredCount === 2) entered.resolve()
        return String((request as Request).url).includes("notifications")
          ? firstResponse.promise
          : secondResponse.promise
      })
      const notifications = request("/api/v1/notifications", { cache: "no-store" })
      const events = request("/api/v1/events", { cache: "no-store" })
      await witnessed.promise
      expect(fetchMock).not.toHaveBeenCalled()
      queueWorkerMessages = ordering === "readiness reply delivered first"
      await act(async () => {
        keyResponse.resolve({ data: { signing_key: "same-key" } })
      })
      if (queueWorkerMessages) {
        await waitFor(() => expect(queued).toHaveLength(2))
        expect(fetchMock).not.toHaveBeenCalled()
        expect(queued.map(({ message }) => message.type)).toEqual([
          SERVICE_WORKER_MESSAGE_TYPES.SUSPEND_API_CACHE,
          SERVICE_WORKER_MESSAGE_TYPES.SET_API_SESSION_CACHE_KEY,
        ])
        queued.forEach(({ message, ports }) => deliver(message, ports))
      }
      await act(async () => {
        expect(await initialization).toBe("same-key")
      })
      await entered.promise
      firstResponse.resolve(new Response("notifications"))
      secondResponse.resolve(new Response("events"))
      expect((await notifications).type).toBe("default")
      expect((await events).type).toBe("default")
      page.unmount()
    }
  )

  it("keeps a proxied dashboard image available during a same-session bootstrap", async () => {
    localStorage.clear()
    const listeners = new Map<string, (event: MessageEvent) => void>()
    const controller = {
      postMessage: (message: { type: string; sessionHash?: string; sessionScope?: string }) => {
        if (message.type === SERVICE_WORKER_MESSAGE_TYPES.CLEAR_API_CACHE)
          void api.clearSessionCaches()
        if (message.type === SERVICE_WORKER_MESSAGE_TYPES.SUSPEND_API_CACHE)
          void api.suspendSessionCaches()
        if (
          message.type === SERVICE_WORKER_MESSAGE_TYPES.SET_API_SESSION_CACHE_KEY &&
          message.sessionHash
        )
          api.setSessionHash(message.sessionHash, message.sessionScope)
      },
    }
    Object.defineProperty(navigator, "serviceWorker", {
      configurable: true,
      value: {
        controller,
        addEventListener: (type: string, callback: (event: MessageEvent) => void) =>
          listeners.set(type, callback),
        removeEventListener: (type: string) => listeners.delete(type),
      },
    })
    const previousPage = renderHook(() => useSessionCrypto())
    await act(() => previousPage.result.current.updateSessionSigningKey("same-session-key"))
    const priorScope = api.captureSessionFence().scope
    expect(priorScope).not.toBeNull()
    previousPage.unmount()

    const { initMediaCaching } = await import("../media")
    initMediaCaching()
    const freshPage = renderHook(() => useSessionCrypto())
    const findClient = vi.fn(async () => ({
      type: "window",
      postMessage: (data: unknown, ports: MessagePort[]) =>
        listeners.get("message")!({ source: controller, data, ports } as unknown as MessageEvent),
    }))
    vi.stubGlobal("self", {
      caches: storage,
      location: new URL("https://app.test/"),
      __WB_DISABLE_DEV_LOGS: true,
      clients: { get: findClient },
    })
    const pendingNetwork = deferred<Response>()
    const enteredNetwork = deferred<void>()
    fetchMock.mockImplementationOnce(() => {
      enteredNetwork.resolve()
      return pendingNetwork.promise
    })
    const req = new Request("https://app.test/api/v1/img/static/story_covers/example.webp?w=400", {
      credentials: "include",
      headers: { Accept: "image/avif,image/webp" },
    })
    Object.defineProperty(req, "destination", { value: "image" })
    const event = Object.assign(new Event("fetch"), {
      clientId: "client-a",
      waitUntil: () => undefined,
    }) as unknown as ExtendableEvent
    const route = routes.find((item) => item.match({ url: new URL(req.url), request: req }))
    expect(route).toBe(routes[0])
    const pending = route!.handle({ request: req, event })
    await enteredNetwork.promise
    await act(() => freshPage.result.current.updateSessionSigningKey("same-session-key"))
    expect(api.captureSessionFence().scope).toBe(priorScope)
    const networkResponse = new Response("publicly reachable image", {
      status: 200,
      headers: {
        "Content-Type": "image/webp",
        "Cache-Control": "private, no-cache, must-revalidate",
      },
    })
    pendingNetwork.resolve(networkResponse)

    expect(await pending).toBe(networkResponse)
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith(req)
    expect(findClient).not.toHaveBeenCalled()
    expect([...entries.values()].every((cache) => cache.size === 0)).toBe(true)
    freshPage.unmount()
  })

  it("matches image-proxy GETs and keeps the existing private API routing", async () => {
    const { initMediaCaching } = await import("../media")
    initMediaCaching()
    const first = routes[0]!
    const matches = (url: string, init?: RequestInit) => {
      const req = new Request(url, init)
      return first.match({ url: new URL(req.url), request: req })
    }
    expect(matches("https://app.test/api/v1/img/static/story_covers/cover.webp?w=400&_v=2")).toBe(
      true
    )
    expect(matches("https://app.test/api/v1/img/media/public/avatar.webp")).toBe(true)
    expect(matches("https://other.test/api/v1/img/static/story_covers/cover.webp")).toBe(true)
    expect(matches("https://app.test.evil/api/v1/img/static/story_covers/cover.webp")).toBe(true)
    expect(matches("https://app.test/api/v1/img")).toBe(true)
    expect(matches("https://app.test/api/v1/img-extra/cover.webp")).toBe(true)
    expect(matches("https://app.test/uploads/avatar.webp")).toBe(false)
    expect(matches("https://app.test/api/v1/chats/1/attachments/2")).toBe(true)
    expect(matches("https://app.test/api/v1/events/1/files/2")).toBe(true)
    expect(matches("https://app.test/api/v1/img/static/cover.webp", { method: "POST" })).toBe(false)
    expect(matches("https://app.test/api/v1/img/static/cover.webp", { method: "HEAD" })).toBe(false)
  })

  it.each([
    "/api/v1/img/static/public/avatar.webp",
    "/api/v1/img/static/auth/avatar.webp",
    "/api/v1/img/static/users/me/avatar.webp",
    "/api/v1/img/static/csrf/avatar.webp",
  ])("forwards an image despite private-route exclusion substrings: %s", async (path) => {
    const { initMediaCaching } = await import("../media")
    initMediaCaching()
    const findClient = vi.fn()
    vi.stubGlobal("self", {
      caches: storage,
      location: new URL("https://app.test/"),
      __WB_DISABLE_DEV_LOGS: true,
      clients: { get: findClient },
    })
    const req = new Request(`https://app.test${path}?w=400`)
    Object.defineProperty(req, "destination", { value: "image" })
    const event = Object.assign(new Event("fetch"), {
      clientId: "client-a",
    }) as unknown as ExtendableEvent
    const response = new Response("network image", { status: 200 })
    fetchMock.mockResolvedValueOnce(response)
    const route = routes.find((item) => item.match({ url: new URL(req.url), request: req }))

    expect(route).toBe(routes[0])
    expect(await route!.handle({ request: req, event })).toBe(response)
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith(req)
    expect(findClient).not.toHaveBeenCalled()
    expect(entries.size).toBe(0)
  })

  it.each([200, 304, 401, 403, 404, 429, 500, 503])(
    "passes the original image Request and HTTP %i response through without SW caching",
    async (status) => {
      const { initMediaCaching } = await import("../media")
      initMediaCaching()
      api.setSessionHash("account-a", "account-a:live")
      const req = new Request("https://app.test/api/v1/img/media/public/image.webp?w=400&_v=2", {
        credentials: "include",
        cache: "no-cache",
        headers: { Accept: "image/avif,image/webp", "If-None-Match": '"old-etag"' },
      })
      Object.defineProperty(req, "destination", { value: "image" })
      await (await storage.open("image-cache")).put(req, new Response("stale image"))
      const networkResponse = new Response(status === 304 ? null : "network body", {
        status,
        headers: {
          "Cache-Control": "private, no-cache, must-revalidate",
          ETag: '"network-etag"',
          Vary: "Accept",
        },
      })
      fetchMock.mockResolvedValueOnce(networkResponse)
      const event = Object.assign(new Event("fetch"), {
        clientId: "client-a",
        waitUntil: () => undefined,
      }) as unknown as ExtendableEvent
      const route = routes.find((item) => item.match({ url: new URL(req.url), request: req }))
      expect(route).toBe(routes[0])

      const actual = await route!.handle({ request: req, event })

      expect(actual).toBe(networkResponse)
      expect(actual.status).toBe(status)
      expect(actual.headers.get("Cache-Control")).toBe("private, no-cache, must-revalidate")
      expect(actual.headers.get("ETag")).toBe('"network-etag"')
      expect(actual.headers.get("Vary")).toBe("Accept")
      expect(fetchMock).toHaveBeenCalledExactlyOnceWith(req)
      expect(req.credentials).toBe("include")
      expect(req.cache).toBe("no-cache")
      expect(req.headers.get("If-None-Match")).toBe('"old-etag"')
      expect(api.captureSessionFence().scope).toBe("account-a:live")
      expect(await (await (await storage.open("image-cache")).match(req))!.text()).toBe(
        "stale image"
      )
      expect([...entries.keys()]).toEqual(["image-cache"])
    }
  )

  it.each(["default", "no-store"] as const)(
    "forwards an image-element no-cors request with its original %s cache mode",
    async (cache) => {
      const { initMediaCaching } = await import("../media")
      initMediaCaching()
      const req = new Request(
        "https://app.test/api/v1/img/static/story_covers/example.webp?w=400",
        {
          mode: "no-cors",
          credentials: "same-origin",
          cache,
        }
      )
      Object.defineProperty(req, "destination", { value: "image" })
      const networkResponse = new Response("image", {
        status: 200,
        headers: { "Cache-Control": "private, no-cache, must-revalidate" },
      })
      fetchMock.mockResolvedValueOnce(networkResponse)
      const event = Object.assign(new Event("fetch"), {
        clientId: "client-a",
      }) as unknown as ExtendableEvent
      const route = routes.find((item) => item.match({ url: new URL(req.url), request: req }))

      expect(await route!.handle({ request: req, event })).toBe(networkResponse)
      expect(fetchMock).toHaveBeenCalledExactlyOnceWith(req)
      expect(req.mode).toBe("no-cors")
      expect(req.credentials).toBe("same-origin")
      expect(req.cache).toBe(cache)
      expect(entries.size).toBe(0)
    }
  )

  it("propagates an image network failure instead of serving stale cached data", async () => {
    const { initMediaCaching } = await import("../media")
    initMediaCaching()
    const req = new Request("https://app.test/api/v1/img/static/public/image.webp")
    Object.defineProperty(req, "destination", { value: "image" })
    await (await storage.open("image-cache")).put(req, new Response("stale image"))
    const failure = new TypeError("offline")
    fetchMock.mockRejectedValueOnce(failure)
    const route = routes.find((item) => item.match({ url: new URL(req.url), request: req }))
    const event = Object.assign(new Event("fetch"), {
      clientId: "client-a",
    }) as unknown as ExtendableEvent

    expect(route).toBe(routes[0])
    await expect(route!.handle({ request: req, event })).rejects.toBe(failure)
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith(req)
    expect(await (await (await storage.open("image-cache")).match(req))!.text()).toBe("stale image")
  })

  it("does not reuse old API or private-media cache entries for proxy images", async () => {
    const { initMediaCaching } = await import("../media")
    initMediaCaching()
    const req = new Request("https://app.test/api/v1/img/static/story_covers/example.webp?w=400")
    Object.defineProperty(req, "destination", { value: "image" })
    await (await storage.open("api-cache:account-a:live")).put(req, new Response("old API image"))
    await (
      await storage.open("media-private:account-a:live")
    ).put(req, new Response("old private image"))
    api.setSessionHash("account-a", "account-a:live")
    const networkResponse = new Response("missing", { status: 404 })
    fetchMock.mockResolvedValueOnce(networkResponse)
    const event = Object.assign(new Event("fetch"), {
      clientId: "client-a",
    }) as unknown as ExtendableEvent
    const route = routes.find((item) => item.match({ url: new URL(req.url), request: req }))

    expect(route).toBe(routes[0])
    expect(await route!.handle({ request: req, event })).toBe(networkResponse)
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith(req)
    expect(await (await (await storage.open("api-cache:account-a:live")).match(req))!.text()).toBe(
      "old API image"
    )
    expect(
      await (await (await storage.open("media-private:account-a:live")).match(req))!.text()
    ).toBe("old private image")
    expect(entries.size).toBe(2)
  })

  it.each([
    "https://app.test/api/v1/chats/1/attachments/2",
    "https://app.test/api/v1/events/1/files/2",
    "https://other.test/api/v1/img/static/cover.webp",
    "https://app.test.evil/api/v1/img/static/cover.webp",
    "https://app.test/api/v1/img",
    "https://app.test/api/v1/img-extra/cover.webp",
  ])("keeps other API image requests fenced across an account change: %s", async (url) => {
    const { initMediaCaching } = await import("../media")
    initMediaCaching()
    api.setSessionHash("account-a", "account-a:live")
    const req = new Request(url, { cache: "no-store" })
    Object.defineProperty(req, "destination", { value: "image" })
    const delayed = deferred<Response>()
    const entered = deferred<void>()
    fetchMock.mockImplementationOnce(() => {
      entered.resolve()
      return delayed.promise
    })
    const route = routes.find((item) => item.match({ url: new URL(req.url), request: req }))
    const event = Object.assign(new Event("fetch"), {
      clientId: "client-a",
    }) as unknown as ExtendableEvent
    expect(route).toBe(routes[0])

    const pending = route!.handle({ request: req, event })
    await entered.promise
    api.setSessionHash("account-b", "account-b:new")
    delayed.resolve(new Response("old private image"))

    expect((await pending).type).toBe("error")
    expect(entries.size).toBe(0)
  })

  it("does not replace a slow image response with the private API timeout", async () => {
    vi.useFakeTimers()
    const { initMediaCaching } = await import("../media")
    initMediaCaching()
    const req = new Request("https://app.test/api/v1/img/static/story_covers/slow.webp")
    Object.defineProperty(req, "destination", { value: "image" })
    const delayed = deferred<Response>()
    fetchMock.mockReturnValueOnce(delayed.promise)
    const route = routes.find((item) => item.match({ url: new URL(req.url), request: req }))
    const event = Object.assign(new Event("fetch"), {
      clientId: "client-a",
    }) as unknown as ExtendableEvent
    let settled = false
    const pending = route!.handle({ request: req, event }).then((response) => {
      settled = true
      return response
    })

    await vi.advanceTimersByTimeAsync(7_001)
    expect(settled).toBe(false)
    const networkResponse = new Response("slow image", { status: 200 })
    delayed.resolve(networkResponse)
    expect(await pending).toBe(networkResponse)
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith(req)
  })

  it("keeps the public no-store campus lookup available during same-session page bootstrap", async () => {
    localStorage.clear()
    const listeners = new Map<string, (event: MessageEvent) => void>()
    const controller = {
      postMessage: (message: { type: string; sessionHash?: string; sessionScope?: string }) => {
        if (message.type === SERVICE_WORKER_MESSAGE_TYPES.CLEAR_API_CACHE)
          void api.clearSessionCaches()
        if (message.type === SERVICE_WORKER_MESSAGE_TYPES.SUSPEND_API_CACHE)
          void api.suspendSessionCaches()
        if (
          message.type === SERVICE_WORKER_MESSAGE_TYPES.SET_API_SESSION_CACHE_KEY &&
          message.sessionHash
        )
          api.setSessionHash(message.sessionHash, message.sessionScope)
      },
    }
    Object.defineProperty(navigator, "serviceWorker", {
      configurable: true,
      value: {
        controller,
        addEventListener: (type: string, callback: (event: MessageEvent) => void) =>
          listeners.set(type, callback),
        removeEventListener: (type: string) => listeners.delete(type),
      },
    })
    const previousPage = renderHook(() => useSessionCrypto())
    await act(() => previousPage.result.current.updateSessionSigningKey("same-session-key"))
    const priorScope = api.captureSessionFence().scope
    expect(priorScope).not.toBeNull()
    previousPage.unmount()

    // The actual image/media routes also must not claim this fetch.
    const { initMediaCaching } = await import("../media")
    initMediaCaching()

    const freshPage = renderHook(() => useSessionCrypto())
    vi.stubGlobal("self", {
      caches: storage,
      location: new URL("https://app.test/"),
      __WB_DISABLE_DEV_LOGS: true,
      clients: {
        get: async () => ({
          type: "window",
          postMessage: (data: unknown, ports: MessagePort[]) =>
            listeners.get("message")!({
              source: controller,
              data,
              ports,
            } as unknown as MessageEvent),
        }),
      },
    })
    const pendingNetwork = deferred<Response>()
    const enteredNetwork = deferred<void>()
    fetchMock.mockImplementationOnce((request) => {
      expect((request as Request).cache).toBe("no-store")
      enteredNetwork.resolve()
      return pendingNetwork.promise
    })
    // Model browser dispatch: a matching worker route handles the page request;
    // otherwise the browser sends the original no-store request to the network.
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      if (input instanceof Request) return fetchMock(input)
      const req = new Request(new URL(String(input), "https://app.test"), init)
      expect(req.mode).not.toBe("navigate")
      expect(req.destination).toBe("")
      const route = routes.find((item) => item.match({ url: new URL(req.url), request: req }))
      if (!route) return fetchMock(req)
      const event = Object.assign(new Event("fetch"), {
        clientId: "client-a",
        waitUntil: () => undefined,
      }) as unknown as ExtendableEvent
      return route.handle({ request: req, event })
    })
    const pending = fetchCampusTimezone()
    await enteredNetwork.promise
    await act(() => freshPage.result.current.updateSessionSigningKey("same-session-key"))
    expect(api.captureSessionFence().scope).toBe(priorScope)
    pendingNetwork.resolve(Response.json({ campus_timezone: "Europe/Istanbul" }))

    expect(await pending).toBe("Europe/Istanbul")
    fetchMock.mockImplementationOnce(async (req) => {
      expect((req as Request).cache).toBe("no-store")
      return Response.json({ campus_timezone: "Europe/Istanbul" })
    })
    expect(await fetchCampusTimezone()).toBe("Europe/Istanbul")
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect([...entries.values()].every((cache) => cache.size === 0)).toBe(true)
    freshPage.unmount()
  })

  it("excludes only the exact same-origin campus config GET from private API routing", () => {
    const matches = (url: string, init?: RequestInit) => {
      const req = new Request(url, init)
      return routes.at(-1)!.match({ url: new URL(req.url), request: req })
    }
    expect(matches("https://app.test/api/v1/campus/config")).toBe(false)
    expect(matches("https://app.test/api/v1/campus/config?version=1")).toBe(false)
    expect(matches("https://other.test/api/v1/campus/config")).toBe(true)
    expect(matches("https://app.test/api/v1/campus/config/private")).toBe(true)
    expect(matches("https://app.test/api/v1/campus/config-extra")).toBe(true)
    expect(matches("https://app.test/api/v1/campus/config/")).toBe(true)
    expect(matches("https://app.test/api/v1/campus/private")).toBe(true)
    expect(matches("https://app.test/api/v1/campus/config", { method: "POST" })).toBe(false)
  })

  it("keeps nearby private campus responses fenced across a same-account new session", async () => {
    const privatePath = "/api/v1/campus/config/private"
    api.setSessionHash("account-a", "account-a:live")
    expect(await (await request(privatePath)).text()).toBe("private A")
    const delayed = deferred<Response>()
    const entered = deferred<void>()
    fetchMock.mockImplementationOnce(() => {
      entered.resolve()
      return delayed.promise
    })
    const pending = request(privatePath)
    await entered.promise
    await api.clearSessionCaches()
    api.setSessionHash("account-a", "account-a:new-session")
    delayed.resolve(new Response("old private payload"))

    expect((await pending).type).toBe("error")
    expect(entries.has("api-cache:account-a:live")).toBe(false)
    expect(api.captureSessionFence().scope).toBe("account-a:new-session")
  })

  it.each([undefined, { type: "sharedworker", postMessage: vi.fn() }])(
    "rejects an absent or non-window requesting client: %j",
    async (client) => {
      api.setSessionHash("account-a", "account-a:live-page-nonce")
      vi.stubGlobal("self", { clients: { get: async () => client } })

      await expect(
        api.ensureSessionIdentity(Object.assign(new Event("fetch"), { clientId: "untrusted" }))
      ).resolves.toBe(false)
      expect(api.captureSessionFence().scope).toBe("account-a:live-page-nonce")
      expect(fetchMock).not.toHaveBeenCalled()
    }
  )

  it("abandons identity recovery when the session changes during client lookup", async () => {
    const lookup = deferred<{ type: string; postMessage: ReturnType<typeof vi.fn> }>()
    const postMessage = vi.fn()
    vi.stubGlobal("self", { clients: { get: () => lookup.promise } })
    const result = api.ensureSessionIdentity(
      Object.assign(new Event("fetch"), { clientId: "client-a" })
    )

    api.setSessionHash("account-b", "account-b:new-page-nonce")
    lookup.resolve({ type: "window", postMessage })

    await expect(result).resolves.toBe(false)
    expect(postMessage).not.toHaveBeenCalled()
    expect(api.captureSessionFence().scope).toBe("account-b:new-page-nonce")
  })

  it("times out a silent controlled client and releases the handshake timer", async () => {
    vi.useFakeTimers()
    const entered = deferred<void>()
    const postMessage = vi.fn(() => entered.resolve())
    vi.stubGlobal("self", {
      clients: { get: async () => ({ type: "window", postMessage }) },
    })
    let settled = false
    const result = api
      .ensureSessionIdentity(Object.assign(new Event("fetch"), { clientId: "silent-client" }))
      .then((confirmed) => {
        settled = true
        return confirmed
      })
    await entered.promise

    await vi.advanceTimersByTimeAsync(999)
    expect(settled).toBe(false)
    await vi.advanceTimersByTimeAsync(1)

    await expect(result).resolves.toBe(false)
    expect(postMessage).toHaveBeenCalledExactlyOnceWith(
      { type: SERVICE_WORKER_MESSAGE_TYPES.REQUEST_API_SESSION_CACHE_KEY },
      [expect.anything()]
    )
    expect(api.captureSessionFence().scope).toBeNull()
    expect(vi.getTimerCount()).toBe(0)
  })

  it("purges legacy shared caches without removing scoped or static caches", async () => {
    const legacy = [
      "api-cache",
      "api-news-cache",
      "api-news-interactions",
      "api-events-cache",
      "media-public",
    ]
    const retained = ["api-cache:account-a:live", "media-private:account-a:live", "media-public:v2"]
    for (const name of [...legacy, ...retained]) await storage.open(name)

    await api.purgeLegacyCaches()

    expect(await storage.keys()).toEqual(retained)
  })

  it("preserves a newer login's caches when an earlier logout purge resumes", async () => {
    api.setSessionHash("account-a", "account-a:old")
    await storage.open("api-cache:account-a:old")
    await storage.open("media-private:account-a:old")
    const names = deferred<string[]>()
    vi.spyOn(storage, "keys").mockReturnValueOnce(names.promise)
    const clearing = api.clearSessionCaches()
    expect(api.captureSessionFence().scope).toBeNull()

    api.setSessionHash("account-b", "account-b:new")
    await storage.open("api-cache:account-b:new")
    await storage.open("media-private:account-b:new")
    names.resolve([...entries.keys()])
    await clearing

    expect([...entries.keys()]).toEqual(["api-cache:account-b:new", "media-private:account-b:new"])
    expect(api.captureSessionFence().scope).toBe("account-b:new")
  })

  it("rejects a stale A tab after B rotates the browser session, before broadcasts arrive", async () => {
    const listeners = new Map<string, (event: MessageEvent) => void>()
    const controller = {
      postMessage: (message: { type: string; sessionHash?: string; sessionScope?: string }) => {
        if (message.type === SERVICE_WORKER_MESSAGE_TYPES.CLEAR_API_CACHE)
          void api.clearSessionCaches()
        if (message.type === SERVICE_WORKER_MESSAGE_TYPES.SUSPEND_API_CACHE)
          void api.suspendSessionCaches()
        if (
          message.type === SERVICE_WORKER_MESSAGE_TYPES.SET_API_SESSION_CACHE_KEY &&
          message.sessionHash
        )
          api.setSessionHash(message.sessionHash, message.sessionScope)
      },
    }
    Object.defineProperty(navigator, "serviceWorker", {
      configurable: true,
      value: {
        controller,
        addEventListener: (type: string, callback: (event: MessageEvent) => void) =>
          listeners.set(type, callback),
        removeEventListener: (type: string) => listeners.delete(type),
      },
    })
    const tabA = renderHook(() => useSessionCrypto())
    await act(() => tabA.result.current.updateSessionSigningKey("live-key-A"))
    await request()
    expect([...entries.values()].some((cache) => cache.size > 0)).toBe(true)
    // Another tab changes the shared browser session. Deliberately deliver no
    // storage/BroadcastChannel/controllerchange event to the existing A tab.
    localStorage.setItem(
      "ecosystem.session.generation.v1",
      JSON.stringify({ nonce: "new-B-generation", hash: "B-session-hash" })
    )
    expect(tabA.result.current.sessionSigningKeyRef.current).toBe("live-key-A")
    vi.resetModules()
    routes.length = 0
    const client = {
      type: "window",
      postMessage: (data: unknown, ports: MessagePort[]) =>
        listeners.get("message")!({ source: controller, data, ports } as unknown as MessageEvent),
    }
    vi.stubGlobal("self", {
      caches: storage,
      location: new URL("https://app.test/"),
      __WB_DISABLE_DEV_LOGS: true,
      clients: { get: async () => client },
    })
    api = await import("../api")
    api.initApiCaching()
    fetchMock.mockRejectedValue(new TypeError("offline"))
    await expect(request(undefined, undefined, "client-a")).rejects.toThrow("offline")
    expect(api.captureSessionFence().scope).toBeNull()
    tabA.unmount()
  })

  it.each(["", undefined])(
    "never uses global identity for a missing requesting client: %s",
    async (clientId) => {
      api.setSessionHash("account-a")
      await request()
      fetchMock.mockRejectedValue(new TypeError("offline"))
      // undefined is represented by an actual event without clientId, not the
      // helper's controlled-client default.
      const req = new Request("https://app.test/api/v1/events/my")
      const event = Object.assign(new Event("fetch"), {
        ...(clientId === undefined ? {} : { clientId }),
        waitUntil: () => undefined,
      }) as unknown as ExtendableEvent
      await expect(routes.at(-1)!.handle({ request: req, event })).rejects.toThrow("offline")
    }
  )

  it("does not give an unconfirmed caller another controlled client's cached response", async () => {
    api.setSessionHash("account-a")
    await request()
    const client = {
      type: "window",
      postMessage: (_message: unknown, ports: MessagePort[]) =>
        ports[0]!.postMessage({ sessionHash: null, sessionScope: null }),
    }
    vi.stubGlobal("self", {
      caches: storage,
      location: new URL("https://app.test/"),
      __WB_DISABLE_DEV_LOGS: true,
      clients: { get: async () => client },
    })
    fetchMock.mockRejectedValue(new TypeError("offline"))
    await expect(request(undefined, undefined, "new-unconfirmed-tab")).rejects.toThrow("offline")
    expect(api.captureSessionFence().scope?.startsWith("account-a:")).toBe(true)
  })

  it("recovers a confirmed open client's offline cache after a routine worker restart", async () => {
    api.setSessionHash("account-a", "account-a:live-page-nonce")
    await request()
    const scope = api.captureSessionFence().scope
    vi.resetModules()
    routes.length = 0
    const postMessage = vi.fn((_message, ports) =>
      ports[0].postMessage({ sessionHash: "account-a", sessionScope: scope })
    )
    vi.stubGlobal("self", {
      caches: storage,
      location: new URL("https://app.test/"),
      __WB_DISABLE_DEV_LOGS: true,
      clients: {
        get: async (id: string) =>
          id === "client-a" ? { type: "window", postMessage } : undefined,
      },
    })
    api = await import("../api")
    api.initApiCaching()
    await api.purgeLegacyCaches()
    fetchMock.mockRejectedValue(new TypeError("offline"))
    expect(await (await request(undefined, undefined, "client-a")).text()).toBe("private A")
    expect(postMessage).toHaveBeenCalledOnce()
    expect(api.captureSessionFence().scope).toBe(scope)
  })

  it.each([
    "/api/v1/events/my",
    "/api/v1/events/1/attachments/2",
    "/api/v1/schedule",
    "/api/v1/news/1/comments",
    "/api/v1/notes/api/v1/chats/123/attachments/photo.png",
    "/api/v1/notes/api/v1/events/123/files/doc.pdf",
  ])("keeps legitimate offline responses within one session: %s", async (path) => {
    api.setSessionHash("account-a")
    expect(await (await request(path)).text()).toBe("private A")
    fetchMock.mockRejectedValue(new TypeError("offline"))
    expect(await (await request(path)).text()).toBe("private A")
    api.setSessionHash("account-b")
    await expect(request(path)).rejects.toThrow()
  })

  it("never reads legacy/shared caches before identity is established", async () => {
    for (const name of ["api-cache", "api-events-cache", "api-news-cache", "api-cache:old-session"])
      await (
        await storage.open(name)
      ).put(new Request("https://app.test/api/v1/events/my"), new Response("legacy private"))
    fetchMock.mockRejectedValue(new TypeError("offline"))
    await expect(request()).rejects.toThrow("offline")
    await api.clearSessionCaches()
    expect(entries.size).toBe(0)
    expect(api.captureSessionFence().scope).toBeNull()
  })

  it("does not restore a previous worker's session on a cold restart", async () => {
    api.setSessionHash("account-a")
    await request()
    vi.resetModules()
    routes.length = 0
    api = await import("../api")
    api.initApiCaching()
    fetchMock.mockRejectedValue(new TypeError("offline"))
    await expect(request()).rejects.toThrow("offline")
  })

  it.each(["private, no-store", "public, no-store", "no-cache"])(
    "respects %s and removes earlier stored copies",
    async (cacheControl) => {
      api.setSessionHash("account-a")
      await request()
      fetchMock.mockResolvedValue(
        new Response("uncacheable", { headers: { "Cache-Control": cacheControl } })
      )
      expect(await (await request()).text()).toBe("uncacheable")
      fetchMock.mockRejectedValue(new TypeError("offline"))
      await expect(request()).rejects.toThrow()
    }
  )

  it.each([{ cache: "no-store" as const }, { headers: { "Cache-Control": "no-store" } }])(
    "bypasses stored data for a no-store request %j",
    async (options) => {
      api.setSessionHash("account-a")
      await request()
      fetchMock.mockRejectedValue(new TypeError("offline"))
      await expect(request(undefined, options)).rejects.toThrow("offline")
    }
  )

  it.each([{ cache: "no-store" as const }, { headers: { "Cache-Control": "no-store" } }])(
    "removes a previously cached 200 when a no-store request receives 404 %j",
    async (options) => {
      api.setSessionHash("account-a")
      await request()
      expect(entries.size).toBe(1)
      fetchMock.mockResolvedValueOnce(new Response("missing", { status: 404 }))
      const response = await request(undefined, options)
      expect(response.status).toBe(404)
      expect([...entries.values()].every((cache) => cache.size === 0)).toBe(true)
    }
  )

  it.each([{ cache: "no-store" as const }, { headers: { "Cache-Control": "no-store" } }])(
    "clears session caches when a no-store request receives 401 %j",
    async (options) => {
      api.setSessionHash("account-a")
      await request()
      expect(entries.size).toBe(1)
      fetchMock.mockResolvedValueOnce(new Response("unauthorized", { status: 401 }))
      const response = await request(undefined, options)
      expect(response.status).toBe(401)
      expect(api.captureSessionFence().scope).toBeNull()
      expect(entries.size).toBe(0)
    }
  )

  it.each([
    { options: { cache: "no-store" as const }, clientId: "client-a" },
    { options: { headers: { "Cache-Control": "no-store" } }, clientId: "client-a" },
    { options: undefined, clientId: "" },
  ])(
    "fences direct network responses across session transitions: %j",
    async ({ options, clientId }) => {
      api.setSessionHash("account-a", "account-a:live")
      const delayed = deferred<Response>()
      const entered = deferred<void>()
      fetchMock.mockImplementationOnce(() => {
        entered.resolve()
        return delayed.promise
      })
      const result = request(undefined, options, clientId)
      await entered.promise

      api.setSessionHash("account-b", "account-b:new")
      delayed.resolve(new Response("old private payload"))

      expect((await result).type).toBe("error")
      expect(entries.size).toBe(0)
      expect(api.captureSessionFence().scope).toBe("account-b:new")
    }
  )

  it.each([
    { options: { cache: "no-store" as const }, clientId: "client-a" },
    { options: { headers: { "Cache-Control": "no-store" } }, clientId: "client-a" },
    { options: undefined, clientId: "" },
  ])(
    "preserves direct network responses in the same session: %j",
    async ({ options, clientId }) => {
      api.setSessionHash("account-a", "account-a:live")
      expect(await (await request(undefined, options, clientId)).text()).toBe("private A")
      expect(entries.size).toBe(0)
    }
  )

  it("rejects a bypass response after logout even when the exact scope is restored", async () => {
    api.setSessionHash("account-a", "account-a:live")
    const delayed = deferred<Response>()
    const entered = deferred<void>()
    fetchMock.mockImplementationOnce(() => {
      entered.resolve()
      return delayed.promise
    })
    const result = request(undefined, { cache: "no-store" })
    await entered.promise

    await api.clearSessionCaches()
    api.setSessionHash("account-a", "account-a:live")
    delayed.resolve(new Response("old private payload"))

    expect((await result).type).toBe("error")
    expect(api.captureSessionFence().scope).toBe("account-a:live")
    expect(entries.size).toBe(0)
  })

  it("rejects an unconfirmed response when an initial anonymous session becomes authenticated", async () => {
    expect(api.captureSessionFence().scope).toBeNull()
    const delayed = deferred<Response>()
    const entered = deferred<void>()
    fetchMock.mockImplementationOnce(() => {
      entered.resolve()
      return delayed.promise
    })
    const result = request(undefined, undefined, "")
    await entered.promise

    api.setSessionHash("account-a", "account-a:live")
    delayed.resolve(new Response("pre-login payload"))

    expect((await result).type).toBe("error")
    expect(api.captureSessionFence().scope).toBe("account-a:live")
    expect(entries.size).toBe(0)
  })

  async function heldRequest(init?: RequestInit) {
    const delayed = deferred<Response>()
    const entered = deferred<void>()
    fetchMock.mockImplementationOnce(() => {
      entered.resolve()
      return delayed.promise
    })
    const result = request(undefined, init)
    await entered.promise
    let settled = false
    void result.then(() => {
      settled = true
    })
    return { delayed, result, isSettled: () => settled }
  }

  async function flushMicrotasks() {
    for (let index = 0; index < 10; index += 1) await Promise.resolve()
  }

  it("delivers a response held while its session is suspended and then restored exactly", async () => {
    api.setSessionHash("account-a", "account-a:live")
    const held = await heldRequest()
    const suspended = api.suspendSessionCaches()
    expect(api.captureSessionFence().scope).toBeNull()
    held.delayed.resolve(new Response("live payload"))
    await flushMicrotasks()
    expect(held.isSettled()).toBe(false)

    api.setSessionHash("account-a", "account-a:live")
    expect(await (await held.result).text()).toBe("live payload")
    await suspended
  })

  it.each([
    ["another account", "account-b", "account-b:live"],
    ["a new session of the same account", "account-a", "account-a:next"],
  ])("rejects a held response when %s is published instead", async (_case, hash, scope) => {
    api.setSessionHash("account-a", "account-a:live")
    const held = await heldRequest({ cache: "no-store" })
    const suspended = api.suspendSessionCaches()
    held.delayed.resolve(new Response("old private payload"))
    await flushMicrotasks()
    expect(held.isSettled()).toBe(false)

    api.setSessionHash(hash, scope)
    expect((await held.result).type).toBe("error")
    await suspended
    expect([...entries.values()].every((cache) => cache.size === 0)).toBe(true)
  })

  it("rejects a held response when a clear interrupts the suspension, even if the scope returns", async () => {
    api.setSessionHash("account-a", "account-a:live")
    const held = await heldRequest()
    const suspended = api.suspendSessionCaches()
    held.delayed.resolve(new Response("old private payload"))
    await flushMicrotasks()

    await api.clearSessionCaches()
    api.setSessionHash("account-a", "account-a:live")
    expect((await held.result).type).toBe("error")
    await suspended
  })

  it("rejects a held response once the suspension limit passes, and a later restore is a new session", async () => {
    api.setSessionHash("account-a", "account-a:live")
    const held = await heldRequest({ cache: "no-store" })
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    const suspended = api.suspendSessionCaches()
    held.delayed.resolve(new Response("old private payload"))
    await vi.advanceTimersByTimeAsync(api.SESSION_SUSPENSION_LIMIT_MS - 1)
    expect(held.isSettled()).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    expect((await held.result).type).toBe("error")
    await suspended
    vi.useRealTimers()

    // The expired suspension cannot be resumed: in-flight work of that period stays fenced.
    const late = await heldRequest({ cache: "no-store" })
    api.setSessionHash("account-a", "account-a:live")
    late.delayed.resolve(new Response("pre-restore payload"))
    expect((await late.result).type).toBe("error")
  })

  it("treats a suspension without an established session as a clear", async () => {
    await storage.open("api-cache:stale")
    expect(api.captureSessionFence().scope).toBeNull()
    // In flight before the suspension, unconfirmed and unscoped: nothing resumes it.
    const held = await heldRequest(undefined)
    await api.suspendSessionCaches()
    expect(entries.has("api-cache:stale")).toBe(false)

    api.setSessionHash("account-a", "account-a:live")
    held.delayed.resolve(new Response("pre-login payload"))
    expect((await held.result).type).toBe("error")
  })

  it("holds a request during a first-key suspension and serves it under the published identity", async () => {
    vi.stubGlobal("MessageChannel", ImmediateChannel)
    expect(api.captureSessionFence().scope).toBeNull()
    const suspended = api.suspendSessionCaches()
    const result = request()
    await drainMicrotasks()
    expect(fetchMock).not.toHaveBeenCalled()

    api.setSessionHash("account-a", "account-a:live")
    expect(await (await result).text()).toBe("private A")
    expect(entries.get("api-cache:account-a:live")?.size).toBe(1)
    await suspended
  })

  it("adds no wait for an unconfirmed request while no suspension is open", async () => {
    vi.stubGlobal("MessageChannel", ImmediateChannel)
    const result = request()
    await drainMicrotasks()
    expect(fetchMock).toHaveBeenCalledOnce()
    expect(await (await result).text()).toBe("private A")
    expect(entries.size).toBe(0)
  })

  it("fails closed when a logout ends the wait", async () => {
    api.setSessionHash("account-a", "account-a:live")
    vi.stubGlobal("MessageChannel", ImmediateChannel)
    const suspended = api.suspendSessionCaches()
    const waiting = heldRequest()
    await drainMicrotasks()
    expect(fetchMock).not.toHaveBeenCalled()

    await api.clearSessionCaches()
    // Unconfirmed after the logout: network only, and fenced by a later login.
    const unconfirmed = await waiting
    api.setSessionHash("account-a", "account-a:live")
    unconfirmed.delayed.resolve(new Response("logged-out payload"))
    expect((await unconfirmed.result).type).toBe("error")
    await suspended
    expect([...entries.values()].every((cache) => cache.size === 0)).toBe(true)
  })

  it("waits for one window only, even when another suspension follows", async () => {
    api.setSessionHash("account-a", "account-a:live")
    vi.stubGlobal("MessageChannel", ImmediateChannel)
    const first = api.suspendSessionCaches()
    const waiting = heldRequest()
    await drainMicrotasks()
    expect(fetchMock).not.toHaveBeenCalled()

    const second = api.suspendSessionCaches()
    const unconfirmed = await waiting
    api.setSessionHash("account-a", "account-a:live")
    unconfirmed.delayed.resolve(new Response("first-window payload"))
    expect((await unconfirmed.result).type).toBe("error")
    await Promise.all([first, second])
  })

  it("waits no longer than the suspension limit and then fails closed", async () => {
    api.setSessionHash("account-a", "account-a:live")
    vi.stubGlobal("MessageChannel", ImmediateChannel)
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    const suspended = api.suspendSessionCaches()
    const waiting = heldRequest()
    await vi.advanceTimersByTimeAsync(api.SESSION_SUSPENSION_LIMIT_MS - 1)
    expect(fetchMock).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)

    const unconfirmed = await waiting
    await suspended
    // A restore after the limit is a new session; the unconfirmed response stays fenced.
    api.setSessionHash("account-a", "account-a:live")
    unconfirmed.delayed.resolve(new Response("late payload"))
    expect((await unconfirmed.result).type).toBe("error")
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each([
    ["another account", "account-b", "account-b:live"],
    ["a new session of the same account", "account-a", "account-a:next"],
  ])(
    "rejects a response in flight across %s, even when suspensions bring its scope back",
    async (_case, hash, scope) => {
      api.setSessionHash("account-a", "account-a:live")
      const held = await heldRequest({ cache: "no-store" })
      const firstSuspension = api.suspendSessionCaches()
      api.setSessionHash(hash, scope)
      await firstSuspension
      const secondSuspension = api.suspendSessionCaches()
      api.setSessionHash("account-a", "account-a:live")
      await secondSuspension

      held.delayed.resolve(new Response("account A payload from before account B"))
      expect((await held.result).type).toBe("error")
    }
  )

  it("keeps work started during a suspension fenced after a restore and a later logout", async () => {
    api.setSessionHash("account-a", "account-a:live")
    vi.stubGlobal("MessageChannel", ImmediateChannel)
    const suspended = api.suspendSessionCaches()
    // The page has not answered yet, so this request waits for the restored identity.
    const waiting = heldRequest()
    await drainMicrotasks()
    expect(fetchMock).not.toHaveBeenCalled()
    api.setSessionHash("account-a", "account-a:live")
    const duringSuspension = await waiting
    await suspended
    await api.clearSessionCaches()
    expect(api.captureSessionFence().scope).toBeNull()

    duringSuspension.delayed.resolve(new Response("suspension-era payload"))
    expect((await duringSuspension.result).type).toBe("error")
  })

  it("rejects a network response delayed across account changes", async () => {
    api.setSessionHash("account-a")
    const delayed = deferred<Response>()
    const entered = deferred<void>()
    fetchMock.mockImplementationOnce(() => {
      entered.resolve()
      return delayed.promise
    })
    const result = request()
    await entered.promise
    api.setSessionHash("account-b")
    delayed.resolve(new Response("old private payload"))
    expect((await result).type).toBe("error")
    expect([...entries.values()].every((cache) => cache.size === 0)).toBe(true)
  })

  it("removes writes that complete after logout and cannot reuse them on same-account login", async () => {
    api.setSessionHash("account-a")
    const entered = deferred<void>()
    const release = deferred<void>()
    beforePut = async () => {
      entered.resolve()
      await release.promise
    }
    const result = request()
    await entered.promise
    await api.clearSessionCaches()
    api.setSessionHash("account-a")
    release.resolve()
    await result
    expect(entries.size).toBe(0)
    fetchMock.mockRejectedValue(new TypeError("offline"))
    await expect(request()).rejects.toThrow()
  })

  it("revokes the namespace on 401 without replacing it with an offline success", async () => {
    api.setSessionHash("account-a")
    await request()
    fetchMock.mockResolvedValue(new Response("expired", { status: 401 }))
    expect((await request()).status).toBe(401)
    expect(api.captureSessionFence().scope).toBeNull()
    expect([...entries.values()].every((cache) => cache.size === 0)).toBe(true)
  })
})

describe("private media session isolation", () => {
  const mediaUrl = "https://app.test/media/attachment.jpg"
  const mediaEvent = () => Object.assign(new Event("fetch"), { clientId: "client-a" })

  it.each([{ cache: "no-store" as const }, { headers: { "Cache-Control": "no-store" } }])(
    "bypasses cached media and avoids replacement writes for %j",
    async (options) => {
      api.setSessionHash("account-a", "account-a:live")
      const req = new Request(mediaUrl, options)
      await (await storage.open("media-public:v2")).put(req, new Response("old public"))
      await (
        await storage.open("media-private:account-a:live")
      ).put(req, new Response("old private"))
      const { handleMediaRequest } = await import("../media")

      const response = await handleMediaRequest(req, mediaEvent())

      expect(await response.text()).toBe("private A")
      expect(fetchMock).toHaveBeenCalledExactlyOnceWith(req)
      expect(await (await (await storage.open("media-public:v2")).match(req))!.text()).toBe(
        "old public"
      )
      expect(
        await (await (await storage.open("media-private:account-a:live")).match(req))!.text()
      ).toBe("old private")
    }
  )

  it("rejects a media response that arrives after the account changes", async () => {
    api.setSessionHash("account-a", "account-a:live")
    const entered = deferred<void>()
    const network = deferred<Response>()
    fetchMock.mockImplementationOnce(() => {
      entered.resolve()
      return network.promise
    })
    const { handleMediaRequest } = await import("../media")
    const response = handleMediaRequest(mediaUrl, mediaEvent())
    await entered.promise
    api.setSessionHash("account-b", "account-b:new")
    network.resolve(new Response("old private media"))

    expect((await response).type).toBe("error")
    expect([...entries.values()].every((cache) => cache.size === 0)).toBe(true)
  })

  it("rejects a private write when the session changes while its cache opens", async () => {
    api.setSessionHash("account-a", "account-a:live")
    const entered = deferred<void>()
    const release = deferred<void>()
    const open = storage.open.bind(storage)
    vi.spyOn(storage, "open")
      .mockImplementationOnce(open)
      .mockImplementationOnce(open)
      .mockImplementationOnce(async (name) => {
        entered.resolve()
        await release.promise
        return open(name)
      })
    const { handleMediaRequest } = await import("../media")
    const response = handleMediaRequest(mediaUrl, mediaEvent())
    await entered.promise
    api.setSessionHash("account-b", "account-b:new")
    release.resolve()

    expect((await response).type).toBe("error")
    expect([...entries.values()].every((cache) => cache.size === 0)).toBe(true)
  })

  it("deletes a private media write that finishes after the account changes", async () => {
    api.setSessionHash("account-a", "account-a:live")
    const entered = deferred<void>()
    const release = deferred<void>()
    beforePut = async () => {
      entered.resolve()
      await release.promise
    }
    const { handleMediaRequest } = await import("../media")
    const response = handleMediaRequest(mediaUrl, mediaEvent())
    await entered.promise
    api.setSessionHash("account-b", "account-b:new")
    expect(entries.has("media-private:account-a:live")).toBe(true)
    release.resolve()

    expect((await response).type).toBe("error")
    expect(entries.has("media-private:account-a:live")).toBe(false)
    expect(api.captureSessionFence().scope).toBe("account-b:new")
    fetchMock.mockRejectedValueOnce(new TypeError("offline"))
    await expect(handleMediaRequest(mediaUrl, mediaEvent())).rejects.toThrow("offline")
  })
})
