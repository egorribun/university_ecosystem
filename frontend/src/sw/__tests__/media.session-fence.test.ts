import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { clearSessionCaches, setSessionHash, suspendSessionCaches } from "../api"
import { handleMediaRequest } from "../media"

function createMemoryCaches() {
  const stores = new Map<string, Map<string, Response>>()
  const open = async (name: string) => {
    let store = stores.get(name)
    if (!store) {
      store = new Map()
      stores.set(name, store)
    }
    return {
      match: async (req: Request) => store!.get(req.url)?.clone() ?? undefined,
      put: async (req: Request, res: Response) => {
        store!.set(req.url, res.clone())
      },
      keys: async () => [...store!.keys()].map((url) => new Request(url)),
      delete: async (req: Request) => store!.delete(req.url),
    }
  }
  return {
    open: vi.fn(open),
    keys: vi.fn(async () => [...stores.keys()]),
    delete: vi.fn(async (name: string) => stores.delete(name)),
    has: vi.fn(async (name: string) => stores.has(name)),
  }
}

describe("handleMediaRequest session suspension and null-scope fence", () => {
  const originalFetch = globalThis.fetch
  let cachesMock: ReturnType<typeof createMemoryCaches>

  beforeEach(async () => {
    cachesMock = createMemoryCaches()
    vi.stubGlobal("caches", cachesMock)
    vi.stubGlobal("self", {
      caches: cachesMock,
      clients: {
        get: vi.fn(async (id: string) =>
          id === "controlled"
            ? {
                type: "window",
                postMessage: (_msg: unknown, ports: MessagePort[]) => {
                  ports[0]?.postMessage({
                    sessionHash: "hash-a",
                    sessionScope: "hash-a:scope-1",
                  })
                },
              }
            : null
        ),
      },
    })
    await clearSessionCaches()
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
  })

  afterEach(async () => {
    vi.useRealTimers()
    await clearSessionCaches()
    vi.stubGlobal("fetch", originalFetch)
    vi.unstubAllGlobals()
  })

  it("does not abort an in-flight media read during same-session suspend and restore", async () => {
    setSessionHash("hash-a", "hash-a:scope-1")

    let resolveFetch!: (res: Response) => void
    const pendingFetch = new Promise<Response>((resolve) => {
      resolveFetch = resolve
    })
    vi.stubGlobal(
      "fetch",
      vi.fn(() => pendingFetch)
    )

    const requestPromise = handleMediaRequest("https://app.test/media/avatar.png", {
      clientId: "controlled",
    } as FetchEvent)

    // Allow ensureSessionIdentity + cache checks to reach fetch().
    await vi.advanceTimersByTimeAsync(0)

    // Same-session key re-derivation suspends then restores the exact same hash + scope.
    const suspendPromise = suspendSessionCaches()
    resolveFetch(
      new Response("avatar-bytes", {
        status: 200,
        headers: { "Cache-Control": "private, max-age=60" },
      })
    )
    await suspendPromise
    setSessionHash("hash-a", "hash-a:scope-1")

    const response = await requestPromise
    expect(response.type).not.toBe("error")
    expect(response.status).toBe(200)
    await expect(response.text()).resolves.toBe("avatar-bytes")
  })

  it("fails closed for an unconfirmed media fetch if session caches clear while in flight", async () => {
    let resolveFetch!: (res: Response) => void
    const pendingFetch = new Promise<Response>((resolve) => {
      resolveFetch = resolve
    })
    vi.stubGlobal(
      "fetch",
      vi.fn(() => pendingFetch)
    )

    // Uncontrolled / unconfirmed client starts with scope === null.
    const requestPromise = handleMediaRequest("https://app.test/media/private-doc.png", {
      clientId: "unknown",
    } as FetchEvent)
    await vi.advanceTimersByTimeAsync(0)

    // Logout clears session caches while fetch is in flight.
    await clearSessionCaches()
    resolveFetch(new Response("secret-bytes", { status: 200 }))

    const response = await requestPromise
    expect(response.type).toBe("error")
  })

  it("waits for an open identity window when initial confirmation fails", async () => {
    const suspendPromise = suspendSessionCaches()
    await suspendPromise

    let clientResponds = false
    vi.stubGlobal("self", {
      caches: cachesMock,
      clients: {
        get: vi.fn(async () => ({
          type: "window",
          postMessage: (_msg: unknown, ports: MessagePort[]) => {
            ports[0]?.postMessage(
              clientResponds ? { sessionHash: "hash-a", sessionScope: "hash-a:scope-2" } : {}
            )
          },
        })),
      },
    })
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("post-window", { status: 200 }))
    )

    const pending = handleMediaRequest("https://app.test/media/after-window.png", {
      clientId: "controlled",
    } as FetchEvent)
    await vi.advanceTimersByTimeAsync(0)

    clientResponds = true
    setSessionHash("hash-a", "hash-a:scope-2")

    const response = await pending
    expect(response.status).toBe(200)
    await expect(response.text()).resolves.toBe("post-window")
  })
})
