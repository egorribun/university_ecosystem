// Behavioral mutation tests for sw/media.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

type RouteMatchContext = { url: URL; request: Request }
type RouteMatcher = (context: RouteMatchContext) => boolean
type RouteHandlerFn = (context: { request: Request; event?: Event }) => Promise<Response>

interface PluginRecord {
  readonly kind: "CacheableResponsePlugin" | "ExpirationPlugin"
  readonly options: Record<string, unknown>
}

interface StrategyRecord {
  readonly kind: "CacheFirst" | "StaleWhileRevalidate"
  readonly options: {
    cacheName?: string
    plugins?: ReadonlyArray<PluginRecord>
  }
}

interface RegisteredRouteRecord {
  readonly match: RouteMatcher
  readonly handler: RouteHandlerFn | StrategyRecord
}

const registeredRoutes = vi.hoisted(() => [] as RegisteredRouteRecord[])

vi.mock("workbox-routing", () => ({
  registerRoute: (match: RouteMatcher, handler: RouteHandlerFn | StrategyRecord) => {
    registeredRoutes.push({ match, handler })
  },
}))

vi.mock("workbox-cacheable-response", () => ({
  CacheableResponsePlugin: class {
    readonly kind = "CacheableResponsePlugin" as const

    constructor(public readonly options: Record<string, unknown>) {}
  },
}))

vi.mock("workbox-expiration", () => ({
  ExpirationPlugin: class {
    readonly kind = "ExpirationPlugin" as const

    constructor(public readonly options: Record<string, unknown>) {}
  },
}))

vi.mock("workbox-strategies", () => ({
  CacheFirst: class {
    readonly kind = "CacheFirst" as const

    constructor(public readonly options: StrategyRecord["options"]) {}
  },
  StaleWhileRevalidate: class {
    readonly kind = "StaleWhileRevalidate" as const

    constructor(public readonly options: StrategyRecord["options"]) {}
  },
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

function isStrategyRecord(handler: RouteHandlerFn | StrategyRecord): handler is StrategyRecord {
  return typeof handler !== "function"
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
    vi.useFakeTimers()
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

  it("configures the backend static route with StaleWhileRevalidate and 7-day expiration policy", () => {
    media.initMediaCaching()

    const staticRoute = registeredRoutes[0]
    expect(staticRoute).toBeDefined()
    expect(
      staticRoute!.match({
        url: new URL("https://app.test/static/app.css"),
        request: new Request("https://app.test/static/app.css"),
      })
    ).toBe(true)
    expect(
      staticRoute!.match({
        url: new URL("https://app.test/assets/app.css"),
        request: new Request("https://app.test/assets/app.css"),
      })
    ).toBe(false)

    expect(isStrategyRecord(staticRoute!.handler)).toBe(true)
    if (!isStrategyRecord(staticRoute!.handler)) return
    expect(staticRoute!.handler.kind).toBe("StaleWhileRevalidate")
    expect(staticRoute!.handler.options.cacheName).toBe("backend-static-cache")
    expect(staticRoute!.handler.options.plugins).toEqual([
      {
        kind: "ExpirationPlugin",
        options: {
          maxEntries: 100,
          maxAgeSeconds: 604_800,
        },
      },
    ])
  })

  it("restricts the generic image-cache route to image destinations and configures CacheFirst with 30-day policy", () => {
    media.initMediaCaching()

    const imageRoute = registeredRoutes[2]
    expect(imageRoute).toBeDefined()

    const scriptRequest = new Request("https://app.test/assets/bundle.js")
    Object.defineProperty(scriptRequest, "destination", { value: "script" })
    expect(imageRoute!.match({ url: new URL(scriptRequest.url), request: scriptRequest })).toBe(
      false
    )

    const defaultRequest = new Request("https://app.test/assets/logo.png")
    expect(imageRoute!.match({ url: new URL(defaultRequest.url), request: defaultRequest })).toBe(
      false
    )

    const imageRequest = new Request("https://app.test/assets/logo.png")
    Object.defineProperty(imageRequest, "destination", { value: "image" })
    expect(imageRoute!.match({ url: new URL(imageRequest.url), request: imageRequest })).toBe(true)

    expect(isStrategyRecord(imageRoute!.handler)).toBe(true)
    if (!isStrategyRecord(imageRoute!.handler)) return
    expect(imageRoute!.handler.kind).toBe("CacheFirst")
    expect(imageRoute!.handler.options.cacheName).toBe("image-cache")
    expect(imageRoute!.handler.options.plugins).toEqual([
      {
        kind: "CacheableResponsePlugin",
        options: {
          statuses: [0, 200],
        },
      },
      {
        kind: "ExpirationPlugin",
        options: {
          maxEntries: 200,
          maxAgeSeconds: 2_592_000,
        },
      },
    ])
  })
})
