import axios, {
  AxiosHeaders,
  type AxiosRequestConfig,
  type InternalAxiosRequestConfig,
} from "axios"
import { client as generatedClient } from "@/api/generated/client.gen"
import { resolveSsrBackendOrigin } from "./backendOrigin"
import { CSRF_REJECTED_HEADER, forceRefreshCsrfCookie } from "./csrfRecovery"
import {
  getBrowserSessionGeneration,
  getSessionEpoch,
  hasFailedBrowserSessionRotation,
  hasStaleBrowserSessionBinding,
} from "@/stores/sessionEpoch"
import { applyLanguageHeader } from "./interceptors/language"
import { updateTraceContext } from "./interceptors/traceContext"
import {
  applyEtagHeader,
  handleEtagResponse,
  etagCache,
  responseCache,
  registerSigningKeyAccessor,
} from "./interceptors/etagCache"

export { registerSigningKeyAccessor }
import {
  waitForClientQueueSlot,
  releaseClientQueueSlot,
  isRateLimited,
  waitForRateLimitWindow,
  waitForRetryAfter,
  scheduleRateLimitWindow,
  RATE_LIMIT_MAX_RETRY,
} from "./interceptors/rateLimit"

export const SKIP_UNAUTHORIZED_HEADER = "X-Client-Skip-Unauthorized"
const API_TIMEOUT_MS = 8000
/**
 * The timeout covers the whole request including the upload body. Chat
 * attachments reach 15 MiB each and the server may still be scanning a file
 * after the last byte, so a multipart request needs far longer than 8 s.
 */
const UPLOAD_TIMEOUT_MS = 120_000
const SESSION_CHANGED_CANCEL_MESSAGE = "Request canceled because the browser session changed"

/**
 * Endpoints that are allowed to bypass the client-side rate-limit queue.
 * Only add paths whose latency is directly user-visible during auth flows.
 * Any other endpoint with skipRateLimitQueue=true will be demoted to the queue.
 */
const RATE_LIMIT_SKIP_ALLOWLIST = new Set([
  "/auth/login",
  "/auth/mfa/step-up",
  "/auth/mfa/verify",
  "/auth/session/signing-key",
  "/users/me",
  "/auth/refresh",
  "/auth/token",
  // Public auth forms report a 429 and its Retry-After wait at once.
  "/auth/register",
  "/password/reset",
])

const devBase = ""
// Split SSR vs client base URL. SSR (Node, inside the deployment network) uses
// runtime BACKEND_ORIGIN with a build-time fallback. The browser uses a relative
// URL so requests flow through the edge gateway; internal service DNS is never
// exposed to clients.
const isSsrRuntime = typeof window === "undefined"
const prodBase = isSsrRuntime ? `${resolveSsrBackendOrigin()}/api/v1` : "/api/v1"

export type ApiRequestConfig<D = unknown> = AxiosRequestConfig<D> & {
  signal?: AbortSignal
  skipRateLimitQueue?: boolean
  /**
   * Marks work that no user action waits for (a fire-and-forget signal, an
   * automatic check whose result is optional). A 429 on such a request holds
   * back only that request: before each of its bounded retries it waits out
   * its own Retry-After and any active client-wide pause, and it never starts
   * the client-wide pause. Left unset, a 429 pauses every request, which is
   * right for anything a user does or waits for. Mark a request only at its
   * call site and only when nobody waits for its answer; when in doubt, leave
   * it unmarked. Unrelated to `skipRateLimitQueue`, whose allow-list is kept.
   */
  backgroundRequest?: boolean
  /**
   * Only for a `backgroundRequest`. By default it is retried after its own
   * Retry-After. `"never"` is for a request whose answer is stale once that
   * wait is over (a typing signal): the 429 then reaches the caller at once,
   * with its Retry-After header, and the caller decides when to ask again.
   * Ignored on any other request.
   */
  backgroundRetry?: "retry-after" | "never"
  __rateLimitRetryCount?: number
  __clientRateLimitAcquired?: boolean
  etagCacheKey?: string
  /** Internal owner captured before asynchronous request preflight. */
  __sessionIsCurrent?: () => boolean
}

export type TypedRequestOptions<_T extends string, _M extends string = "get"> = ApiRequestConfig

const captureRequestSession = (): (() => boolean) => {
  const epoch = getSessionEpoch()
  const generation = getBrowserSessionGeneration()
  return () => epoch === getSessionEpoch() && generation === getBrowserSessionGeneration()
}

const api = axios.create({
  baseURL: import.meta.env.DEV ? devBase : prodBase,
  withCredentials: true,
  timeout: API_TIMEOUT_MS,
  xsrfCookieName: "csrf_token",
  xsrfHeaderName: "X-CSRF-Token",
  headers: {
    Accept: "application/json",
    "Content-Type": "application/json",
    "X-Requested-With": "XMLHttpRequest",
  },
})

const resolveRequestUrl = (config: AxiosRequestConfig): URL => {
  const rawUrl = config.url ?? ""
  const rawBaseUrl = config.baseURL ?? ""
  const isAbsoluteUrl = rawUrl.includes("://") || (rawUrl.startsWith("//") && rawUrl[2] !== "/")
  const combinedUrl = isAbsoluteUrl
    ? rawUrl
    : rawBaseUrl.replace(/\/+$/u, "") + "/" + rawUrl.replace(/^\/+/u, "")
  return new URL(combinedUrl, window.location.origin)
}

export const resolveRequestPath = (config: AxiosRequestConfig): string =>
  resolveRequestUrl(config).pathname

type SsrFingerprintHeaders = {
  userAgent?: string
  acceptLanguage?: string
}

/** Return whether SSR forwarding has any incoming identity metadata to copy. */
export const hasSsrForwardingHeaders = (
  cookie: string | undefined,
  fingerprintHeaders: SsrFingerprintHeaders | undefined
): boolean => Boolean(cookie || fingerprintHeaders)

if (import.meta.env.VITE_LHCI === "true") {
  const networkAdapter = axios.getAdapter(api.defaults.adapter)
  const shouldUseE2ENetworkMocks = (config: AxiosRequestConfig) => {
    if (typeof window === "undefined") return false
    const e2eWindow = window as Window & {
      __E2E_NETWORK_API_MOCKS__?: boolean
    }
    if (e2eWindow.__E2E_NETWORK_API_MOCKS__ !== true) return false
    const path = resolveRequestPath(config)
    return path.startsWith("/api/v1/chats") || path === "/api/v1/users"
  }

  api.defaults.adapter = async (config) => {
    if (shouldUseE2ENetworkMocks(config)) {
      // The allowlist is path-based. Rebase the request onto the jsdom/browser
      // origin so even protocol-relative or absolute mock URLs cannot escape it.
      const resolvedUrl = resolveRequestUrl(config)
      return networkAdapter({
        ...config,
        baseURL: window.location.origin,
        url: resolvedUrl.pathname + resolvedUrl.search + resolvedUrl.hash,
      })
    }
    return {
      data: { items: [] }, // Provide a safe default object/array combo
      status: 200,
      statusText: "OK",
      headers: new AxiosHeaders(),
      config,
      request: {},
    }
  }
}

// Hook the generated client to our customized axios instance
generatedClient.setConfig({
  axios: api,
  // The generated singleton starts with baseURL="/". Keeping that value
  // makes its URL builder concatenate "/" + "/api/v1/..." into the
  // protocol-relative "//api/v1/...", which browsers interpret as host
  // "api". An empty override delegates base URL ownership to our configured
  // Axios instance; the interceptor below then normalizes the duplicated API
  // prefix while preserving a same-origin path.
  baseURL: "",
})

export const resetEtagCache = () => {
  etagCache.clear()
  responseCache.clear()
}

export const isAbortError = (error: unknown): boolean => {
  if (error instanceof DOMException) return error.name === "AbortError"
  if (error !== null && typeof error === "object" && "name" in error) {
    const { name } = error
    return name === "CanceledError" || name === "AbortError"
  }
  return false
}

// Extracted — was hardcoded as 2000 in three places.
const DEFAULT_RETRY_AFTER_MS = 2000

export const getRetryDelay = (headers: Record<string, unknown> | undefined): number => {
  if (!headers) return DEFAULT_RETRY_AFTER_MS
  const header = headers["retry-after"] ?? headers["Retry-After"]
  if (typeof header !== "string") return DEFAULT_RETRY_AFTER_MS
  const numeric = Number.parseFloat(header)
  return Number.isFinite(numeric) ? Math.max(0, numeric * 1000) : DEFAULT_RETRY_AFTER_MS
}

// The one HTTP-date form a server must generate (RFC 9110 section 5.6.7). V8's
// date parser skips words it does not know, so a looser match could turn a
// malformed header into an arbitrary past date and an immediate retry.
const HTTP_DATE_PATTERN =
  /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4} \d{2}:\d{2}:\d{2} GMT$/u

/** Milliseconds since the epoch for an HTTP-date, or NaN for anything else. */
const parseHttpDate = (value: unknown): number =>
  typeof value === "string" && HTTP_DATE_PATTERN.test(value) ? Date.parse(value) : Number.NaN

/**
 * Own delay of a background request after a 429. It reads Retry-After in both
 * forms HTTP allows: seconds (as `getRetryDelay`) or an HTTP-date, which counts
 * down to that moment. A date is measured against the server's own `Date`
 * header when the response has one, so a client clock that runs fast cannot cut
 * the wait short. A missing or unreadable header keeps the default delay.
 */
export const getBackgroundRetryDelay = (headers: Record<string, unknown> | undefined): number => {
  const retryAt = parseHttpDate(headers?.["retry-after"] ?? headers?.["Retry-After"])
  if (!Number.isFinite(retryAt)) return getRetryDelay(headers)
  const serverNow = parseHttpDate(headers?.["date"] ?? headers?.["Date"])
  return Math.max(0, retryAt - (Number.isFinite(serverNow) ? serverNow : Date.now()))
}

// Client-side mutation deduplication.
// TanStack Query deduplicates queries but not mutations.  If a user double-clicks
// before UI debounce fires, two identical POST requests go out.  The backend
// idempotency key handles this server-side, but the duplicate still wastes bandwidth.
// We suppress the duplicate on the client by tracking in-flight Idempotency-Keys.
const _inflightIdempotencyKeys = new Set<string>()
// Keys held by a CSRF recovery from its marked rejection until its replay (and
// any rate-limited retry of that replay) settles. Cross-tab dedupe deletes and
// ordinary 429 cleanup cannot release them.
const _csrfRecoveryKeys = new Set<string>()

type CsrfRecoveryConfig = InternalAxiosRequestConfig &
  ApiRequestConfig & {
    /** Set once the cookie was refreshed; the replay is the single retry. */
    __csrfRecoveryAttempted?: boolean
    /** The Idempotency-Key this request reserved in _csrfRecoveryKeys. */
    __csrfRecoveryKey?: string
    /** Rebuilds the exact multipart fields captured before the first dispatch. */
    __csrfFormSnapshot?: () => FormData
    /** The URL-encoded body came from a POST copied by the request interceptor. */
    __csrfLoginForm?: true
  }

const ownsCsrfRecoveryKey = (config: CsrfRecoveryConfig | undefined): string | undefined => {
  const key = config?.__csrfRecoveryKey
  return key && _csrfRecoveryKeys.has(key) ? key : undefined
}

const hasReadableCsrfCookie = (): boolean => {
  try {
    const value = /(?:^|;\s*)csrf_token=([^;]*)/u.exec(document.cookie)?.[1]
    return Boolean(value && decodeURIComponent(value))
  } catch {
    return false
  }
}

const hasDefaultRequestTransforms = (config: InternalAxiosRequestConfig): boolean => {
  const current = Array.isArray(config.transformRequest)
    ? config.transformRequest
    : [config.transformRequest]
  const standard = Array.isArray(axios.defaults.transformRequest)
    ? axios.defaults.transformRequest
    : [axios.defaults.transformRequest]
  return (
    current.length === standard.length && current.every((transform, i) => transform === standard[i])
  )
}

const snapshotFormData = (data: FormData): (() => FormData) | undefined => {
  if (typeof File === "undefined" || typeof data.entries !== "function") return
  const entries = Array.from(data.entries())
  if (entries.some(([, value]) => typeof value !== "string" && !(value instanceof File))) return
  return () => {
    const copy = new FormData()
    for (const [name, value] of entries) {
      if (typeof value === "string") copy.append(name, value)
      else copy.append(name, value, value.name)
    }
    return copy
  }
}

const csrfReplayBody = (config: CsrfRecoveryConfig): (() => unknown) | undefined => {
  if (!hasDefaultRequestTransforms(config)) return
  const body: unknown = config.data
  if (body === undefined || body === null) return () => body
  if (body instanceof FormData) return config.__csrfFormSnapshot
  if (typeof body !== "string") return
  const contentType = AxiosHeaders.from(config.headers).get("Content-Type")
  if (typeof contentType !== "string") return
  const separator = contentType.indexOf(";")
  const mediaType = (separator < 0 ? contentType : contentType.slice(0, separator))
    .trim()
    .toLowerCase()
  if (mediaType === "application/x-www-form-urlencoded") {
    const requestUrl = new URL(api.getUri(config), window.location.origin)
    if (
      config.__csrfLoginForm &&
      requestUrl.pathname === "/api/v1/auth/login" &&
      requestUrl.search === ""
    )
      return () => body
    return
  }
  if (
    mediaType !== "application/json" &&
    !(mediaType.startsWith("application/") && mediaType.endsWith("+json"))
  )
    return
  try {
    JSON.parse(body)
    return () => body
  } catch {
    return
  }
}

const isTrustedCsrfResponse = (config: CsrfRecoveryConfig, error: unknown): boolean => {
  if (isSsrRuntime || !config.url) return false
  const candidate = error as {
    request?: { responseURL?: unknown; redirected?: unknown }
    response?: { redirected?: unknown; request?: { responseURL?: unknown; redirected?: unknown } }
  }
  if (
    candidate.response?.redirected === true ||
    candidate.response?.request?.redirected === true ||
    candidate.request?.redirected === true
  )
    return false
  const responseUrl = candidate.response?.request?.responseURL ?? candidate.request?.responseURL
  if (typeof responseUrl !== "string" || responseUrl.length === 0) return false
  try {
    const requested = new URL(api.getUri(config), window.location.origin)
    const received = new URL(responseUrl)
    requested.hash = "" // Fragments are never sent in the HTTP request.
    return (
      requested.origin === window.location.origin &&
      (requested.pathname.startsWith("/api/v1/") ||
        (config.method === "post" && requested.pathname === "/ws/ticket" && !requested.search)) &&
      requested.href === received.href &&
      !requested.username &&
      !requested.password &&
      !received.username &&
      !received.password
    )
  } catch {
    return false
  }
}

// Synchronize in-flight idempotency keys across tabs via BroadcastChannel.
// Prevents duplicate mutations when two tabs submit the same form simultaneously.
// Server-side idempotency key is the authoritative check — this is defense-in-depth.
let _dedupeChannel: BroadcastChannel | null = null
export const createDedupeChannel = (): BroadcastChannel | null => {
  // Read the constructor from the browser window rather than the Node global.
  // Vitest/jsdom exposes Node's BroadcastChannel globally, and constructing it
  // during module evaluation leaves an open handle that can stall SSR/mutation
  // runners.  A missing browser constructor is a supported no-op fallback.
  try {
    const browserWindow = Object(globalThis.window)
    const Channel = Reflect.get(browserWindow, "BroadcastChannel") as typeof BroadcastChannel
    const channel = new Channel("ecosystem.idempotency.dedup")
    channel.addEventListener(
      "message",
      (e: MessageEvent<{ key: string; action: "add" | "delete" }>) => {
        if (e.data.action === "add") _inflightIdempotencyKeys.add(e.data.key)
        else _inflightIdempotencyKeys.delete(e.data.key)
      }
    )
    return channel
  } catch {
    // BroadcastChannel not available (SSR, old browsers, Web Workers).
    return null
  }
}

_dedupeChannel = createDedupeChannel()

// CSRF cookie auto-acquisition.
//
// Axios's built-in XSRF mechanism (xsrfCookieName + xsrfHeaderName above)
// reads the `csrf_token` cookie and sets `X-CSRF-Token` header on outgoing
// requests. If the cookie is MISSING (first-time visitor OR cookie expired
// per the backend's 30-min Max-Age) axios sends NO header, and the
// CSRFMiddleware (`app/core/csrf.py` + `middleware/setup.py:47-60`) rejects
// the request with 403 "Несоответствие CSRF-токена". Previously the
// frontend had no proactive CSRF acquisition — real users only succeeded
// because they had a `csrf_token` cookie persisted from a prior session.
// After 30+ min idle the cookie expires and login would fail with 403.
//
// Backend exposes GET `/api/v1/auth/csrf-cookie` which idempotently sets
// the cookie (no body, just `Set-Cookie: csrf_token=...; Max-Age=1800;`).
// This helper fetches that endpoint at most ONCE per page session — the
// singleton Promise dedupes concurrent unsafe requests so the helper
// makes one network call even when many POSTs fire simultaneously.
let _csrfBootstrapPromise: Promise<void> | null = null
// Exported for regression tests in
// frontend/src/api/__tests__/ensureCsrfCookie.test.ts. The interceptor
// uses this function directly (no API surface change for callers).
export const ensureCsrfCookie = (): Promise<void> => {
  // SSR guard — server has no document.cookie, and outgoing axios on the
  // Node runtime gets the Cookie header via globalThis.__ssrCookieGetter__
  // (the SSR caller already has the cookie chain from the incoming request).
  if (typeof document === "undefined") return Promise.resolve()
  // LHCI builds use a deterministic, side-effect-free Axios adapter and do
  // not have a backend service behind the preview server.  Do not bypass that
  // contract with a real browser `fetch` which can wait for the network
  // timeout on every audited route; production builds never set this flag.
  if (import.meta.env.VITE_LHCI === "true") return Promise.resolve()
  // Test env skip — vitest sets `import.meta.env.MODE === "test"` and tests
  // mount AuthContext.Provider with real auth (mocked). Hitting the CSRF
  // endpoint in tests would trip MSW unhandled-request warnings + risk
  // cross-test singleton pollution. Vite literal-substitutes `MODE` at
  // build time, so this branch tree-shakes from prod (verifiable via
  // `grep -l "MODE === \"test\"" dist/client/assets/*.js` returning empty).
  if (import.meta.env.MODE === "test") return Promise.resolve()
  if (hasReadableCsrfCookie()) return Promise.resolve()
  if (_csrfBootstrapPromise) return _csrfBootstrapPromise
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), API_TIMEOUT_MS)
  _csrfBootstrapPromise = (async () => {
    try {
      await fetch("/api/v1/auth/csrf-cookie", {
        method: "GET",
        credentials: "include",
        headers: { "X-Requested-With": "XMLHttpRequest" },
        signal: controller.signal,
      })
    } catch {
      // best-effort — backend will still 403 if cookie fails to set
    } finally {
      clearTimeout(timeout)
      _csrfBootstrapPromise = null
    }
  })()
  return _csrfBootstrapPromise
}

/** Timeout for the public News transport, which bypasses Axios. */
const ANONYMOUS_NEWS_TIMEOUT_MS = 8_000

export type AnonymousNewsPageResponse =
  { ok: false; status: number } | { ok: true; status: number; data: unknown }

/**
 * Fetch the public news list without ambient browser credentials.
 *
 * This deliberately uses native fetch rather than the shared Axios client:
 * the Axios instance includes cookies and carries auth-bound preflight state.
 * Keep the route fixed and same-origin so this escape hatch cannot become a
 * generic credentialless transport for personalized endpoints.
 */
export const fetchAnonymousNewsPage = ({
  language,
  limit,
  cursor,
  signal,
}: {
  language: string
  limit: number
  cursor?: string | null
  signal?: AbortSignal
}): Promise<AnonymousNewsPageResponse> => {
  if (typeof window === "undefined") {
    return Promise.reject(new Error("Anonymous news requests require a browser origin"))
  }

  const url = new URL("/api/v1/news", window.location.origin)
  url.searchParams.set("limit", String(limit))
  if (cursor != null) url.searchParams.set("cursor", cursor)

  return (async () => {
    const requestController = new AbortController()
    const abortFromCaller = () => requestController.abort(signal?.reason)
    let callerAbortListenerAttached = false
    if (signal?.aborted) {
      abortFromCaller()
    } else if (signal) {
      signal.addEventListener("abort", abortFromCaller, { once: true })
      callerAbortListenerAttached = true
    }

    let rejectAbortedRequest: ((reason?: unknown) => void) | undefined
    const abortedRequest = new Promise<never>((_resolve, reject) => {
      rejectAbortedRequest = reject
    })
    const rejectOnAbort = () => rejectAbortedRequest?.(requestController.signal.reason)
    requestController.signal.addEventListener("abort", rejectOnAbort, {
      once: true,
    })
    if (requestController.signal.aborted) rejectOnAbort()

    const timeoutId = setTimeout(() => {
      requestController.abort(new DOMException("Anonymous news request timed out", "TimeoutError"))
    }, ANONYMOUS_NEWS_TIMEOUT_MS)
    const cleanup = () => {
      clearTimeout(timeoutId)
      requestController.signal.removeEventListener("abort", rejectOnAbort)
      if (signal && callerAbortListenerAttached) {
        signal.removeEventListener("abort", abortFromCaller)
      }
    }
    const requestInit: RequestInit = {
      method: "GET",
      mode: "same-origin",
      credentials: "omit",
      cache: "no-store",
      headers: {
        Accept: "application/json",
        "Accept-Language": language,
      },
      signal: requestController.signal,
    }

    try {
      const response = await Promise.race([fetch(url, requestInit), abortedRequest])
      if (!response.ok) {
        requestController.abort(
          new DOMException("Unsuccessful anonymous news response body discarded", "AbortError")
        )
        return { ok: false, status: response.status }
      }

      const data = await Promise.race([response.json(), abortedRequest])
      return { ok: true, status: response.status, data }
    } finally {
      cleanup()
    }
  })()
}
const ANONYMOUS_RESOURCE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu

const anonymousApiUrl = (path: string): URL => {
  if (typeof window === "undefined") {
    throw new Error("Anonymous API requests require a browser origin")
  }
  return new URL(path, window.location.origin)
}

const fetchAnonymousGet = (url: URL, language: string, signal?: AbortSignal) =>
  fetch(url, {
    method: "GET",
    mode: "same-origin",
    credentials: "omit",
    cache: "no-store",
    headers: {
      Accept: "application/json",
      "Accept-Language": language,
    },
    signal,
  })

/** Fetch one public article without cookies or account-bound Axios state. */
export const fetchAnonymousNewsDetail = ({
  id,
  language,
  signal,
}: {
  id: string
  language: string
  signal?: AbortSignal
}): Promise<Response> => {
  if (!ANONYMOUS_RESOURCE_ID.test(id)) {
    return Promise.reject(new Error("Anonymous news detail requires a UUID"))
  }
  const path = `/api/v1/news/${encodeURIComponent(id)}`
  let url: URL
  try {
    url = anonymousApiUrl(path)
  } catch (error) {
    return Promise.reject(error)
  }
  return fetchAnonymousGet(url, language, signal)
}

type AnonymousNewsInteractionPagination =
  { offset: number; cursor?: never } | { offset?: never; cursor: string }

export const isValidAnonymousNewsCursor = (cursor: unknown): cursor is string => {
  if (typeof cursor !== "string" || cursor.length === 0) return false
  let length = 0
  for (const character of cursor) {
    length += 1
    const codePoint = character.codePointAt(0)!
    if (length > 128 || (codePoint >= 0xd800 && codePoint <= 0xdfff)) return false
  }
  return true
}

/** Fetch public article interactions while preserving the comment-page contract. */
export const fetchAnonymousNewsInteractions = ({
  id,
  language,
  limit,
  offset,
  cursor,
  signal,
}: {
  id: string
  language: string
  limit: number
  signal?: AbortSignal
} & AnonymousNewsInteractionPagination): Promise<Response> => {
  if (!ANONYMOUS_RESOURCE_ID.test(id)) {
    return Promise.reject(new Error("Anonymous news interactions require a UUID"))
  }
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
    return Promise.reject(new Error("Anonymous news interaction limit is invalid"))
  }
  if ((offset === undefined) === (cursor === undefined)) {
    return Promise.reject(new Error("Anonymous news interaction pagination is invalid"))
  }
  if (offset !== undefined && (!Number.isSafeInteger(offset) || offset < 0)) {
    return Promise.reject(new Error("Anonymous news interaction offset is invalid"))
  }
  if (cursor !== undefined && !isValidAnonymousNewsCursor(cursor)) {
    return Promise.reject(new Error("Anonymous news interaction cursor is invalid"))
  }
  const path = `/api/v1/news/${encodeURIComponent(id)}/interactions`
  let url: URL
  try {
    url = anonymousApiUrl(path)
  } catch (error) {
    return Promise.reject(error)
  }
  url.searchParams.set("limit", String(limit))
  if (cursor !== undefined) url.searchParams.set("cursor", cursor)
  else url.searchParams.set("offset", String(offset))
  return fetchAnonymousGet(url, language, signal)
}

/** Fetch the public schedule for one validated group UUID without cookies. */
export const fetchAnonymousGroupSchedule = ({
  groupId,
  language,
  signal,
}: {
  groupId: string
  language: string
  signal?: AbortSignal
}): Promise<Response> => {
  if (!ANONYMOUS_RESOURCE_ID.test(groupId)) {
    return Promise.reject(new Error("Anonymous schedule requests require a group UUID"))
  }
  const path = `/api/v1/schedule/${encodeURIComponent(groupId)}`
  let url: URL
  try {
    url = anonymousApiUrl(path)
  } catch (error) {
    return Promise.reject(error)
  }
  return fetchAnonymousGet(url, language, signal)
}

/** Fetch the public schedule-group directory without cookies or Axios state. */
export const fetchAnonymousScheduleGroups = ({
  language,
  signal,
}: {
  language: string
  signal?: AbortSignal
}): Promise<Response> => {
  const path = "/api/v1/groups"
  let url: URL
  try {
    url = anonymousApiUrl(path)
  } catch (error) {
    return Promise.reject(error)
  }
  return fetchAnonymousGet(url, language, signal)
}

/**
 * Split a request URL into its origin and path. Only an absolute URL parses
 * without a base; relative SDK paths (and a missing URL) throw and are kept
 * unchanged with an empty origin.
 */
const splitRequestUrl = (url: string | undefined): { origin: string; path?: string } => {
  try {
    // String(undefined) is "undefined", which never parses without a base.
    const parsed = new URL(String(url))
    return { origin: parsed.origin, path: parsed.pathname + parsed.search }
  } catch {
    return { origin: "", path: url }
  }
}

const SESSION_BOOTSTRAP_PATHS = new Set(["/users/me", "/auth/session/signing-key"])

const resolveSameOriginCanonicalPath = (config: InternalAxiosRequestConfig) => {
  if (typeof config.url !== "string") return null

  const rawUrl = config.url
  const rawBaseUrl = config.baseURL ?? api.defaults.baseURL ?? ""
  const isAbsoluteUrl = rawUrl.startsWith("//") || /^[a-z][a-z\d+.-]*:\/\//iu.test(rawUrl)
  const hasApiVersionBase = rawBaseUrl.replace(/\/+$/u, "").endsWith("/api/v1")
  const combinedUrl = isAbsoluteUrl
    ? rawUrl
    : rawBaseUrl.replace(/\/+$/u, "") + "/" + rawUrl.replace(/^\/+/, "")

  let parsed: URL
  try {
    parsed = new URL(combinedUrl, window.location.origin)
  } catch {
    return null
  }

  if (
    parsed.origin !== window.location.origin ||
    parsed.username.length > 0 ||
    parsed.password.length > 0 ||
    parsed.search.length > 0 ||
    parsed.hash.length > 0
  ) {
    return null
  }

  const path = parsed.pathname.startsWith("/api/v1/")
    ? parsed.pathname.slice("/api/v1".length)
    : parsed.pathname
  return { hasApiVersionBase, isAbsoluteUrl, path }
}

const isSessionBootstrapRequest = (config: InternalAxiosRequestConfig): boolean => {
  if (config.method?.toLowerCase() !== "get") return false

  const resolved = resolveSameOriginCanonicalPath(config)
  if (!resolved) return false

  if (
    resolved.isAbsoluteUrl &&
    resolved.hasApiVersionBase &&
    SESSION_BOOTSTRAP_PATHS.has(resolved.path)
  ) {
    return false
  }
  return SESSION_BOOTSTRAP_PATHS.has(resolved.path)
}

// The latch holds until the server confirms a new sign-in, so the sign-in's
// own challenge-bound steps, a new email code included, must still go out.
const FAILED_ROTATION_AUTH_RECOVERY_PATHS = new Set([
  "/auth/login",
  "/auth/mfa/verify",
  "/auth/mfa/email/resend",
])

const isFailedRotationAuthRecoveryRequest = (config: InternalAxiosRequestConfig): boolean => {
  if (!hasFailedBrowserSessionRotation() || config.method?.toLowerCase() !== "post") {
    return false
  }

  const resolved = resolveSameOriginCanonicalPath(config)
  return (
    resolved !== null &&
    !resolved.isAbsoluteUrl &&
    FAILED_ROTATION_AUTH_RECOVERY_PATHS.has(resolved.path)
  )
}

const assertCurrentRequestSession = (config: InternalAxiosRequestConfig): void => {
  if (
    !isSsrRuntime &&
    hasStaleBrowserSessionBinding() &&
    !isSessionBootstrapRequest(config) &&
    !isFailedRotationAuthRecoveryRequest(config)
  ) {
    throw new axios.CanceledError(SESSION_CHANGED_CANCEL_MESSAGE, config)
  }

  const ownsSession = (config as ApiRequestConfig).__sessionIsCurrent
  if (typeof ownsSession === "function" && !ownsSession()) {
    throw new axios.CanceledError(SESSION_CHANGED_CANCEL_MESSAGE, config)
  }
}

api.interceptors.request.use(async (config) => {
  const candidate = config as CsrfRecoveryConfig

  // Bind every browser request before its first asynchronous preflight. The
  // closure reads the shared generation so an old tab cannot dispatch with a
  // newer tab's browser-wide authentication cookie. Axios retries preserve it.
  if (!isSsrRuntime) {
    candidate.__sessionIsCurrent ??= captureRequestSession()
  }

  // Normalize doubled /api/v1 prefix.
  // The @hey-api/client-axios `buildUrl()` reads our axios instance's baseURL ("/api/v1")
  // and prepends it to the SDK URL (also "/api/v1/..."), producing "/api/v1/api/v1/...".
  // It then passes `baseURL: ""` to axios, so we detect the doubled prefix in the URL itself.
  const split = splitRequestUrl(config.url)
  let urlPath = split.path
  const urlOrigin = split.origin

  if (urlPath?.startsWith("/api/v1/api/v1/")) {
    urlPath = urlPath.slice("/api/v1".length)
    config.url = urlOrigin + urlPath
  } else if (urlPath?.startsWith("/api/v1/") && config.baseURL?.includes("/api/v1")) {
    urlPath = urlPath.slice("/api/v1".length)
    config.url = urlOrigin + urlPath
  }

  // A newly-started request from an old tab otherwise captures the remote
  // generation and can dispatch with that tab's browser-wide authentication
  // cookie. Keep only the two read-only requests required to identify and
  // establish the current profile. Missing generation without an unresolved
  // failed-rotation receipt retains live-network auth behavior.
  assertCurrentRequestSession(config)

  // Keep the sent multipart fields reproducible even if their caller later
  // changes the original FormData while the first request is in flight.
  if (
    !isSsrRuntime &&
    !candidate.__csrfRecoveryAttempted &&
    ["post", "put", "patch", "delete"].includes(config.method ?? "") &&
    config.data instanceof FormData &&
    hasDefaultRequestTransforms(config)
  ) {
    const snapshot = snapshotFormData(config.data)
    if (snapshot) {
      candidate.__csrfFormSnapshot = snapshot
      config.data = snapshot()
    }
  }
  if (
    !isSsrRuntime &&
    !candidate.__csrfRecoveryAttempted &&
    config.method === "post" &&
    config.data instanceof URLSearchParams &&
    hasDefaultRequestTransforms(config)
  ) {
    candidate.__csrfLoginForm = true
    config.data = new URLSearchParams(config.data)
  }

  // Mutation dedup: reject duplicate in-flight requests with the same Idempotency-Key.
  if (config.method && ["post", "put", "patch", "delete"].includes(config.method)) {
    const requestHeaders = AxiosHeaders.from(config.headers ?? {})
    const idempotencyKey = requestHeaders.get("Idempotency-Key") as string | undefined
    const ownsReservation = Boolean(
      idempotencyKey && ownsCsrfRecoveryKey(candidate) === idempotencyKey
    )
    if (
      idempotencyKey &&
      (_inflightIdempotencyKeys.has(idempotencyKey) || _csrfRecoveryKeys.has(idempotencyKey)) &&
      !ownsReservation
    ) {
      return Promise.reject(new axios.Cancel("Duplicate mutation suppressed (client-side dedup)"))
    }
    if (idempotencyKey && !ownsReservation) {
      _inflightIdempotencyKeys.add(idempotencyKey)
      _dedupeChannel?.postMessage({ key: idempotencyKey, action: "add" })
    }

    // Ensure CSRF cookie BEFORE unsafe-method request goes
    // out. Skip the /auth/csrf-cookie endpoint itself to avoid recursion
    // (it's a GET anyway, so this branch wouldn't fire — guard is defensive).
    // A CSRF replay already refreshed and read its cookie; it never bootstraps again.
    const urlForCsrf = config.url
    if (!candidate.__csrfRecoveryAttempted && !urlForCsrf?.includes("/auth/csrf-cookie")) {
      await ensureCsrfCookie()
    }
  }

  // Guard the bypass flag: only allowlisted URLs may skip the rate-limit queue.
  if (candidate.skipRateLimitQueue) {
    const url = candidate.url ?? ""
    if (!RATE_LIMIT_SKIP_ALLOWLIST.has(url)) {
      if (import.meta.env.DEV) {
        console.warn(`[rateLimit] skipRateLimitQueue=true for non-allowlisted URL: ${url}`)
      }
      candidate.skipRateLimitQueue = false
    }
  }

  // The queue is process-global. Applying it during SSR combines requests
  // from independent visitors and can delay the HTML response past its timeout.
  if (!isSsrRuntime && !candidate.skipRateLimitQueue) {
    await waitForClientQueueSlot(candidate)
  }

  if (!isSsrRuntime && isRateLimited()) {
    try {
      await waitForRateLimitWindow(config.signal as AbortSignal | undefined)
    } catch (error) {
      // A request-interceptor rejection has no response config for the response
      // interceptor to clean up. Release both the queue slot and any mutation
      // key registered before the wait so the same operation can be retried.
      releaseClientQueueSlot(candidate)
      _cleanupIdempotencyKey(candidate)
      throw error
    }
  }

  applyLanguageHeader(config)

  if (candidate.etagCacheKey) {
    applyEtagHeader(config, candidate.etagCacheKey)
  }

  // SSR cookie forwarding. On Node SSR runtime, the
  // `access_token_v2` HttpOnly cookie isn't auto-forwarded by axios
  // (`withCredentials: true` only applies in browsers). `frontend/src/server.ts`
  // stashes the raw incoming `Cookie` header in `requestCookieStorage` per-
  // request; we read it via the globalThis getter and set it on the outgoing
  // config. Browser path is provably unaffected: `typeof window === "undefined"`
  // is statically false in client bundles, so the branch dead-codes out of
  // browser tree-shake (Vite environments build keeps cookie-forwarding logic
  // in the server chunk only). NEVER log or surface the raw cookie value — it
  // contains the access_token_v2 HttpOnly cookie.
  if (typeof window === "undefined") {
    const cookie = globalThis.__ssrCookieGetter__?.()
    const fingerprintHeaders = globalThis.__ssrFingerprintHeadersGetter__?.()
    if (hasSsrForwardingHeaders(cookie, fingerprintHeaders)) {
      const headers = AxiosHeaders.from(config.headers)
      if (cookie) {
        headers.set("Cookie", cookie)
      }
      if (fingerprintHeaders?.userAgent) {
        headers.set("User-Agent", fingerprintHeaders.userAgent)
      }
      if (fingerprintHeaders?.acceptLanguage) {
        headers.set("Accept-Language", fingerprintHeaders.acceptLanguage)
      }
      config.headers = headers
    }
  }

  if (config.data instanceof FormData) {
    const headers = AxiosHeaders.from(config.headers)
    headers.delete("Content-Type")
    config.headers = headers
    // A caller that chose its own timeout keeps it.
    if (config.timeout === API_TIMEOUT_MS) config.timeout = UPLOAD_TIMEOUT_MS
  }

  assertCurrentRequestSession(config)

  return config
})

// Helper to clean up in-flight idempotency key tracking.
const _cleanupIdempotencyKey = (config: ApiRequestConfig | undefined) => {
  const recoveryKey = ownsCsrfRecoveryKey(config as CsrfRecoveryConfig | undefined)
  if (recoveryKey) _csrfRecoveryKeys.delete(recoveryKey)
  const headers = config?.headers
  const key =
    headers instanceof AxiosHeaders
      ? (headers.get("Idempotency-Key") as string | undefined)
      : undefined
  if (key) {
    _inflightIdempotencyKeys.delete(key)
    _dedupeChannel?.postMessage({ key, action: "delete" })
  }
}

api.interceptors.response.use(
  async (response) => {
    const config = response.config as (InternalAxiosRequestConfig & ApiRequestConfig) | undefined
    _cleanupIdempotencyKey(config)
    try {
      if (config?.etagCacheKey) {
        await handleEtagResponse(response, config.etagCacheKey, () =>
          assertCurrentRequestSession(config)
        )
      }
      updateTraceContext(response.headers as AxiosHeaders)
      return response
    } finally {
      // A stale-session cancellation or HMAC failure must also release the slot.
      releaseClientQueueSlot(config)
    }
  },
  async (error) => {
    const config = error?.config as CsrfRecoveryConfig | undefined
    const responseStatus = error?.response?.status
    releaseClientQueueSlot(config)

    if (error?.response?.headers) {
      updateTraceContext(error.response.headers as AxiosHeaders)
    }

    const markedCsrfFailure =
      responseStatus === 403 &&
      AxiosHeaders.from(error.response.headers).get(CSRF_REJECTED_HEADER) === "1"
    const mayRecover =
      markedCsrfFailure &&
      config &&
      !config.__csrfRecoveryAttempted &&
      ["post", "put", "patch", "delete"].some((method) => method === config.method) &&
      isTrustedCsrfResponse(config, error)
    const replay = mayRecover ? csrfReplayBody(config) : undefined
    if (config && replay) {
      const key = AxiosHeaders.from(config.headers).get("Idempotency-Key")
      if (typeof key === "string" && key) {
        _csrfRecoveryKeys.add(key)
        config.__csrfRecoveryKey = key
      }
      try {
        assertCurrentRequestSession(config)
        // An aborted signal refreshes nothing; the check below rejects the request.
        const refreshed = await forceRefreshCsrfCookie(config.signal as AbortSignal | undefined)
        assertCurrentRequestSession(config)
        if (config.signal?.aborted) throw new axios.CanceledError("Request aborted", config)
        if (!refreshed || !hasReadableCsrfCookie()) return Promise.reject(error)
        config.__csrfRecoveryAttempted = true
        config.data = replay()
        // The first dispatch already ran Axios' default serializer. Preserve
        // exactly those bytes or the captured multipart fields on replay.
        config.transformRequest = [(data: unknown) => data]
        return await api.request(config)
      } finally {
        if (ownsCsrfRecoveryKey(config)) _cleanupIdempotencyKey(config)
      }
    }

    // Only an explicit, strictly true mark makes a request background; any
    // other value keeps the client-wide pause every request got before.
    const background = config?.backgroundRequest === true
    const retryCount = config?.__rateLimitRetryCount ?? 0
    const willRetryRateLimitedRequest =
      responseStatus === 429 &&
      config !== undefined &&
      !config.skipRateLimitQueue &&
      !(background && config.backgroundRetry === "never") &&
      retryCount < RATE_LIMIT_MAX_RETRY &&
      !config.signal?.aborted &&
      !isAbortError(error)

    // Ordinary 429s retain their existing cleanup semantics. A CSRF recovery
    // owns its reservation until its nested rate-limit retries also settle.
    const retainedCsrfReservation =
      Boolean(ownsCsrfRecoveryKey(config)) && willRetryRateLimitedRequest
    if (!retainedCsrfReservation) _cleanupIdempotencyKey(config)

    if (config?.etagCacheKey && responseStatus >= 400 && !willRetryRateLimitedRequest) {
      etagCache.delete(config.etagCacheKey)
    }

    if (responseStatus === 429 && config && !config.skipRateLimitQueue) {
      const delay = background
        ? getBackgroundRetryDelay(error.response.headers)
        : getRetryDelay(error.response.headers)
      // A 429 on something a user does pauses the whole client. A background
      // request never starts that pause: it only waits for its own Retry-After.
      if (!background) scheduleRateLimitWindow(delay)

      if (willRetryRateLimitedRequest) {
        config.__rateLimitRetryCount = retryCount + 1
        // Do not keep a stale tab in the shared retry wait, and check again
        // after the asynchronous window before Axios can attach current cookies.
        assertCurrentRequestSession(config)
        // A background request is not held by its own pause, so it waits its
        // Retry-After here; the shared window below then adds any pause that
        // someone else's 429 started in the meantime.
        if (background) await waitForRetryAfter(delay, config.signal)
        // Propagate AbortSignal so navigation cancels the wait.
        await waitForRateLimitWindow(config.signal)
        assertCurrentRequestSession(config)
        return api.request(config)
      }
    }

    if (responseStatus === 401) {
      const headers = (config?.headers ?? {}) as Record<string, unknown>
      if (headers[SKIP_UNAUTHORIZED_HEADER]) {
        delete headers[SKIP_UNAUTHORIZED_HEADER]
        return Promise.reject(error)
      }
      // Removed legacy `window.dispatchEvent` workaround.
      // 401s are now handled via declarative error boundaries and React Query conventions.
    }
    return Promise.reject(error)
  }
)

export default api
