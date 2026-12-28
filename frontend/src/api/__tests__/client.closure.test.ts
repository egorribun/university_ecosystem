import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { AxiosHeaders } from "axios"
import type { AxiosResponse, InternalAxiosRequestConfig } from "axios"
import { http, HttpResponse } from "msw"

import { server } from "@/tests/mocks/server"
import { withExpectedConsole } from "@/tests/strictConsole"

type DedupeMessage = { key: string; action: "add" | "delete" }
type DedupeListener = (event: MessageEvent<DedupeMessage>) => void

class RecordingBroadcastChannel {
  static instances: RecordingBroadcastChannel[] = []
  readonly messages: unknown[] = []
  readonly eventTypes: string[] = []
  listener: DedupeListener | undefined

  constructor(readonly name: string) {
    RecordingBroadcastChannel.instances.push(this)
  }

  addEventListener(type: string, listener: DedupeListener) {
    this.eventTypes.push(type)
    this.listener = listener
  }

  postMessage(message: unknown) {
    this.messages.push(message)
  }

  close() {}
}

const make429 = (
  config: InternalAxiosRequestConfig,
  error: Error | DOMException,
  headers: Record<string, string> = {}
) =>
  Object.assign(error, {
    config,
    response: {
      status: 429,
      statusText: "Too Many Requests",
      headers: AxiosHeaders.from(headers),
      data: { detail: "slow down" },
      config,
    },
  })

afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  vi.useRealTimers()
})

describe("api/client — LHCI safe adapter", () => {
  beforeEach(() => {
    vi.resetModules()
    vi.stubEnv("VITE_LHCI", "true")
  })

  it("returns the safe fallback outside the explicitly mocked E2E routes", async () => {
    const { default: lhciApi } = await import("@/api/client")

    ;(window as Window & { __E2E_NETWORK_API_MOCKS__?: boolean }).__E2E_NETWORK_API_MOCKS__ = false
    const response = await lhciApi.get("/news")

    expect(response.status).toBe(200)
    expect(response.data).toEqual({ items: [] })
  })

  it("skips the real CSRF fetch when the LHCI adapter is active", async () => {
    // Run as production so only the VITE_LHCI guard can skip the fetch. Under
    // MODE=test the test-environment guard returns first, so deleting the LHCI
    // branch would leave this assertion green.
    vi.stubEnv("MODE", "production")
    document.cookie = "csrf_token=; Max-Age=0; path=/"
    const fetchSpy = vi.fn()
    vi.stubGlobal("fetch", fetchSpy)
    const { ensureCsrfCookie } = await import("@/api/client")

    await expect(ensureCsrfCookie()).resolves.toBeUndefined()
    expect(fetchSpy).not.toHaveBeenCalled()
  })
  it("still fetches the CSRF cookie in production when the LHCI adapter is inactive", async () => {
    // Control for the test above: with the LHCI guard disabled the same path
    // must reach the network, so a broken or deleted CSRF branch is detected.
    vi.stubEnv("MODE", "production")
    vi.stubEnv("VITE_LHCI", "false")
    document.cookie = "csrf_token=; Max-Age=0; path=/"
    const fetchSpy = vi.fn(async () => new Response(null, { status: 200 }))
    vi.stubGlobal("fetch", fetchSpy)
    const { ensureCsrfCookie } = await import("@/api/client")

    await expect(ensureCsrfCookie()).resolves.toBeUndefined()
    expect(fetchSpy).toHaveBeenCalledOnce()
    expect(fetchSpy).toHaveBeenCalledWith(
      "/api/v1/auth/csrf-cookie",
      expect.objectContaining({ method: "GET", credentials: "include" })
    )
  })
  it("delegates explicitly mocked chat routes to the real adapter", async () => {
    server.use(
      http.get("*/chats", () =>
        HttpResponse.json({
          items: [
            {
              id: "chat-1",
              participants: [],
              created_at: "2026-07-30T00:00:00Z",
              updated_at: "2026-07-30T00:00:00Z",
            },
          ],
        })
      )
    )
    const { default: lhciApi } = await import("@/api/client")

    ;(window as Window & { __E2E_NETWORK_API_MOCKS__?: boolean }).__E2E_NETWORK_API_MOCKS__ = true
    const response = await lhciApi.get("/api/v1/chats")

    expect(response.data.items[0]).toMatchObject({ id: "chat-1", participants: [] })
  })

  it("resolves both relative and absolute paths before applying the safe fallback", async () => {
    const { default: lhciApi } = await import("@/api/client")

    ;(window as Window & { __E2E_NETWORK_API_MOCKS__?: boolean }).__E2E_NETWORK_API_MOCKS__ = true

    await expect(lhciApi.get("/other")).resolves.toMatchObject({
      status: 200,
      data: { items: [] },
    })
    await expect(lhciApi.get("https://example.test/other")).resolves.toMatchObject({
      status: 200,
      data: { items: [] },
    })
  })

  it("normalizes protocol-relative and slash-heavy mock URLs before matching", async () => {
    server.use(http.get("*/api/v1/users", () => HttpResponse.json([])))
    const { default: lhciApi } = await import("@/api/client")

    ;(window as Window & { __E2E_NETWORK_API_MOCKS__?: boolean }).__E2E_NETWORK_API_MOCKS__ = true

    // A protocol-relative URL exercises both absolute-url guards.  The mock
    // adapter must still resolve the pathname without contacting the network.
    await expect(lhciApi.get("//example.test/api/v1/users")).resolves.toMatchObject({
      status: 200,
      data: [],
    })

    // The relative path branch strips all duplicate leading/trailing slashes
    // before URL resolution.  It must remain a non-chat route.
    await expect(lhciApi.get("///other")).resolves.toMatchObject({
      status: 200,
      data: { items: [] },
    })
  })

  it("normalizes relative adapter URLs with duplicate base and path slashes", async () => {
    server.use(http.get("*/api/v1/users", () => HttpResponse.json([])))
    const { default: lhciApi } = await import("@/api/client")
    ;(window as Window & { __E2E_NETWORK_API_MOCKS__?: boolean }).__E2E_NETWORK_API_MOCKS__ = true
    const adapter = lhciApi.defaults.adapter as (
      config: InternalAxiosRequestConfig
    ) => Promise<AxiosResponse>

    const response = await adapter({
      method: "get",
      url: "users",
      baseURL: "/api/v1///",
      headers: new AxiosHeaders(),
    } as InternalAxiosRequestConfig)

    expect(response.status).toBe(200)
    expect(response.data).toBe("[]")
  })

  it("keeps the E2E allowlist exact at chat and users boundaries", async () => {
    server.use(
      http.get("*/api/v1/chats/123", () =>
        HttpResponse.json({
          id: "chat-123",
          participants: [],
          created_at: "2026-07-30T00:00:00Z",
          updated_at: "2026-07-30T00:00:00Z",
        })
      ),
      http.get("*/api/v1/users", () => HttpResponse.json([]))
    )
    const { default: lhciApi } = await import("@/api/client")
    ;(window as Window & { __E2E_NETWORK_API_MOCKS__?: boolean }).__E2E_NETWORK_API_MOCKS__ = true

    await expect(lhciApi.get("/api/v1/chats/123")).resolves.toMatchObject({
      data: { id: "chat-123" },
    })
    await expect(lhciApi.get("/api/v1/chat")).resolves.toMatchObject({
      data: { items: [] },
    })
    await expect(lhciApi.get("/api/v1/users-extra")).resolves.toMatchObject({
      data: { items: [] },
    })
    await expect(lhciApi.get("/api/v1/users")).resolves.toMatchObject({
      data: [],
    })
  })

  it("handles an adapter config without url or baseURL", async () => {
    const { default: lhciApi } = await import("@/api/client")

    ;(window as Window & { __E2E_NETWORK_API_MOCKS__?: boolean }).__E2E_NETWORK_API_MOCKS__ = true
    const adapter = lhciApi.defaults.adapter as (
      config: InternalAxiosRequestConfig
    ) => Promise<AxiosResponse>
    expect(adapter).toBeTypeOf("function")

    const response = await adapter({
      method: "get",
      headers: new AxiosHeaders(),
      url: undefined,
      baseURL: undefined,
    } as InternalAxiosRequestConfig)

    expect(response.status).toBe(200)
    expect(response.data).toEqual({ items: [] })
    expect(response.statusText).toBe("OK")
  })

  it("tolerates a request without url or method and skips the CSRF endpoint guard", async () => {
    const { default: lhciApi } = await import("@/api/client")

    await withExpectedConsole("warn", "[rateLimit] skipRateLimitQueue=true", () =>
      expect(lhciApi.request({ skipRateLimitQueue: true } as never)).resolves.toMatchObject({
        status: 200,
        data: { items: [] },
      })
    )
    await expect(lhciApi.post("/auth/csrf-cookie", {})).resolves.toMatchObject({ status: 200 })
  })

  it("short-circuits the LHCI E2E matcher during SSR", async () => {
    vi.stubGlobal("window", undefined)
    const { default: lhciApi } = await import("@/api/client")

    await expect(lhciApi.get("/news")).resolves.toMatchObject({
      status: 200,
      data: { items: [] },
    })
  })
})

describe("api/client — production browser configuration", () => {
  beforeEach(() => {
    vi.resetModules()
    vi.stubEnv("DEV", false)
  })

  it("uses the gateway API prefix outside development", async () => {
    const { default: productionApi } = await import("@/api/client")

    expect(productionApi.defaults.baseURL).toBe("/api/v1")
  })

  it("keeps the client defaults and generated SDK base override stable", async () => {
    const { default: productionApi } = await import("@/api/client")

    expect(productionApi.defaults.timeout).toBe(8_000)
    expect(productionApi.defaults.xsrfCookieName).toBe("csrf_token")
    expect(productionApi.defaults.xsrfHeaderName).toBe("X-CSRF-Token")
    expect(productionApi.defaults.headers.Accept).toBe("application/json")
    expect(productionApi.defaults.headers["Content-Type"]).toBe("application/json")
    expect(productionApi.defaults.headers["X-Requested-With"]).toBe("XMLHttpRequest")

    const seen: InternalAxiosRequestConfig[] = []
    productionApi.defaults.adapter = async (config): Promise<AxiosResponse> => {
      seen.push(config)
      return {
        config,
        data: { items: [] },
        status: 200,
        statusText: "OK",
        headers: new AxiosHeaders(),
        request: {},
      }
    }
    const { allEventsApiV1EventsGet } = await import("@/api/generated/sdk.gen")
    await allEventsApiV1EventsGet({ query: { limit: 1 } })
    expect(seen[0]!.url).toBe("/api/v1/events?limit=1")
  })

  it("silently revokes a non-allowlisted queue bypass outside development", async () => {
    const { default: productionApi } = await import("@/api/client")
    const requestHandler = (productionApi.interceptors.request as any).handlers.find(
      (handler: { fulfilled?: unknown }) => typeof handler.fulfilled === "function"
    )?.fulfilled as (config: InternalAxiosRequestConfig) => Promise<InternalAxiosRequestConfig>
    const config = {
      method: "get",
      url: "/news",
      headers: new AxiosHeaders(),
      skipRateLimitQueue: true,
    } as InternalAxiosRequestConfig & { skipRateLimitQueue: boolean }

    await requestHandler(config)

    expect(config.skipRateLimitQueue).toBe(false)
  })

  it("preserves the bypass flag for every documented allowlisted endpoint", async () => {
    const { default: productionApi } = await import("@/api/client")
    const requestHandler = (productionApi.interceptors.request as any).handlers.find(
      (handler: { fulfilled?: unknown }) => typeof handler.fulfilled === "function"
    )?.fulfilled as (config: InternalAxiosRequestConfig) => Promise<InternalAxiosRequestConfig>

    for (const url of [
      "/auth/session/signing-key",
      "/users/me",
      "/auth/refresh",
      "/auth/token",
      "/auth/register",
      "/password/reset",
    ]) {
      const config = {
        method: "get",
        url,
        headers: new AxiosHeaders(),
        skipRateLimitQueue: true,
      } as InternalAxiosRequestConfig & { skipRateLimitQueue: boolean }

      await requestHandler(config)
      expect(config.skipRateLimitQueue).toBe(true)
    }
  })
})

describe("api/client — BroadcastChannel idempotency coordination", () => {
  beforeEach(() => {
    RecordingBroadcastChannel.instances = []
    vi.resetModules()
    vi.stubGlobal("BroadcastChannel", RecordingBroadcastChannel)
  })

  it("honors add/delete messages received from another tab", async () => {
    const { default: channelApi } = await import("@/api/client")
    const channel = RecordingBroadcastChannel.instances[0]
    expect(channel?.name).toBe("ecosystem.idempotency.dedup")
    expect(channel?.eventTypes).toEqual(["message"])

    channel?.listener?.({
      data: { key: "remote-key", action: "add" },
    } as MessageEvent<DedupeMessage>)

    const adapter = vi.fn(async (config): Promise<AxiosResponse> => ({
      config,
      data: { ok: true },
      status: 200,
      statusText: "OK",
      headers: new AxiosHeaders(),
      request: {},
    }))
    channelApi.defaults.adapter = adapter

    await expect(
      channelApi.post("/events", { ok: true }, { headers: { "Idempotency-Key": "remote-key" } })
    ).rejects.toMatchObject({ message: expect.stringContaining("Duplicate") })

    channel?.listener?.({
      data: { key: "remote-key", action: "delete" },
    } as MessageEvent<DedupeMessage>)
    await channelApi.post("/events", { ok: true }, { headers: { "Idempotency-Key": "remote-key" } })

    expect(adapter).toHaveBeenCalledTimes(1)
    expect(channel?.messages).toEqual([
      { key: "remote-key", action: "add" },
      { key: "remote-key", action: "delete" },
    ])
  })

  it("does not broadcast cleanup messages for requests without an idempotency key", async () => {
    const { default: channelApi } = await import("@/api/client")
    const channel = RecordingBroadcastChannel.instances[0]
    channelApi.defaults.adapter = async (config): Promise<AxiosResponse> => ({
      config,
      data: { ok: true },
      status: 200,
      statusText: "OK",
      headers: new AxiosHeaders(),
      request: {},
    })

    await channelApi.get("/news")

    expect(channel?.messages).toEqual([])
  })

  it("does not track unsafe requests that omit an idempotency key", async () => {
    const { default: channelApi } = await import("@/api/client")
    const channel = RecordingBroadcastChannel.instances[0]
    const adapter = vi.fn(async (config): Promise<AxiosResponse> => ({
      config,
      data: { ok: true },
      status: 200,
      statusText: "OK",
      headers: new AxiosHeaders(),
      request: {},
    }))
    channelApi.defaults.adapter = adapter

    await channelApi.post("/events", { ok: true })
    await channelApi.post("/events", { ok: true })

    expect(adapter).toHaveBeenCalledTimes(2)
    expect(channel?.messages).toEqual([])
  })

  it("continues without cross-tab coordination when BroadcastChannel construction fails", async () => {
    class ThrowingBroadcastChannel {
      constructor() {
        throw new Error("BroadcastChannel unavailable")
      }
    }

    // `client.ts` deliberately reads the constructor from `window`, while
    // Vitest's `stubGlobal("BroadcastChannel", ...)` only changes the Node
    // global.  Use a forwarding proxy so the module-level constructor call
    // actually exercises the browser failure path (and kills a mutant that
    // removes the defensive catch block).
    vi.stubGlobal(
      "window",
      new Proxy(window, {
        get(target, property, receiver) {
          if (property === "BroadcastChannel") return ThrowingBroadcastChannel
          return Reflect.get(target, property, receiver)
        },
      })
    )
    const clientModule = await import("@/api/client")
    expect(clientModule.createDedupeChannel()).toBeNull()
    const { default: safeApi } = clientModule

    safeApi.defaults.adapter = async (config): Promise<AxiosResponse> => ({
      config,
      data: { ok: true },
      status: 200,
      statusText: "OK",
      headers: new AxiosHeaders(),
      request: {},
    })

    await expect(safeApi.get("/news")).resolves.toMatchObject({ status: 200 })
  })

  it("continues without cross-tab coordination when BroadcastChannel is absent", async () => {
    vi.stubGlobal("BroadcastChannel", undefined)
    const { default: safeApi } = await import("@/api/client")

    safeApi.defaults.adapter = async (config): Promise<AxiosResponse> => ({
      config,
      data: { ok: true },
      status: 200,
      statusText: "OK",
      headers: new AxiosHeaders(),
      request: {},
    })

    const requestConfig = { headers: { "Idempotency-Key": "local-only-key" } } as never
    await expect(safeApi.post("/events", { ok: true }, requestConfig)).resolves.toMatchObject({
      status: 200,
    })
    await expect(safeApi.post("/events", { ok: true }, requestConfig)).resolves.toMatchObject({
      status: 200,
    })
  })

  it("releases an idempotency key after success so a later retry is not suppressed", async () => {
    vi.stubGlobal("BroadcastChannel", undefined)
    const { default: safeApi } = await import("@/api/client")
    const adapter = vi.fn(async (config): Promise<AxiosResponse> => ({
      config,
      data: { ok: true },
      status: 200,
      statusText: "OK",
      headers: new AxiosHeaders(),
      request: {},
    }))
    safeApi.defaults.adapter = adapter

    const requestConfig = { headers: { "Idempotency-Key": "retry-after-success" } } as never
    await expect(safeApi.post("/events", { ok: true }, requestConfig)).resolves.toMatchObject({
      status: 200,
    })
    await expect(safeApi.post("/events", { ok: true }, requestConfig)).resolves.toMatchObject({
      status: 200,
    })

    expect(adapter).toHaveBeenCalledTimes(2)
  })

  it("does not construct a cross-tab channel during SSR", async () => {
    vi.stubGlobal("window", undefined)
    RecordingBroadcastChannel.instances = []

    await import("@/api/client")

    expect(RecordingBroadcastChannel.instances).toHaveLength(0)
  })
})

describe("api/client — abort-aware 429 handling", () => {
  beforeEach(() => {
    vi.resetModules()
    vi.useFakeTimers()
    vi.stubEnv("VITE_API_RATE_LIMIT_PER_MINUTE", "100")
    vi.stubEnv("VITE_API_RATE_LIMIT_MAX_CONCURRENT", "10")
  })

  it("does not retry a DOM AbortError returned with a 429 response", async () => {
    const { default: abortApi } = await import("@/api/client")
    const adapter = vi.fn(async (config): Promise<AxiosResponse> => {
      throw make429(config, new DOMException("cancelled", "AbortError"), {
        "Retry-After": "not-a-number",
      })
    })
    abortApi.defaults.adapter = adapter

    let result: unknown = "pending"
    void abortApi.get("/news").catch((error: unknown) => (result = error))
    // Rejected at once: a retry would sit in the pause until the test times out.
    await vi.advanceTimersByTimeAsync(0)

    expect(result).toBeInstanceOf(DOMException)
    expect((result as DOMException).name).toBe("AbortError")
    expect(adapter).toHaveBeenCalledTimes(1)
  })

  it("does not retry a canceled axios-style error returned with a 429 response", async () => {
    const { default: abortApi } = await import("@/api/client")
    const adapter = vi.fn(async (config): Promise<AxiosResponse> => {
      throw make429(config, Object.assign(new Error("cancelled"), { name: "CanceledError" }), {
        "retry-after": "-1",
      })
    })
    abortApi.defaults.adapter = adapter

    const result = await abortApi.get("/news").catch((error: unknown) => error)

    expect(result).toMatchObject({ response: { status: 429 } })
    expect(adapter).toHaveBeenCalledTimes(1)
  })
})

describe("api/client — SSR request branches", () => {
  beforeEach(() => {
    vi.resetModules()
    vi.stubEnv("DEV", false)
    vi.stubGlobal("window", undefined)
    vi.stubGlobal(
      "__ssrCookieGetter__",
      vi.fn(() => "access_token_v2=server-token")
    )
    vi.stubGlobal(
      "__ssrFingerprintHeadersGetter__",
      vi.fn(() => ({ userAgent: "Browser/123", acceptLanguage: "en-GB,en;q=0.9" }))
    )
    vi.stubEnv("VITE_BACKEND_ORIGIN", "")
    vi.stubEnv("BACKEND_ORIGIN", "")
  })

  it("forwards the incoming cookie and uses the SSR fallback base configuration", async () => {
    const { default: ssrApi, ensureCsrfCookie } = await import("@/api/client")
    expect(ssrApi.defaults.baseURL).toBe("http://localhost:8000/api/v1")
    const seen: InternalAxiosRequestConfig[] = []
    ssrApi.defaults.adapter = async (config): Promise<AxiosResponse> => {
      seen.push(config)
      return {
        config,
        data: { ok: true },
        status: 200,
        statusText: "OK",
        headers: new AxiosHeaders(),
        request: {},
      }
    }

    await ssrApi.get("/news")
    await ensureCsrfCookie()

    expect(AxiosHeaders.from(seen[0]!.headers).get("Cookie")).toBe("access_token_v2=server-token")
    expect(AxiosHeaders.from(seen[0]!.headers).get("User-Agent")).toBe("Browser/123")
    expect(AxiosHeaders.from(seen[0]!.headers).get("Accept-Language")).toBe("en-GB,en;q=0.9")
    const { resolveSsrBackendOrigin } = await import("@/api/backendOrigin")
    expect(resolveSsrBackendOrigin()).toBe("http://localhost:8000")
  })

  it("does not rate-limit concurrent SSR requests", async () => {
    vi.stubEnv("VITE_API_RATE_LIMIT_MAX_CONCURRENT", "1")
    const { default: ssrApi } = await import("@/api/client")
    const requestHandler = (ssrApi.interceptors.request as any).handlers.find(
      (handler: { fulfilled?: unknown }) => typeof handler.fulfilled === "function"
    )?.fulfilled as (config: InternalAxiosRequestConfig) => Promise<InternalAxiosRequestConfig>
    const { releaseClientQueueSlot } = await import("@/api/interceptors/rateLimit")
    type ClientQueueConfig = NonNullable<Parameters<typeof releaseClientQueueSlot>[0]>
    const firstConfig = {
      method: "get",
      url: "/first",
      headers: new AxiosHeaders(),
    } as ClientQueueConfig
    const secondConfig = {
      method: "get",
      url: "/second",
      headers: new AxiosHeaders(),
    } as ClientQueueConfig

    let secondSettled = false
    const first = requestHandler(firstConfig)
    const second = requestHandler(secondConfig).then(() => {
      secondSettled = true
    })
    for (let index = 0; index < 10 && !secondSettled; index += 1) {
      await Promise.resolve()
    }
    expect(secondSettled).toBe(true)

    releaseClientQueueSlot(firstConfig)
    releaseClientQueueSlot(secondConfig)
    await Promise.all([first, second])
  })

  it("prefers the runtime backend origin in the Node SSR container", async () => {
    vi.stubEnv("VITE_BACKEND_ORIGIN", "https://build-time.example")
    vi.stubEnv("BACKEND_ORIGIN", "http://release-backend:8000/")

    const { resolveSsrBackendOrigin } = await import("@/api/backendOrigin")

    expect(resolveSsrBackendOrigin()).toBe("http://release-backend:8000")
  })

  it("does not add an empty SSR cookie header", async () => {
    const cookieGetter = vi.fn(() => "")
    vi.stubGlobal("__ssrCookieGetter__", cookieGetter)
    const { default: ssrApi } = await import("@/api/client")
    const seen: InternalAxiosRequestConfig[] = []
    ssrApi.defaults.adapter = async (config): Promise<AxiosResponse> => {
      seen.push(config)
      return {
        config,
        data: { ok: true },
        status: 200,
        statusText: "OK",
        headers: new AxiosHeaders(),
        request: {},
      }
    }

    await ssrApi.get("/news")

    expect(cookieGetter).toHaveBeenCalledOnce()
    expect(AxiosHeaders.from(seen[0]!.headers).get("Cookie")).toBeUndefined()
  })

  it("omits absent fingerprint fields when forwarding SSR request metadata", async () => {
    const fingerprintGetter = vi.fn(() => ({}))
    vi.stubGlobal(
      "__ssrCookieGetter__",
      vi.fn(() => undefined)
    )
    vi.stubGlobal("__ssrFingerprintHeadersGetter__", fingerprintGetter)
    const { default: ssrApi } = await import("@/api/client")
    const seen: InternalAxiosRequestConfig[] = []
    ssrApi.defaults.adapter = async (config): Promise<AxiosResponse> => {
      seen.push(config)
      return {
        config,
        data: { ok: true },
        status: 200,
        statusText: "OK",
        headers: new AxiosHeaders(),
        request: {},
      }
    }

    await ssrApi.get("/news", {
      headers: { "Accept-Language": "en", "X-Test-Header": "preserved" },
    })

    const headers = AxiosHeaders.from(seen[0]!.headers)
    expect(headers.get("User-Agent")).toBeUndefined()
    expect(headers.get("Cookie")).toBeUndefined()
    expect(headers.get("Accept-Language")).toBe("en")
    expect(headers.get("X-Test-Header")).toBe("preserved")
    expect(fingerprintGetter).toHaveBeenCalledOnce()
  })

  // Keeps SSR cookie forwarding working when fingerprint headers are absent.
  it("forwards SSR cookies when the fingerprint getter returns undefined", async () => {
    vi.stubGlobal(
      "__ssrCookieGetter__",
      vi.fn(() => "access_token_v2=ok")
    )
    vi.stubGlobal(
      "__ssrFingerprintHeadersGetter__",
      vi.fn(() => undefined)
    )
    const { default: ssrApi } = await import("@/api/client")
    const seen: InternalAxiosRequestConfig[] = []
    ssrApi.defaults.adapter = async (config): Promise<AxiosResponse> => {
      seen.push(config)
      return {
        config,
        data: { ok: true },
        status: 200,
        statusText: "OK",
        headers: new AxiosHeaders(),
        request: {},
      }
    }

    await ssrApi.get("/news")

    const headers = AxiosHeaders.from(seen[0]!.headers)
    expect(headers.get("Cookie")).toBe("access_token_v2=ok")
  })

  it("preserves an existing User-Agent when SSR fingerprint omits userAgent", async () => {
    vi.stubGlobal(
      "__ssrCookieGetter__",
      vi.fn(() => undefined)
    )
    vi.stubGlobal(
      "__ssrFingerprintHeadersGetter__",
      vi.fn(() => ({ acceptLanguage: "en" }))
    )
    const { default: ssrApi } = await import("@/api/client")
    const seen: InternalAxiosRequestConfig[] = []
    ssrApi.defaults.adapter = async (config): Promise<AxiosResponse> => {
      seen.push(config)
      return {
        config,
        data: { ok: true },
        status: 200,
        statusText: "OK",
        headers: new AxiosHeaders(),
        request: {},
      }
    }

    await ssrApi.get("/news", { headers: { "User-Agent": "keep-me" } })

    const headers = AxiosHeaders.from(seen[0]!.headers)
    expect(headers.get("User-Agent")).toBe("keep-me")
    expect(headers.get("Accept-Language")).toBe("en")
  })
  it("preserves the request headers object when SSR metadata is absent", async () => {
    vi.doMock("@/api/interceptors/language", () => ({
      applyLanguageHeader: (config: InternalAxiosRequestConfig) => config,
    }))
    vi.stubGlobal(
      "__ssrCookieGetter__",
      vi.fn(() => undefined)
    )
    vi.stubGlobal(
      "__ssrFingerprintHeadersGetter__",
      vi.fn(() => undefined)
    )

    try {
      const { default: ssrApi } = await import("@/api/client")
      const requestHandler = (ssrApi.interceptors.request as any).handlers.find(
        (handler: { fulfilled?: unknown }) => typeof handler.fulfilled === "function"
      )?.fulfilled as (config: InternalAxiosRequestConfig) => Promise<InternalAxiosRequestConfig>
      const originalHeaders = { "X-Test-Header": "preserve" }
      const config = {
        method: "get",
        url: "/news",
        headers: originalHeaders,
      } as unknown as InternalAxiosRequestConfig

      const normalized = await requestHandler(config)

      expect(normalized.headers).toBe(originalHeaders)
    } finally {
      vi.doUnmock("@/api/interceptors/language")
    }
  })

  it.each([
    [undefined, undefined, false],
    ["", undefined, false],
    ["access_token_v2=token", undefined, true],
    [undefined, { userAgent: "Browser/1" }, true],
  ] as const)("detects SSR forwarding metadata (%j, %j)", (cookie, fingerprint, expected) => {
    // The predicate is intentionally exported as a pure contract so its
    // allocation guard cannot regress into an unconditional headers clone.
    return import("@/api/client").then(({ hasSsrForwardingHeaders }) => {
      expect(hasSsrForwardingHeaders(cookie, fingerprint)).toBe(expected)
    })
  })
})

describe("api/client — defensive request/response interceptor inputs", () => {
  beforeEach(() => {
    vi.resetModules()
    vi.stubEnv("VITE_API_RATE_LIMIT_PER_MINUTE", "100")
    vi.stubEnv("VITE_API_RATE_LIMIT_MAX_CONCURRENT", "10")
  })

  it("normalizes an unsafe request with missing URL, headers, and FormData content", async () => {
    const { default: client } = await import("@/api/client")
    const requestHandler = (client.interceptors.request as any).handlers.find(
      (handler: { fulfilled?: unknown }) => typeof handler.fulfilled === "function"
    )?.fulfilled as (config: InternalAxiosRequestConfig) => Promise<InternalAxiosRequestConfig>

    const config = {
      method: "post",
      url: undefined,
      headers: undefined,
      data: new FormData(),
    } as unknown as InternalAxiosRequestConfig & { __clientRateLimitAcquired?: boolean }

    const normalized = await requestHandler(config)
    const headers = AxiosHeaders.from(normalized.headers)
    expect(headers.get("Accept-Language")).toBeDefined()
    expect(headers.has("Content-Type")).toBe(false)

    const { releaseClientQueueSlot } = await import("@/api/interceptors/rateLimit")
    releaseClientQueueSlot(config as Parameters<typeof releaseClientQueueSlot>[0])
  })

  it("rejects a 401 response even when its request has no headers object", async () => {
    const { default: client } = await import("@/api/client")
    const responseHandler = (client.interceptors.response as any).handlers.find(
      (handler: { rejected?: unknown }) => typeof handler.rejected === "function"
    )?.rejected as (error: unknown) => Promise<unknown>
    const error = { response: { status: 401 }, config: { headers: undefined } }

    await expect(responseHandler(error)).rejects.toBe(error)
  })

  it("preserves the original rejection when axios provides no response or config", async () => {
    const { default: client } = await import("@/api/client")
    const responseHandler = (client.interceptors.response as any).handlers.find(
      (handler: { rejected?: unknown }) => typeof handler.rejected === "function"
    )?.rejected as (error: unknown) => Promise<unknown>
    const networkError = new Error("network unavailable")

    await expect(responseHandler(networkError)).rejects.toBe(networkError)
    await expect(responseHandler(undefined)).rejects.toBeUndefined()
  })

  it("evicts ETags only for HTTP errors while preserving redirects and 304 responses", async () => {
    const { default: client } = await import("@/api/client")
    const { etagCache } = await import("@/api/interceptors/etagCache")
    const responseHandler = (client.interceptors.response as any).handlers.find(
      (handler: { rejected?: unknown }) => typeof handler.rejected === "function"
    )?.rejected as (error: unknown) => Promise<unknown>
    const cacheKey = "events:status-boundary"
    const config = { headers: new AxiosHeaders(), etagCacheKey: cacheKey }

    for (const [status, tag] of [
      [399, '"etag-399"'],
      [304, '"etag-304"'],
    ] as const) {
      etagCache.set(cacheKey, tag)
      const error = { config, response: { status, headers: new AxiosHeaders() } }

      await expect(responseHandler(error)).rejects.toBe(error)
      expect(etagCache.get(cacheKey)).toBe(tag)
    }

    etagCache.set(cacheKey, '"etag-400"')
    const badRequest = { config, response: { status: 400, headers: new AxiosHeaders() } }

    await expect(responseHandler(badRequest)).rejects.toBe(badRequest)
    expect(etagCache.get(cacheKey)).toBeUndefined()
  })

  it("preserves a configured ETag when a network failure has no HTTP response", async () => {
    const { default: client } = await import("@/api/client")
    const { etagCache } = await import("@/api/interceptors/etagCache")
    const responseHandler = (client.interceptors.response as any).handlers.find(
      (handler: { rejected?: unknown }) => typeof handler.rejected === "function"
    )?.rejected as (error: unknown) => Promise<unknown>
    const cacheKey = "events:network-failure"
    const error = { config: { headers: new AxiosHeaders(), etagCacheKey: cacheKey } }
    etagCache.set(cacheKey, '"etag-network"')

    await expect(responseHandler(error)).rejects.toBe(error)
    expect(etagCache.get(cacheKey)).toBe('"etag-network"')
  })

  it("does not mutate the skip-unauthorized header on non-401 failures", async () => {
    const { default: client, SKIP_UNAUTHORIZED_HEADER } = await import("@/api/client")
    const responseHandler = (client.interceptors.response as any).handlers.find(
      (handler: { rejected?: unknown }) => typeof handler.rejected === "function"
    )?.rejected as (error: unknown) => Promise<unknown>
    const headers = { [SKIP_UNAUTHORIZED_HEADER]: "1" }
    const error = {
      config: { headers },
      response: { status: 500, headers: new AxiosHeaders() },
    }

    await expect(responseHandler(error)).rejects.toBe(error)
    expect(headers).toHaveProperty(SKIP_UNAUTHORIZED_HEADER, "1")
  })

  it("preserves a disabled empty skip-unauthorized marker on a 401", async () => {
    const { default: client, SKIP_UNAUTHORIZED_HEADER } = await import("@/api/client")
    const responseHandler = (client.interceptors.response as any).handlers.find(
      (handler: { rejected?: unknown }) => typeof handler.rejected === "function"
    )?.rejected as (error: unknown) => Promise<unknown>
    const headers = { [SKIP_UNAUTHORIZED_HEADER]: "" }
    const error = {
      config: { headers },
      response: { status: 401, headers: new AxiosHeaders() },
    }

    await expect(responseHandler(error)).rejects.toBe(error)
    expect(headers).toHaveProperty(SKIP_UNAUTHORIZED_HEADER, "")
  })

  it("accepts a successful axios response without request metadata", async () => {
    const { default: client } = await import("@/api/client")
    const { etagCache } = await import("@/api/interceptors/etagCache")
    const responseHandler = (client.interceptors.response as any).handlers.find(
      (handler: { fulfilled?: unknown }) => typeof handler.fulfilled === "function"
    )?.fulfilled as (response: unknown) => Promise<unknown>
    const response = {
      data: { ok: true },
      status: 200,
      statusText: "OK",
      headers: AxiosHeaders.from({ etag: '"unscoped"' }),
      config: undefined,
    }

    await expect(responseHandler(response)).resolves.toBe(response)
    expect(etagCache.get(undefined as never)).toBeUndefined()
  })

  it("uses the default backoff for a direct 429 response without headers", async () => {
    const { default: client } = await import("@/api/client")
    const { RATE_LIMIT_MAX_RETRY } = await import("@/api/interceptors/rateLimit")
    const responseHandler = (client.interceptors.response as any).handlers.find(
      (handler: { rejected?: unknown }) => typeof handler.rejected === "function"
    )?.rejected as (error: unknown) => Promise<unknown>
    const error = {
      response: { status: 429, headers: undefined },
      config: {
        headers: new AxiosHeaders(),
        __rateLimitRetryCount: RATE_LIMIT_MAX_RETRY,
      },
    }

    await expect(responseHandler(error)).rejects.toBe(error)
  })

  it("normalizes an API-prefixed URL even when the request base URL is absent", async () => {
    const { default: client } = await import("@/api/client")
    const requestHandler = (client.interceptors.request as any).handlers.find(
      (handler: { fulfilled?: unknown }) => typeof handler.fulfilled === "function"
    )?.fulfilled as (config: InternalAxiosRequestConfig) => Promise<InternalAxiosRequestConfig>
    const config = {
      method: "post",
      url: "/api/v1/users",
      baseURL: undefined,
      headers: new AxiosHeaders(),
      data: {},
    } as InternalAxiosRequestConfig

    await expect(requestHandler(config)).resolves.toBe(config)
    expect(config.url).toBe("/api/v1/users")
  })

  it("preserves JSON content type for non-FormData payloads", async () => {
    const { default: client } = await import("@/api/client")
    const requestHandler = (client.interceptors.request as any).handlers.find(
      (handler: { fulfilled?: unknown }) => typeof handler.fulfilled === "function"
    )?.fulfilled as (config: InternalAxiosRequestConfig) => Promise<InternalAxiosRequestConfig>
    const config = {
      method: "post",
      url: "/events",
      headers: AxiosHeaders.from({ "Content-Type": "application/json" }),
      data: { title: "event" },
    } as InternalAxiosRequestConfig

    await requestHandler(config)
    expect(AxiosHeaders.from(config.headers).get("Content-Type")).toBe("application/json")
  })

  it("uses an empty URL in the non-allowlisted bypass warning", async () => {
    const { default: client } = await import("@/api/client")
    const requestHandler = (client.interceptors.request as any).handlers.find(
      (handler: { fulfilled?: unknown }) => typeof handler.fulfilled === "function"
    )?.fulfilled as (config: InternalAxiosRequestConfig) => Promise<InternalAxiosRequestConfig>
    const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined)
    const config = {
      method: "post",
      url: undefined,
      headers: new AxiosHeaders(),
      skipRateLimitQueue: true,
    } as InternalAxiosRequestConfig & { skipRateLimitQueue: boolean }

    await requestHandler(config)

    expect(config.skipRateLimitQueue).toBe(false)
    expect(warning).toHaveBeenCalledWith(
      "[rateLimit] skipRateLimitQueue=true for non-allowlisted URL: "
    )
    warning.mockRestore()
  })
})
