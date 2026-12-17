import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { AxiosError, AxiosHeaders, isCancel } from "axios"
import type { AxiosResponse, InternalAxiosRequestConfig } from "axios"

import type { ApiRequestConfig } from "@/api/client"

type Client = (typeof import("@/api/client"))["default"]

const SESSION_GENERATION_KEY = "ecosystem.session.generation.v1"
const SESSION_CHANGED_CANCEL_MESSAGE = "Request canceled because the browser session changed"
const VALID_NEWS_ID = "11111111-2222-3333-4444-555555555555"

type DedupeMessage = { key: string; action: "add" | "delete" }

class RecordingBroadcastChannel {
  static instances: RecordingBroadcastChannel[] = []
  readonly messages: DedupeMessage[] = []

  constructor(readonly name: string) {
    RecordingBroadcastChannel.instances.push(this)
  }

  addEventListener() {}

  postMessage(message: DedupeMessage) {
    this.messages.push(message)
  }

  close() {}
}

class CustomSearchParams extends URLSearchParams {
  override toString() {
    return "custom:field=one"
  }
}

const clearTestCookies = () => {
  if (typeof document === "undefined") return
  document.cookie = "csrf_token=; Max-Age=0; path=/"
  document.cookie = "session_hint=; Max-Age=0; path=/"
}

const responseFor = (config: InternalAxiosRequestConfig): AxiosResponse => ({
  config,
  status: 200,
  statusText: "OK",
  headers: new AxiosHeaders(),
  data: { ok: true },
})

const markedCsrfRejection = (
  client: Client,
  config: InternalAxiosRequestConfig,
  options: {
    responseUrl?: string
    responseRedirected?: boolean
    responseRequestRedirected?: boolean
    requestRedirected?: boolean
    separateRequests?: boolean
  } = {}
) => {
  const responseURL = options.responseUrl ?? new URL(client.getUri(config), location.origin).href
  const responseRequest: { responseURL: string; redirected?: boolean } = {
    responseURL,
    ...(options.responseRequestRedirected !== undefined
      ? { redirected: options.responseRequestRedirected }
      : {}),
  }
  const errorRequest: { responseURL: string; redirected?: boolean } = options.separateRequests
    ? {
        responseURL,
        ...(options.requestRedirected !== undefined
          ? { redirected: options.requestRedirected }
          : {}),
      }
    : responseRequest
  const response: AxiosResponse & { redirected?: boolean } = {
    config,
    status: 403,
    statusText: "Forbidden",
    headers: AxiosHeaders.from({ "X-CSRF-Rejected": "1" }),
    data: { detail: "Forbidden" },
    request: responseRequest,
    ...(options.responseRedirected !== undefined ? { redirected: options.responseRedirected } : {}),
  }
  return new AxiosError("Forbidden", "ERR_BAD_REQUEST", config, errorRequest, response)
}

const make429 = (config: InternalAxiosRequestConfig, headers: Record<string, string> = {}) =>
  Object.assign(new Error("Too Many Requests"), {
    config,
    response: {
      status: 429,
      statusText: "Too Many Requests",
      headers: AxiosHeaders.from(headers),
      data: { detail: "slow down" },
      config,
    },
  })

const createStaleSessionClient = async () => {
  localStorage.setItem(
    SESSION_GENERATION_KEY,
    JSON.stringify({ nonce: "tab-a-generation", hash: "profile-a" })
  )
  const { default: client } = await import("@/api/client")
  localStorage.setItem(
    SESSION_GENERATION_KEY,
    JSON.stringify({ nonce: "tab-b-generation", hash: "profile-b" })
  )
  const adapter = vi.fn(async (config: InternalAxiosRequestConfig) => responseFor(config))
  client.defaults.adapter = adapter
  return { client, adapter }
}

beforeEach(() => {
  vi.resetModules()
  vi.stubEnv("MODE", "production")
  vi.stubEnv("VITE_LHCI", "false")
  localStorage.removeItem(SESSION_GENERATION_KEY)
  clearTestCookies()
  document.cookie = "csrf_token=valid-proof; path=/"
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  vi.useRealTimers()
  vi.restoreAllMocks()
  localStorage.removeItem(SESSION_GENERATION_KEY)
  clearTestCookies()
})

describe("api/client — session change cancellation", () => {
  it("reports the exact cancellation message when a stale tab dispatches an unrelated request", async () => {
    const { client, adapter } = await createStaleSessionClient()

    const error = await client.get("/news").catch((reason: unknown) => reason)

    expect(isCancel(error)).toBe(true)
    expect(error).toMatchObject({ message: SESSION_CHANGED_CANCEL_MESSAGE })
    expect(adapter).not.toHaveBeenCalled()
  })

  it("cancels a waiting bootstrap request when storage generation changes without local epoch invalidation", async () => {
    vi.useFakeTimers()
    localStorage.setItem(
      SESSION_GENERATION_KEY,
      JSON.stringify({ nonce: "tab-a-generation", hash: "profile-a" })
    )
    const { default: client } = await import("@/api/client")
    const { scheduleRateLimitWindow } = await import("@/api/interceptors/rateLimit")
    const adapter = vi.fn(async (config: InternalAxiosRequestConfig) => responseFor(config))
    client.defaults.adapter = adapter
    scheduleRateLimitWindow(1_000)

    const pending = client.get("/users/me").catch((reason: unknown) => reason)
    await vi.advanceTimersByTimeAsync(0)
    expect(adapter).not.toHaveBeenCalled()

    localStorage.setItem(
      SESSION_GENERATION_KEY,
      JSON.stringify({ nonce: "tab-b-generation", hash: "profile-b" })
    )
    await vi.advanceTimersByTimeAsync(1_000)

    const error = await pending
    expect(isCancel(error)).toBe(true)
    expect(error).toMatchObject({ message: SESSION_CHANGED_CANCEL_MESSAGE })
    expect(adapter).not.toHaveBeenCalled()
  })
})

describe("api/client — CSRF cookie bootstrap detection", () => {
  it("skips bootstrap fetch when csrf_token follows a preceding cookie separated by space", async () => {
    vi.spyOn(document, "cookie", "get").mockReturnValue("session_hint=1; csrf_token=valid-proof")
    const fetchSpy = vi.fn()
    vi.stubGlobal("fetch", fetchSpy)
    const { ensureCsrfCookie } = await import("@/api/client")

    await expect(ensureCsrfCookie()).resolves.toBeUndefined()
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it("skips bootstrap fetch when csrf_token immediately follows a semicolon without whitespace", async () => {
    vi.spyOn(document, "cookie", "get").mockReturnValue("session_hint=1;csrf_token=valid-proof")
    const fetchSpy = vi.fn()
    vi.stubGlobal("fetch", fetchSpy)
    const { ensureCsrfCookie } = await import("@/api/client")

    await expect(ensureCsrfCookie()).resolves.toBeUndefined()
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it("fetches a fresh cookie when csrf_token contains a trailing malformed percent escape", async () => {
    clearTestCookies()
    document.cookie = "csrf_token=a%; path=/"
    const fetchSpy = vi.fn(async () => new Response(null, { status: 204 }))
    vi.stubGlobal("fetch", fetchSpy)
    const { ensureCsrfCookie } = await import("@/api/client")

    await expect(ensureCsrfCookie()).resolves.toBeUndefined()
    expect(fetchSpy).toHaveBeenCalledOnce()
  })
})

describe("api/client — request transform guards for CSRF replay", () => {
  it("does not replay when a custom request transformer stringifies JSON", async () => {
    const fetchSpy = vi.fn()
    vi.stubGlobal("fetch", fetchSpy)
    const { default: client } = await import("@/api/client")
    let attempts = 0
    client.defaults.adapter = async (config) => {
      attempts += 1
      throw markedCsrfRejection(client, config)
    }

    await expect(
      client.post(
        "/api/v1/events",
        { ok: true },
        { transformRequest: [(value: unknown) => JSON.stringify(value)] }
      )
    ).rejects.toMatchObject({ response: { status: 403 } })
    expect(attempts).toBe(1)
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it("does not replay when transformRequest is explicitly emptied for a JSON string body", async () => {
    const fetchSpy = vi.fn()
    vi.stubGlobal("fetch", fetchSpy)
    const { default: client } = await import("@/api/client")
    let attempts = 0
    client.defaults.adapter = async (config) => {
      attempts += 1
      throw markedCsrfRejection(client, config)
    }

    await expect(
      client.post("/api/v1/events", '{"ok":true}', { transformRequest: [] })
    ).rejects.toMatchObject({ response: { status: 403 } })
    expect(attempts).toBe(1)
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it("does not replay when only the first element of a multi-step transformRequest matches defaults", async () => {
    const fetchSpy = vi.fn()
    vi.stubGlobal("fetch", fetchSpy)
    const { default: axios } = await import("axios")
    const originalTransformRequest = axios.defaults.transformRequest
    const defaultFn = Array.isArray(originalTransformRequest)
      ? originalTransformRequest[0]
      : originalTransformRequest
    if (!defaultFn) throw new Error("Axios has no default request transformer")

    try {
      axios.defaults.transformRequest = [defaultFn, (value: unknown) => value]
      const { default: client } = await import("@/api/client")
      let attempts = 0
      client.defaults.adapter = async (config) => {
        attempts += 1
        throw markedCsrfRejection(client, config)
      }

      await expect(
        client.post(
          "/api/v1/events",
          { ok: true },
          { transformRequest: [defaultFn, (value: unknown) => value] }
        )
      ).rejects.toMatchObject({ response: { status: 403 } })
      expect(attempts).toBe(1)
      expect(fetchSpy).not.toHaveBeenCalled()
    } finally {
      axios.defaults.transformRequest = originalTransformRequest
    }
  })
})

describe("api/client — CSRF replay payload and media-type rules", () => {
  it("does not replay multipart forms mixing string fields with a non-File Blob", async () => {
    const fetchSpy = vi.fn()
    vi.stubGlobal("fetch", fetchSpy)
    const { default: client } = await import("@/api/client")
    const form = new FormData()
    Object.defineProperty(form, "entries", {
      value: function* () {
        yield ["caption", "one"]
        yield ["attachment", new Blob(["one"])]
      },
    })
    let attempts = 0
    client.defaults.adapter = async (config) => {
      attempts += 1
      throw markedCsrfRejection(client, config)
    }

    await expect(client.post("/api/v1/upload", form)).rejects.toMatchObject({
      response: { status: 403 },
    })
    expect(attempts).toBe(1)
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it("replays a DELETE request with an explicit null body unchanged", async () => {
    const fetchSpy = vi.fn(async () => new Response(null, { status: 204 }))
    vi.stubGlobal("fetch", fetchSpy)
    const { default: client } = await import("@/api/client")
    const seenBodies: unknown[] = []
    client.defaults.adapter = async (config) => {
      seenBodies.push(config.data)
      if (seenBodies.length === 1) throw markedCsrfRejection(client, config)
      return responseFor(config)
    }

    await expect(
      client.delete("/api/v1/events/1", {
        data: null,
        headers: { "Content-Type": "text/plain" },
      })
    ).resolves.toMatchObject({ status: 200 })
    expect(seenBodies).toEqual([null, null])
    expect(fetchSpy).toHaveBeenCalledOnce()
  })

  it("trims whitespace around the JSON media type before parameter separator during replay", async () => {
    const fetchSpy = vi.fn(async () => new Response(null, { status: 204 }))
    vi.stubGlobal("fetch", fetchSpy)
    const { default: client } = await import("@/api/client")
    let attempts = 0
    client.defaults.adapter = async (config) => {
      attempts += 1
      if (attempts === 1) throw markedCsrfRejection(client, config)
      return responseFor(config)
    }

    await expect(
      client.post("/api/v1/events", '{"title":"one"}', {
        headers: { "Content-Type": "application/json ; charset=utf-8" },
      })
    ).resolves.toMatchObject({ status: 200 })
    expect(attempts).toBe(2)
    expect(fetchSpy).toHaveBeenCalledOnce()
  })

  it.each(["text/plain", "text/custom+json", "application/xml"])(
    "does not replay a valid JSON string sent as %s",
    async (contentType) => {
      const fetchSpy = vi.fn()
      vi.stubGlobal("fetch", fetchSpy)
      const { default: client } = await import("@/api/client")
      let attempts = 0
      client.defaults.adapter = async (config) => {
        attempts += 1
        throw markedCsrfRejection(client, config)
      }

      await expect(
        client.post("/api/v1/events", '{"title":"one"}', {
          headers: { "Content-Type": contentType },
        })
      ).rejects.toMatchObject({ response: { status: 403 } })
      expect(attempts).toBe(1)
      expect(fetchSpy).not.toHaveBeenCalled()
    }
  )
})

describe("api/client — trusted CSRF response verification", () => {
  it("does not refresh when url is absent even if baseURL matches the response URL", async () => {
    const fetchSpy = vi.fn()
    vi.stubGlobal("fetch", fetchSpy)
    const { default: client } = await import("@/api/client")
    let attempts = 0
    client.defaults.adapter = async (config) => {
      attempts += 1
      throw markedCsrfRejection(client, config, {
        responseUrl: `${location.origin}/api/v1/events`,
      })
    }

    await expect(
      client.request({
        method: "post",
        baseURL: "/api/v1/events",
        url: undefined,
        data: { title: "one" },
      })
    ).rejects.toMatchObject({ response: { status: 403 } })
    expect(attempts).toBe(1)
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it.each(["response.request", "request"] as const)(
    "refuses CSRF replay when only %s reports a redirect",
    async (redirectSource) => {
      const fetchSpy = vi.fn()
      vi.stubGlobal("fetch", fetchSpy)
      const { default: client } = await import("@/api/client")
      let attempts = 0
      client.defaults.adapter = async (config) => {
        attempts += 1
        throw markedCsrfRejection(client, config, {
          separateRequests: true,
          responseRedirected: false,
          responseRequestRedirected: redirectSource === "response.request",
          requestRedirected: redirectSource === "request",
        })
      }

      await expect(client.post("/api/v1/events", { title: "one" })).rejects.toMatchObject({
        response: { status: 403 },
      })
      expect(attempts).toBe(1)
      expect(fetchSpy).not.toHaveBeenCalled()
    }
  )

  it("allows CSRF replay when response and both request objects explicitly set redirected to false", async () => {
    const fetchSpy = vi.fn(async () => new Response(null, { status: 204 }))
    vi.stubGlobal("fetch", fetchSpy)
    const { default: client } = await import("@/api/client")
    let attempts = 0
    client.defaults.adapter = async (config) => {
      attempts += 1
      if (attempts === 1) {
        throw markedCsrfRejection(client, config, {
          separateRequests: true,
          responseRedirected: false,
          responseRequestRedirected: false,
          requestRedirected: false,
        })
      }
      return responseFor(config)
    }

    await expect(client.post("/api/v1/events", { title: "one" })).resolves.toMatchObject({
      status: 200,
    })
    expect(attempts).toBe(2)
    expect(fetchSpy).toHaveBeenCalledOnce()
  })

  it("does not allow CSRF replay for a DELETE request to the WebSocket ticket path", async () => {
    const fetchSpy = vi.fn()
    vi.stubGlobal("fetch", fetchSpy)
    const { default: client } = await import("@/api/client")
    let attempts = 0
    client.defaults.adapter = async (config) => {
      attempts += 1
      throw markedCsrfRejection(client, config)
    }

    await expect(client.delete("/ws/ticket", { baseURL: "" })).rejects.toMatchObject({
      response: { status: 403 },
    })
    expect(attempts).toBe(1)
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it.each(["user@", ":pw@", "user:pw@"])(
    "rejects CSRF replay when the request URL carries embedded userinfo (%s)",
    async (userinfo) => {
      const fetchSpy = vi.fn()
      vi.stubGlobal("fetch", fetchSpy)
      const { default: client } = await import("@/api/client")
      let attempts = 0
      client.defaults.adapter = async (config) => {
        attempts += 1
        throw markedCsrfRejection(client, config)
      }

      const { protocol, host } = window.location
      await expect(
        client.post(`${protocol}//${userinfo}${host}/api/v1/events`, '{"a":1}', {
          headers: { "Content-Type": "application/json" },
        })
      ).rejects.toMatchObject({ response: { status: 403 } })
      expect(attempts).toBe(1)
      expect(fetchSpy).not.toHaveBeenCalled()
    }
  )
})

describe("api/client — method replay, SSR preservation, dedupe broadcasts, and recovery guards", () => {
  it.each(["put", "patch", "delete"] as const)(
    "preserves the original FormData snapshot when replaying a %s request",
    async (method) => {
      const fetchSpy = vi.fn(async () => new Response(null, { status: 204 }))
      vi.stubGlobal("fetch", fetchSpy)
      const { default: client } = await import("@/api/client")
      const form = new FormData()
      form.append("caption", "original")
      const seenCaptions: Array<FormDataEntryValue | null> = []
      client.defaults.adapter = async (config) => {
        seenCaptions.push((config.data as FormData).get("caption"))
        if (seenCaptions.length === 1) {
          form.set("caption", "updated-after-dispatch")
          throw markedCsrfRejection(client, config)
        }
        return responseFor(config)
      }

      await expect(
        client.request({ method, url: "/api/v1/upload", data: form })
      ).resolves.toMatchObject({ status: 200 })
      expect(seenCaptions).toEqual(["original", "original"])
      expect(fetchSpy).toHaveBeenCalledOnce()
    }
  )

  it("does not replay a PUT login request carrying URL-encoded form data", async () => {
    const fetchSpy = vi.fn()
    vi.stubGlobal("fetch", fetchSpy)
    const { default: client } = await import("@/api/client")
    let attempts = 0
    client.defaults.adapter = async (config) => {
      attempts += 1
      throw markedCsrfRejection(client, config)
    }

    await expect(
      client.put("/api/v1/auth/login", new URLSearchParams({ field: "example-value" }), {
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
      })
    ).rejects.toMatchObject({ response: { status: 403 } })
    expect(attempts).toBe(1)
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it("preserves exact FormData references and URLSearchParams subclasses during SSR", async () => {
    vi.stubGlobal("window", undefined)
    vi.stubGlobal("document", undefined)
    const { default: ssrClient } = await import("@/api/client")
    const seenPayloads: unknown[] = []
    ssrClient.defaults.adapter = async (config) => {
      seenPayloads.push(config.data)
      return responseFor(config)
    }

    const form = new FormData()
    form.append("caption", "one")
    const params = new CustomSearchParams({ field: "one" })

    await expect(ssrClient.post("/api/v1/upload", form)).resolves.toMatchObject({ status: 200 })
    await expect(ssrClient.post("/api/v1/auth/login", params)).resolves.toMatchObject({
      status: 200,
    })

    expect(seenPayloads[0]).toBe(form)
    expect(seenPayloads[1]).toBe("custom:field=one")
  })

  it("does not bind browser session epochs to SSR requests using etagCacheKey", async () => {
    vi.stubGlobal("window", undefined)
    vi.stubGlobal("document", undefined)
    const { default: ssrClient } = await import("@/api/client")
    const { invalidateSessionEpoch } = await import("@/stores/sessionEpoch")
    ssrClient.defaults.adapter = async (config) => {
      invalidateSessionEpoch()
      return responseFor(config)
    }

    const requestConfig: ApiRequestConfig = { etagCacheKey: "ssr-epoch-check" }
    await expect(ssrClient.get("/news", requestConfig)).resolves.toMatchObject({ status: 200 })
  })

  it("broadcasts exactly one add and one delete event for a CSRF-recovered idempotency key", async () => {
    RecordingBroadcastChannel.instances = []
    vi.stubGlobal("BroadcastChannel", RecordingBroadcastChannel)
    const fetchSpy = vi.fn(async () => new Response(null, { status: 204 }))
    vi.stubGlobal("fetch", fetchSpy)
    const { default: client } = await import("@/api/client")
    let attempts = 0
    client.defaults.adapter = async (config) => {
      attempts += 1
      if (attempts === 1) throw markedCsrfRejection(client, config)
      return responseFor(config)
    }
    const key = "csrf-recovered-broadcast-key"

    await expect(
      client.post("/api/v1/events", { title: "one" }, { headers: { "Idempotency-Key": key } })
    ).resolves.toMatchObject({ status: 200 })

    expect(RecordingBroadcastChannel.instances).toHaveLength(1)
    expect(RecordingBroadcastChannel.instances[0]?.messages).toEqual([
      { key, action: "add" },
      { key, action: "delete" },
    ])
  })

  it("cancels before fetching a CSRF refresh when the session changes prior to recovery", async () => {
    const fetchSpy = vi.fn()
    vi.stubGlobal("fetch", fetchSpy)
    const { default: client } = await import("@/api/client")
    const { invalidateSessionEpoch } = await import("@/stores/sessionEpoch")
    let attempts = 0
    client.defaults.adapter = async (config) => {
      attempts += 1
      invalidateSessionEpoch()
      throw markedCsrfRejection(client, config)
    }

    const result = await client
      .post("/api/v1/events", { title: "one" })
      .catch((reason: unknown) => reason)

    expect(isCancel(result)).toBe(true)
    expect(result).toMatchObject({ message: SESSION_CHANGED_CANCEL_MESSAGE })
    expect(attempts).toBe(1)
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it("rejects with CanceledError rather than 403 when the session changes during a failed CSRF refresh", async () => {
    let finishRefresh!: (response: Response) => void
    const fetchSpy = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          finishRefresh = resolve
        })
    )
    vi.stubGlobal("fetch", fetchSpy)
    const { default: client } = await import("@/api/client")
    const { invalidateSessionEpoch } = await import("@/stores/sessionEpoch")
    let attempts = 0
    client.defaults.adapter = async (config) => {
      attempts += 1
      throw markedCsrfRejection(client, config)
    }

    const pending = client
      .post("/api/v1/events", { title: "one" })
      .catch((reason: unknown) => reason)
    await vi.waitFor(() => expect(fetchSpy).toHaveBeenCalledOnce())
    invalidateSessionEpoch()
    finishRefresh(new Response(null, { status: 503 }))

    const result = await pending
    expect(isCancel(result)).toBe(true)
    expect(result).toMatchObject({ message: SESSION_CHANGED_CANCEL_MESSAGE })
    expect(attempts).toBe(1)
  })

  it("rejects with Request aborted without calling fetch when aborted inside transformResponse", async () => {
    const fetchSpy = vi.fn()
    vi.stubGlobal("fetch", fetchSpy)
    const controller = new AbortController()
    const { default: client } = await import("@/api/client")
    let attempts = 0
    client.defaults.adapter = async (config) => {
      attempts += 1
      throw markedCsrfRejection(client, config)
    }

    const result = await client
      .post(
        "/api/v1/events",
        { title: "one" },
        {
          signal: controller.signal,
          transformResponse: [
            (data: unknown) => {
              controller.abort()
              return data
            },
          ],
        }
      )
      .catch((reason: unknown) => reason)

    expect(isCancel(result)).toBe(true)
    expect(result).toMatchObject({ message: "Request aborted" })
    expect(attempts).toBe(1)
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it("rejects with Request aborted when the caller aborts while CSRF refresh is pending", async () => {
    const controller = new AbortController()
    const fetchSpy = vi.fn(
      (_input: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () => reject(new DOMException("Aborted", "AbortError")),
            { once: true }
          )
        })
    )
    vi.stubGlobal("fetch", fetchSpy)
    const { default: client } = await import("@/api/client")
    let attempts = 0
    client.defaults.adapter = async (config) => {
      attempts += 1
      throw markedCsrfRejection(client, config)
    }

    const pending = client
      .post("/api/v1/events", { title: "one" }, { signal: controller.signal })
      .catch((reason: unknown) => reason)
    await vi.waitFor(() => expect(fetchSpy).toHaveBeenCalledOnce())
    controller.abort()

    const result = await pending
    expect(isCancel(result)).toBe(true)
    expect(result).toMatchObject({ message: "Request aborted" })
    expect(attempts).toBe(1)
  })
})

describe("api/client — rate-limit retry session fences", () => {
  it("cancels a 429 retry immediately before waiting when the session is already invalidated", async () => {
    vi.useFakeTimers()
    const { default: client } = await import("@/api/client")
    const { invalidateSessionEpoch } = await import("@/stores/sessionEpoch")
    const adapter = vi.fn(async (config: InternalAxiosRequestConfig): Promise<AxiosResponse> => {
      invalidateSessionEpoch()
      throw make429(config, { "retry-after": "30" })
    })
    client.defaults.adapter = adapter

    let settled = false
    const pending = client
      .get("/news")
      .catch((reason: unknown) => reason)
      .then((value) => {
        settled = true
        return value
      })

    try {
      await vi.advanceTimersByTimeAsync(0)
      expect(settled).toBe(true)

      const result = await pending
      expect(isCancel(result)).toBe(true)
      expect(result).toMatchObject({ message: SESSION_CHANGED_CANCEL_MESSAGE })
      expect(adapter).toHaveBeenCalledOnce()
    } finally {
      await vi.advanceTimersByTimeAsync(30_000)
      await pending
    }
  })

  it("cancels a stale 429 retry after the wait without clearing a newer in-flight idempotency key", async () => {
    vi.useFakeTimers()
    const { default: client } = await import("@/api/client")
    const { invalidateSessionEpoch } = await import("@/stores/sessionEpoch")
    const sharedKey = "shared-idem-key"
    const headers = { "Idempotency-Key": sharedKey }

    const adapter1 = vi.fn(async (config: InternalAxiosRequestConfig): Promise<AxiosResponse> => {
      throw make429(config, { "retry-after": "1" })
    })

    let resolveSecond!: (response: AxiosResponse) => void
    let secondConfig: InternalAxiosRequestConfig | undefined
    const adapter2 = vi.fn(
      (config: InternalAxiosRequestConfig) =>
        new Promise<AxiosResponse>((resolve) => {
          secondConfig = config
          resolveSecond = resolve
        })
    )
    const adapter3 = vi.fn(async (config: InternalAxiosRequestConfig) => responseFor(config))

    const request1 = client
      .post("/api/v1/items", { step: 1 }, { headers, adapter: adapter1 })
      .catch((reason: unknown) => reason)

    let request2: Promise<AxiosResponse> | undefined
    try {
      await vi.advanceTimersByTimeAsync(0)
      expect(adapter1).toHaveBeenCalledOnce()

      invalidateSessionEpoch()

      request2 = client.post("/api/v1/items", { step: 2 }, { headers, adapter: adapter2 })
      await vi.advanceTimersByTimeAsync(0)
      expect(adapter2).not.toHaveBeenCalled()

      await vi.advanceTimersByTimeAsync(1_000)
      expect(adapter2).toHaveBeenCalledOnce()

      const result1 = await request1
      expect(isCancel(result1)).toBe(true)
      expect(result1).toMatchObject({ message: SESSION_CHANGED_CANCEL_MESSAGE })

      const result3 = await client
        .post("/api/v1/items", { step: 3 }, { headers, adapter: adapter3 })
        .catch((reason: unknown) => reason)

      expect(isCancel(result3)).toBe(true)
      expect(result3).toMatchObject({
        message: "Duplicate mutation suppressed (client-side dedup)",
      })
      expect(adapter3).not.toHaveBeenCalled()
    } finally {
      if (secondConfig) {
        resolveSecond(responseFor(secondConfig))
        await request2
      }
      await vi.advanceTimersByTimeAsync(1_000)
      await request1
    }
  })
})

describe("api/client — stale-session canonical URL matching", () => {
  it("allows bootstrap GET /users/me when client.defaults.baseURL is undefined", async () => {
    const { client, adapter } = await createStaleSessionClient()
    const originalBaseURL = client.defaults.baseURL

    try {
      client.defaults.baseURL = undefined
      await expect(client.get("/users/me")).resolves.toMatchObject({ status: 200 })
      expect(adapter).toHaveBeenCalledOnce()
    } finally {
      client.defaults.baseURL = originalBaseURL
    }
  })

  it("treats a relative path containing a later scheme-like segment as relative during stale bootstrap", async () => {
    const { client, adapter } = await createStaleSessionClient()

    await expect(
      client.get("a/b://c/../../../../users/me", { baseURL: "/api/v1" })
    ).resolves.toMatchObject({ status: 200 })
    expect(adapter).toHaveBeenCalledOnce()
  })

  it("cancels an absolute bootstrap URL when the full-origin baseURL ends with /api/v1", async () => {
    const { client, adapter } = await createStaleSessionClient()

    const error = await client
      .get(`${window.location.origin}/api/v1/users/me`, {
        baseURL: `${window.location.origin}/api/v1`,
      })
      .catch((reason: unknown) => reason)

    expect(isCancel(error)).toBe(true)
    expect(adapter).not.toHaveBeenCalled()
  })

  it("cancels an absolute bootstrap URL when baseURL ends with multiple trailing slashes", async () => {
    const { client, adapter } = await createStaleSessionClient()

    const error = await client
      .get(`${window.location.origin}/api/v1/users/me`, { baseURL: "/api/v1//" })
      .catch((reason: unknown) => reason)

    expect(isCancel(error)).toBe(true)
    expect(adapter).not.toHaveBeenCalled()
  })

  it("allows relative users/me against a full-origin versioned baseURL", async () => {
    const { client, adapter } = await createStaleSessionClient()

    await expect(
      client.get("users/me", { baseURL: `${window.location.origin}/api/v1` })
    ).resolves.toMatchObject({ status: 200 })
    expect(adapter).toHaveBeenCalledOnce()
  })

  it("allows /users/me against a versioned baseURL with repeated trailing slashes", async () => {
    const { client, adapter } = await createStaleSessionClient()

    await expect(client.get("/users/me", { baseURL: "/api/v1//" })).resolves.toMatchObject({
      status: 200,
    })
    expect(adapter).toHaveBeenCalledOnce()
  })

  it.each([
    ["username-only authority", "://actor@"],
    ["credential-only authority", "://:example-value@"],
  ])("cancels stale bootstrap when baseURL includes a %s", async (_label, authority) => {
    const { client, adapter } = await createStaleSessionClient()
    const baseURL = `${window.location.origin.replace("://", authority)}/api/v1`

    const error = await client.get("/users/me", { baseURL }).catch((reason: unknown) => reason)

    expect(isCancel(error)).toBe(true)
    expect(adapter).not.toHaveBeenCalled()
  })
})

describe("api/client — anonymous public news transports", () => {
  it("rejects immediately with the caller reason when fetchAnonymousNewsPage receives a pre-aborted signal", async () => {
    const controller = new AbortController()
    const abortReason = new DOMException("Caller stopped request", "AbortError")
    controller.abort(abortReason)
    const fetchSpy = vi.fn(() =>
      Promise.resolve().then(() => new Response(JSON.stringify({ items: [] }), { status: 200 }))
    )
    vi.stubGlobal("fetch", fetchSpy)
    const { fetchAnonymousNewsPage } = await import("@/api/client")

    await expect(
      fetchAnonymousNewsPage({ language: "en", limit: 10, signal: controller.signal })
    ).rejects.toBe(abortReason)
  })

  it("aborts the internal request signal with the discard message on a non-OK response", async () => {
    let capturedSignal: AbortSignal | null | undefined
    const fetchSpy = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      capturedSignal = init?.signal
      return new Response(null, { status: 503 })
    })
    vi.stubGlobal("fetch", fetchSpy)
    const { fetchAnonymousNewsPage } = await import("@/api/client")

    await expect(fetchAnonymousNewsPage({ language: "en", limit: 10 })).resolves.toEqual({
      ok: false,
      status: 503,
    })
    expect(capturedSignal?.aborted).toBe(true)
    expect(capturedSignal?.reason).toBeInstanceOf(DOMException)
    expect(capturedSignal?.reason).toMatchObject({
      name: "AbortError",
      message: "Unsuccessful anonymous news response body discarded",
    })
  })

  it.each([
    ["prefixed", `prefix-${VALID_NEWS_ID}`],
    ["suffixed", `${VALID_NEWS_ID}-suffix`],
  ])("rejects a %s UUID in fetchAnonymousNewsDetail", async (_label, id) => {
    const fetchSpy = vi.fn()
    vi.stubGlobal("fetch", fetchSpy)
    const { fetchAnonymousNewsDetail } = await import("@/api/client")

    await expect(fetchAnonymousNewsDetail({ id, language: "en" })).rejects.toThrow(
      "Anonymous news detail requires a UUID"
    )
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it.each([1, 100])(
    "accepts boundary limit %i in fetchAnonymousNewsInteractions",
    async (limit) => {
      let calledUrl: RequestInfo | URL | undefined
      const fetchSpy = vi.fn(async (input: RequestInfo | URL) => {
        calledUrl = input
        return new Response(JSON.stringify({}), { status: 200 })
      })
      vi.stubGlobal("fetch", fetchSpy)
      const { fetchAnonymousNewsInteractions } = await import("@/api/client")

      const response = await fetchAnonymousNewsInteractions({
        id: VALID_NEWS_ID,
        language: "en",
        limit,
        offset: 0,
      })

      expect(response.status).toBe(200)
      expect(fetchSpy).toHaveBeenCalledOnce()
      expect(calledUrl).toBeInstanceOf(URL)
      if (!(calledUrl instanceof URL)) throw new Error("Expected request URL instance")
      expect(calledUrl.searchParams.get("limit")).toBe(String(limit))
    }
  )

  it("rejects the upper surrogate boundary cursor and missing pagination with exact error messages", async () => {
    const fetchSpy = vi.fn()
    vi.stubGlobal("fetch", fetchSpy)
    const { fetchAnonymousNewsInteractions, isValidAnonymousNewsCursor } =
      await import("@/api/client")
    const lowSurrogate = String.fromCharCode(0xdfff)

    expect(isValidAnonymousNewsCursor(lowSurrogate)).toBe(false)
    await expect(
      fetchAnonymousNewsInteractions({
        id: VALID_NEWS_ID,
        language: "en",
        limit: 10,
        cursor: lowSurrogate,
      })
    ).rejects.toThrow("Anonymous news interaction cursor is invalid")

    const missingPagination: Parameters<typeof fetchAnonymousNewsInteractions>[0] = {
      id: VALID_NEWS_ID,
      language: "en",
      limit: 10,
      offset: 0,
    }
    Reflect.deleteProperty(missingPagination, "offset")

    await expect(fetchAnonymousNewsInteractions(missingPagination)).rejects.toThrow(
      "Anonymous news interaction pagination is invalid"
    )
    expect(fetchSpy).not.toHaveBeenCalled()
  })
})
