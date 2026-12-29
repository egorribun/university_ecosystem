import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const { registerRouteMock, getSessionHashMock, fetchMock, publicCache, privateCache, cachesMock } =
  vi.hoisted(() => {
    const publicCache = {
      match: vi.fn(),
      put: vi.fn(),
      keys: vi.fn().mockResolvedValue([]),
      delete: vi.fn().mockResolvedValue(true),
    }
    const privateCache = {
      match: vi.fn(),
      put: vi.fn(),
      keys: vi.fn().mockResolvedValue([]),
      delete: vi.fn().mockResolvedValue(true),
    }
    return {
      registerRouteMock: vi.fn(),
      getSessionHashMock: vi.fn(),
      fetchMock: vi.fn(),
      publicCache,
      privateCache,
      cachesMock: {
        open: vi.fn(async (name: string) =>
          name === "media-public:v2" ? publicCache : privateCache
        ),
        has: vi.fn(),
        delete: vi.fn().mockResolvedValue(true),
      },
    }
  })

vi.mock("workbox-routing", () => ({
  registerRoute: registerRouteMock,
}))

vi.mock("workbox-cacheable-response", () => ({
  CacheableResponsePlugin: class {
    constructor(public readonly options: unknown) {}
  },
}))

vi.mock("workbox-expiration", () => ({
  ExpirationPlugin: class {
    constructor(public readonly options: unknown) {}
  },
  CacheExpiration: class {
    delete = async () => undefined
  },
}))

vi.mock("workbox-strategies", () => ({
  CacheFirst: class {
    constructor(public readonly options: unknown) {}

    async handle() {
      return new Response("shared-image-cache")
    }
  },
  StaleWhileRevalidate: class {
    constructor(public readonly options: unknown) {}
  },
}))

vi.mock("@/sw/api", () => ({
  getSessionCacheScope: getSessionHashMock,
  captureSessionFence: () => ({ scope: getSessionHashMock(), lineage: 1 }),
  ownsSession: async (scope: string | null) => getSessionHashMock() === scope,
  waitForIdentityWindow: vi.fn(async () => false),
  ensureSessionIdentity: vi.fn(
    async (event?: Event) => (event as FetchEvent | undefined)?.clientId === "controlled"
  ),
  allowsStorage: (response: Response) =>
    response.status === 200 &&
    !/no-store|no-cache/i.test(response.headers.get("Cache-Control") ?? ""),
}))

const loadMediaModule = async () => {
  vi.resetModules()
  const { handleMediaRequest, initMediaCaching } = await import("../media")
  return {
    handleMediaRequest: (
      input: RequestInfo | URL,
      event: Event = { clientId: "controlled" } as FetchEvent
    ) => handleMediaRequest(input, event),
    initMediaCaching,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  publicCache.match.mockResolvedValue(null)
  publicCache.put.mockResolvedValue(undefined)
  privateCache.match.mockResolvedValue(null)
  privateCache.put.mockResolvedValue(undefined)
  cachesMock.has.mockResolvedValue(false)
  getSessionHashMock.mockReturnValue(null)
  fetchMock.mockResolvedValue(new Response("network", { status: 200 }))
  vi.stubGlobal("self", { caches: cachesMock })
  vi.stubGlobal("fetch", fetchMock)
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe("service-worker media cache", () => {
  it("serves a public cache hit before consulting the network", async () => {
    const cached = new Response("public-cache")
    publicCache.match.mockResolvedValue(cached)
    const { handleMediaRequest } = await loadMediaModule()

    await expect(handleMediaRequest("https://cdn.example.test/photo.jpg")).resolves.toBe(cached)
    expect(fetchMock).not.toHaveBeenCalled()
    expect(cachesMock.open).toHaveBeenCalledWith("media-public:v2")
  })

  it("serves an authenticated private cache hit when the session cache exists", async () => {
    getSessionHashMock.mockReturnValue("session-123")
    cachesMock.has.mockResolvedValue(true)
    const cached = new Response("private-cache")
    privateCache.match.mockResolvedValue(cached)
    const { handleMediaRequest } = await loadMediaModule()

    await expect(
      handleMediaRequest(new Request("https://cdn.example.test/private.jpg"))
    ).resolves.toBe(cached)
    expect(cachesMock.open).toHaveBeenCalledWith("media-private:session-123")
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it("caches successful public, private, and signed responses but not errors", async () => {
    const { handleMediaRequest } = await loadMediaModule()

    fetchMock.mockResolvedValueOnce(
      new Response("public-network", {
        status: 200,
        headers: { "Cache-Control": "public, max-age=60" },
      })
    )
    await handleMediaRequest("https://app.test/media/public.jpg")
    expect(publicCache.put).toHaveBeenCalledTimes(1)

    getSessionHashMock.mockReturnValue("session-456")
    fetchMock.mockResolvedValueOnce(
      new Response("private-network", {
        status: 200,
        headers: { "Cache-Control": "private" },
      })
    )
    await handleMediaRequest("https://app.test/media/private.jpg")
    expect(privateCache.put).toHaveBeenCalledTimes(1)

    getSessionHashMock.mockReturnValue(null)
    fetchMock.mockResolvedValueOnce(
      new Response("signed-network", {
        status: 200,
        headers: { "x-media-signed-url": "true" },
      })
    )
    await handleMediaRequest("https://app.test/media/signed.jpg")
    expect(publicCache.put).toHaveBeenCalledTimes(1)

    fetchMock.mockResolvedValueOnce(new Response("not-found", { status: 404 }))
    await handleMediaRequest("https://app.test/media/missing.jpg")
    expect(publicCache.put).toHaveBeenCalledTimes(1)
    expect(privateCache.put).toHaveBeenCalledTimes(1)
  })

  it("falls through a private-cache miss without caching an unclassified response", async () => {
    getSessionHashMock.mockReturnValue("session-789")
    cachesMock.has.mockResolvedValue(true)
    privateCache.match.mockResolvedValue(null)
    fetchMock.mockResolvedValue(
      new Response("uncacheable", { status: 200, headers: { "Cache-Control": "no-store" } })
    )
    const { handleMediaRequest } = await loadMediaModule()

    await expect(handleMediaRequest("https://app.test/media/no-store.jpg")).resolves.toBeInstanceOf(
      Response
    )
    expect(privateCache.match).toHaveBeenCalledOnce()
    expect(publicCache.put).not.toHaveBeenCalled()
    expect(privateCache.put).not.toHaveBeenCalled()
  })

  it("registers static, image, and explicit media routes", async () => {
    const { initMediaCaching } = await loadMediaModule()
    initMediaCaching()

    expect(registerRouteMock).toHaveBeenCalledTimes(3)
    const staticMatcher = registerRouteMock.mock.calls[0]?.[0] as (input: { url: URL }) => boolean
    const explicitMatcher = registerRouteMock.mock.calls[1]?.[0] as (input: { url: URL }) => boolean
    const imageMatcher = registerRouteMock.mock.calls[2]?.[0] as (input: {
      url?: URL
      request: Request
    }) => boolean
    expect(staticMatcher({ url: new URL("https://app.test/static/app.js") })).toBe(true)
    expect(imageMatcher({ request: { destination: "image" } as Request })).toBe(true)
    expect(
      imageMatcher({
        url: new URL("https://app.test/assets/logo.png"),
        request: { destination: "image" } as Request,
      })
    ).toBe(true)
    for (const sensitivePath of [
      "/api/v1/secret.png",
      "/api/v1/users/me",
      "/users/me",
      "/auth/login",
      "/csrf",
    ]) {
      expect(
        imageMatcher({
          url: new URL(`https://app.test${sensitivePath}`),
          request: { destination: "image" } as Request,
        })
      ).toBe(false)
    }
    expect(explicitMatcher({ url: new URL("https://app.test/media/avatar.jpg") })).toBe(true)
    expect(explicitMatcher({ url: new URL("https://app.test/api/profile") })).toBe(false)

    const explicitHandler = registerRouteMock.mock.calls[1]?.[1] as (input: {
      request: Request
      event: FetchEvent
    }) => Promise<Response>
    const cached = new Response("explicit-cache")
    publicCache.match.mockResolvedValue(cached)
    await expect(
      explicitHandler({
        request: new Request("https://app.test/media/explicit.jpg"),
        event: { clientId: "controlled" } as FetchEvent,
      })
    ).resolves.toBe(cached)
  })

  it("leaves requests that are not images to other routes", async () => {
    const { initMediaCaching } = await loadMediaModule()
    initMediaCaching()
    const imageMatcher = registerRouteMock.mock.calls[2]?.[0] as (input: {
      url: URL
      request: Request
    }) => boolean

    expect(
      imageMatcher({
        url: new URL("https://app.test/assets/logo.png"),
        request: { destination: "script" } as Request,
      })
    ).toBe(false)
  })

  it("keeps static assets stale-while-revalidate for a week and images for thirty days", async () => {
    const { initMediaCaching } = await loadMediaModule()
    initMediaCaching()

    type Strategy = { options: { cacheName: string; plugins: Array<{ options: unknown }> } }
    const staticStrategy = registerRouteMock.mock.calls[0]?.[1] as Strategy
    const imageStrategy = registerRouteMock.mock.calls[2]?.[1] as Strategy

    expect(staticStrategy.options.cacheName).toBe("backend-static-cache")
    expect(staticStrategy.options.plugins.map((plugin) => plugin.options)).toEqual([
      { maxEntries: 100, maxAgeSeconds: 604_800 },
    ])
    expect(imageStrategy.options.cacheName).toBe("image-cache")
    expect(imageStrategy.options.plugins.map((plugin) => plugin.options)).toEqual([
      { statuses: [0, 200] },
      { maxEntries: 200, maxAgeSeconds: 2_592_000 },
    ])
  })

  it("resolves private media images through the session-isolated route before image-cache", async () => {
    getSessionHashMock.mockReturnValue("session-123")
    cachesMock.has.mockResolvedValue(true)
    const cached = new Response("private-cache")
    privateCache.match.mockResolvedValue(cached)
    const { initMediaCaching } = await loadMediaModule()
    initMediaCaching()

    const url = new URL("https://app.test/media/private-avatar.jpg")
    const request = new Request(url)
    Object.defineProperty(request, "destination", { value: "image" })

    const matchingRoute = registerRouteMock.mock.calls.find(([matcher]) =>
      (matcher as (input: { request: Request; url: URL; event?: FetchEvent }) => boolean)({
        request,
        url,
      })
    )
    expect(matchingRoute).toBeDefined()

    const handler = matchingRoute?.[1] as
      | ((input: { request: Request; url: URL; event?: FetchEvent }) => Promise<Response>)
      | { handle: (input: { request: Request; url: URL; event?: FetchEvent }) => Promise<Response> }
    const response =
      typeof handler === "function"
        ? await handler({ request, url, event: { clientId: "controlled" } as FetchEvent })
        : await handler.handle({ request, url })

    expect(response).toBe(cached)
    expect(cachesMock.open).toHaveBeenCalledWith("media-private:session-123")
  })

  it("drops the private session scope when session identity is unconfirmed", async () => {
    getSessionHashMock.mockReturnValue("session-123")
    const { handleMediaRequest } = await loadMediaModule()

    await handleMediaRequest("https://app.test/media/unconfirmed.jpg", {
      clientId: "uncontrolled",
    } as FetchEvent)

    expect(cachesMock.open).toHaveBeenCalledWith("media-public:v2")
    expect(cachesMock.open).not.toHaveBeenCalledWith("media-private:session-123")
  })

  it("deletes the private cache entry and returns a network error when the session rotates mid-write", async () => {
    getSessionHashMock.mockReturnValue("session-initial")
    privateCache.put.mockImplementationOnce(async () => {
      getSessionHashMock.mockReturnValue("session-rotated")
    })
    fetchMock.mockResolvedValueOnce(
      new Response("private-race", {
        status: 200,
        headers: { "Cache-Control": "private" },
      })
    )
    const { handleMediaRequest } = await loadMediaModule()

    const response = await handleMediaRequest("https://app.test/media/race.jpg")

    expect(cachesMock.delete).toHaveBeenCalledWith("media-private:session-initial")
    expect(response.type).toBe("error")
  })

  it("bypasses cache lookup and storage for Request cache=no-store", async () => {
    const { handleMediaRequest } = await loadMediaModule()
    const request = new Request("https://app.test/media/direct.jpg", { cache: "no-store" })

    const response = await handleMediaRequest(request)

    expect(response.status).toBe(200)
    expect(publicCache.match).not.toHaveBeenCalled()
    expect(publicCache.put).not.toHaveBeenCalled()
  })

  it("returns a network error if the session rotates during fetch or private cache open", async () => {
    getSessionHashMock.mockReturnValue("session-initial")
    fetchMock.mockImplementationOnce(async () => {
      getSessionHashMock.mockReturnValue("session-rotated-fetch")
      return new Response("late-fetch", { status: 200 })
    })
    const { handleMediaRequest } = await loadMediaModule()

    const fetchRaceResponse = await handleMediaRequest("https://app.test/media/fetch-race.jpg")
    expect(fetchRaceResponse.type).toBe("error")

    getSessionHashMock.mockReturnValue("session-initial")
    cachesMock.open
      .mockImplementationOnce(async () => publicCache)
      .mockImplementationOnce(async () => privateCache)
      .mockImplementationOnce(async () => {
        getSessionHashMock.mockReturnValue("session-rotated-open")
        return privateCache
      })
    fetchMock.mockResolvedValueOnce(
      new Response("late-open", { status: 200, headers: { "Cache-Control": "private" } })
    )

    const openRaceResponse = await handleMediaRequest("https://app.test/media/open-race.jpg")
    expect(openRaceResponse.type).toBe("error")
    expect(privateCache.put).not.toHaveBeenCalled()
  })
})
