import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { SERVICE_WORKER_MESSAGE_TYPES } from "../constants/serviceWorkerMessages"

const mocks = vi.hoisted(() => ({
  clientsClaim: vi.fn(),
  initApiCaching: vi.fn(),
  clearSessionCaches: vi.fn(),
  suspendSessionCaches: vi.fn(),
  purgeLegacyCaches: vi.fn(),
  setSessionHash: vi.fn(),
  log: vi.fn(),
  error: vi.fn(),
  initMediaCaching: vi.fn(),
  handleMediaRequest: vi.fn(),
  initOfflineQueue: vi.fn(),
  processOfflineQueues: vi.fn(),
  initPrecaching: vi.fn(),
  initPushHandlers: vi.fn(),
  storePendingNavigation: vi.fn(),
  readPendingNavigations: vi.fn(),
  storePendingReport: vi.fn(),
  readPendingReports: vi.fn(),
  storePendingMutation: vi.fn(),
  readPendingMutations: vi.fn(),
  processPendingNavigations: vi.fn(),
  processPendingReports: vi.fn(),
  processPendingMutations: vi.fn(),
  sanitizeReportPayload: vi.fn(),
}))

vi.mock("workbox-core", () => ({ clientsClaim: mocks.clientsClaim }))
vi.mock("../sw/api", () => ({
  initApiCaching: mocks.initApiCaching,
  clearSessionCaches: mocks.clearSessionCaches,
  suspendSessionCaches: mocks.suspendSessionCaches,
  purgeLegacyCaches: mocks.purgeLegacyCaches,
  setSessionHash: mocks.setSessionHash,
}))
vi.mock("../sw/logger", () => ({ log: mocks.log, error: mocks.error }))
vi.mock("../sw/media", () => ({
  initMediaCaching: mocks.initMediaCaching,
  handleMediaRequest: mocks.handleMediaRequest,
}))
vi.mock("../sw/offline", () => ({
  initOfflineQueue: mocks.initOfflineQueue,
  processOfflineQueues: mocks.processOfflineQueues,
  storePendingNavigation: mocks.storePendingNavigation,
  readPendingNavigations: mocks.readPendingNavigations,
  storePendingReport: mocks.storePendingReport,
  readPendingReports: mocks.readPendingReports,
  storePendingMutation: mocks.storePendingMutation,
  readPendingMutations: mocks.readPendingMutations,
  processPendingNavigations: mocks.processPendingNavigations,
  processPendingReports: mocks.processPendingReports,
  processPendingMutations: mocks.processPendingMutations,
  sanitizeReportPayload: mocks.sanitizeReportPayload,
}))
vi.mock("../sw/precaching", () => ({ initPrecaching: mocks.initPrecaching }))
vi.mock("../sw/push", () => ({ initPushHandlers: mocks.initPushHandlers }))

type Listener = (event: Record<string, unknown>) => void

type FakeScope = {
  addEventListener: ReturnType<typeof vi.fn>
  skipWaiting: ReturnType<typeof vi.fn>
  location: URL
  __SW_TESTING__?: unknown
}

const createScope = () => {
  const listeners = new Map<string, Listener>()
  const scope: FakeScope = {
    addEventListener: vi.fn((type: string, listener: Listener) => {
      listeners.set(type, listener)
    }),
    skipWaiting: vi.fn(),
    location: new URL("https://app.example/sw.js"),
  }
  return { scope, listeners }
}

let scope: FakeScope
let listeners: Map<string, Listener>

const loadServiceWorker = async () => {
  const module = await import("../sw")
  await vi.waitFor(() => expect(mocks.initPushHandlers).toHaveBeenCalled())
  return module
}

const message = (overrides: Record<string, unknown> = {}) => ({
  data: { type: "UNKNOWN" },
  source: { url: "https://app.example/" },
  origin: "https://app.example",
  waitUntil: vi.fn(),
  ...overrides,
})

beforeEach(() => {
  vi.resetModules()
  vi.unstubAllEnvs()
  vi.clearAllMocks()
  const created = createScope()
  scope = created.scope
  listeners = created.listeners
  vi.stubGlobal("self", scope)

  vi.stubEnv("MODE", "test")
  vi.stubEnv("DEV", false)
  mocks.initOfflineQueue.mockResolvedValue(undefined)
  mocks.processOfflineQueues.mockResolvedValue(undefined)
  mocks.clearSessionCaches.mockResolvedValue(undefined)
  mocks.purgeLegacyCaches.mockResolvedValue(undefined)
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe("service-worker entrypoint", () => {
  it("registers routes and push listeners before any asynchronous storage work", async () => {
    mocks.clearSessionCaches.mockReturnValue(new Promise(() => undefined))
    mocks.purgeLegacyCaches.mockReturnValue(new Promise(() => undefined))
    mocks.initOfflineQueue.mockReturnValue(new Promise(() => undefined))
    await import("../sw")
    expect(mocks.initApiCaching).toHaveBeenCalledOnce()
    expect(mocks.initMediaCaching).toHaveBeenCalledOnce()
    expect(mocks.initPushHandlers).toHaveBeenCalledOnce()
    expect(mocks.clearSessionCaches).not.toHaveBeenCalled()
    expect(listeners.has("message")).toBe(true)
    expect(listeners.has("sync")).toBe(true)
  })

  it("bootstraps modules and exposes the real queue protocol surface", async () => {
    const module = await loadServiceWorker()

    expect(mocks.clientsClaim).toHaveBeenCalledOnce()
    expect(scope.skipWaiting).not.toHaveBeenCalled()
    expect(mocks.initPrecaching).toHaveBeenCalledOnce()
    expect(mocks.initApiCaching).toHaveBeenCalledOnce()
    expect(mocks.initMediaCaching).toHaveBeenCalledOnce()
    expect(mocks.initOfflineQueue).toHaveBeenCalledOnce()
    expect(mocks.initPushHandlers).toHaveBeenCalledOnce()
    expect(mocks.processOfflineQueues).not.toHaveBeenCalled()
    expect(scope.__SW_TESTING__).toMatchObject({
      processAllQueues: mocks.processOfflineQueues,
      handleMediaRequest: mocks.handleMediaRequest,
    })
    expect(module.queueStores.storePendingMutation).toBe(mocks.storePendingMutation)
    expect(module.queueProcessors.processPendingMutations).toBe(mocks.processPendingMutations)
    expect(module.queueSanitizers.sanitizeReportPayload).toBe(mocks.sanitizeReportPayload)
  })

  it("runs initial synchronization and development logging outside test mode", async () => {
    vi.stubEnv("MODE", "production")
    vi.stubEnv("DEV", true)

    await loadServiceWorker()

    expect(mocks.processOfflineQueues).toHaveBeenCalledOnce()
    expect(mocks.log).toHaveBeenCalledWith("Bootstrap complete")
  })

  it("stays quiet about the finished bootstrap outside development", async () => {
    vi.stubEnv("MODE", "production")

    await loadServiceWorker()
    await vi.waitFor(() => expect(mocks.processOfflineQueues).toHaveBeenCalledOnce())

    expect(mocks.log).not.toHaveBeenCalled()
  })

  it("reports bootstrap failures without registering incomplete helpers", async () => {
    const failure = new Error("indexeddb unavailable")
    mocks.initOfflineQueue.mockRejectedValue(failure)

    await import("../sw")

    await vi.waitFor(() => expect(mocks.error).toHaveBeenCalledWith("SW bootstrap failed", failure))
    expect(scope.__SW_TESTING__).toBeUndefined()
  })

  it("rejects malformed and untraceable messages before dispatch", async () => {
    await loadServiceWorker()
    const listener = listeners.get("message")
    expect(listener).toBeTypeOf("function")

    listener?.(message({ data: null }))
    listener?.(message({ data: "SKIP_WAITING" }))
    listener?.(message({ source: null }))
    listener?.(message({ source: {} }))

    expect(scope.skipWaiting).not.toHaveBeenCalled()
    expect(mocks.setSessionHash).not.toHaveBeenCalled()
  })

  it("rejects missing and foreign origins and warns only in development", async () => {
    vi.stubEnv("DEV", true)
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined)
    await loadServiceWorker()
    const listener = listeners.get("message")

    listener?.(
      message({
        data: { type: SERVICE_WORKER_MESSAGE_TYPES.SKIP_WAITING },
        origin: "",
      })
    )
    listener?.(
      message({
        data: { type: SERVICE_WORKER_MESSAGE_TYPES.SKIP_WAITING },
        origin: "https://attacker.example",
      })
    )

    expect(warn).toHaveBeenCalledTimes(2)
    expect(warn).toHaveBeenCalledWith(
      "[SW] Rejected postMessage from foreign origin:",
      "https://attacker.example"
    )
  })

  it("silently rejects a foreign origin outside development", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined)
    await loadServiceWorker()

    listeners.get("message")?.(
      message({
        data: { type: SERVICE_WORKER_MESSAGE_TYPES.SKIP_WAITING },
        origin: "https://attacker.example",
      })
    )

    expect(warn).not.toHaveBeenCalled()
    expect(scope.skipWaiting).not.toHaveBeenCalled()
  })

  it("dispatches supported messages and validates session hashes", async () => {
    await loadServiceWorker()
    const listener = listeners.get("message")
    const waitUntil = vi.fn()

    listener?.(message({ data: { type: SERVICE_WORKER_MESSAGE_TYPES.SKIP_WAITING } }))
    listener?.(
      message({
        data: {
          type: SERVICE_WORKER_MESSAGE_TYPES.SET_API_SESSION_CACHE_KEY,
          sessionHash: 42,
        },
      })
    )
    listener?.(
      message({
        data: {
          type: SERVICE_WORKER_MESSAGE_TYPES.SET_API_SESSION_CACHE_KEY,
          sessionHash: "",
        },
      })
    )
    listener?.(
      message({
        data: {
          type: SERVICE_WORKER_MESSAGE_TYPES.SET_API_SESSION_CACHE_KEY,
          sessionHash: "x".repeat(129),
        },
      })
    )
    listener?.(
      message({
        data: {
          type: SERVICE_WORKER_MESSAGE_TYPES.SET_API_SESSION_CACHE_KEY,
          sessionHash: "session-a",
        },
      })
    )
    listener?.(message({ data: { type: SERVICE_WORKER_MESSAGE_TYPES.CLEAR_API_CACHE }, waitUntil }))
    listener?.(
      message({ data: { type: SERVICE_WORKER_MESSAGE_TYPES.SUSPEND_API_CACHE }, waitUntil })
    )
    listener?.(
      message({
        data: { type: SERVICE_WORKER_MESSAGE_TYPES.PROCESS_NOTIFICATION_CLICK_QUEUE },
        waitUntil,
      })
    )
    listener?.(
      message({
        data: { type: SERVICE_WORKER_MESSAGE_TYPES.PROCESS_OFFLINE_QUEUES },
        waitUntil,
      })
    )
    listener?.(message())

    expect(scope.skipWaiting).toHaveBeenCalledOnce()
    expect(mocks.setSessionHash).toHaveBeenCalledOnce()
    expect(mocks.setSessionHash).toHaveBeenCalledWith("session-a", undefined)
    expect(mocks.suspendSessionCaches).toHaveBeenCalledExactlyOnceWith()
    expect(waitUntil).toHaveBeenCalledTimes(4)
    expect(waitUntil).toHaveBeenCalledWith(expect.any(Promise))
  })

  it("accepts a session hash of exactly the longest allowed length", async () => {
    await loadServiceWorker()
    const hash = "h".repeat(128)

    listeners.get("message")?.(
      message({
        data: { type: SERVICE_WORKER_MESSAGE_TYPES.SET_API_SESSION_CACHE_KEY, sessionHash: hash },
      })
    )

    expect(mocks.setSessionHash).toHaveBeenCalledExactlyOnceWith(hash, undefined)
  })

  it("applies a session key whose scope is not text without a scope", async () => {
    await loadServiceWorker()

    listeners.get("message")?.(
      message({
        data: {
          type: SERVICE_WORKER_MESSAGE_TYPES.SET_API_SESSION_CACHE_KEY,
          sessionHash: "account-a",
          sessionScope: 42,
        },
      })
    )

    expect(mocks.setSessionHash).toHaveBeenCalledExactlyOnceWith("account-a", undefined)
  })

  it("acknowledges a valid session key only after applying it", async () => {
    await loadServiceWorker()
    const calls: string[] = []
    mocks.setSessionHash.mockImplementationOnce(() => calls.push("set"))
    const reply = vi.fn(() => calls.push("ack"))

    listeners.get("message")?.(
      message({
        data: {
          type: SERVICE_WORKER_MESSAGE_TYPES.SET_API_SESSION_CACHE_KEY,
          sessionHash: "account-a",
          sessionScope: "account-a:live-page-nonce",
        },
        ports: [{ postMessage: reply }],
      })
    )

    expect(mocks.setSessionHash).toHaveBeenCalledExactlyOnceWith(
      "account-a",
      "account-a:live-page-nonce"
    )
    expect(reply).toHaveBeenCalledExactlyOnceWith(true)
    expect(calls).toEqual(["set", "ack"])
    expect(mocks.clearSessionCaches).not.toHaveBeenCalled()
  })

  it("does not acknowledge rejected messages or cache clearing", async () => {
    await loadServiceWorker()
    const listener = listeners.get("message")
    const reply = vi.fn()
    const ports = [{ postMessage: reply }]
    const key = { type: SERVICE_WORKER_MESSAGE_TYPES.SET_API_SESSION_CACHE_KEY }

    for (const sessionHash of [42, "", " ", "x".repeat(129)]) {
      listener?.(message({ data: { ...key, sessionHash }, ports }))
    }
    listener?.(message({ data: { ...key, sessionHash: "account-a" }, origin: "", ports }))
    listener?.(
      message({
        data: { ...key, sessionHash: "account-a" },
        origin: "https://foreign.example",
        ports,
      })
    )
    listener?.(message({ data: { ...key, sessionHash: "account-a" }, source: null, ports }))
    listener?.(message({ data: { ...key, sessionHash: null }, ports }))
    listener?.(message({ data: { ...key }, ports }))
    listener?.(message({ data: { type: SERVICE_WORKER_MESSAGE_TYPES.CLEAR_API_CACHE }, ports }))

    expect(mocks.setSessionHash).not.toHaveBeenCalled()
    expect(mocks.clearSessionCaches).toHaveBeenCalledTimes(3)
    expect(reply).not.toHaveBeenCalled()
  })

  it("keeps an applied session key when acknowledgement delivery fails", async () => {
    await loadServiceWorker()
    const reply = vi.fn(() => {
      throw new Error("port closed")
    })

    expect(() =>
      listeners.get("message")?.(
        message({
          data: { type: SERVICE_WORKER_MESSAGE_TYPES.SET_API_SESSION_CACHE_KEY, sessionHash: "a" },
          ports: [{ postMessage: reply }],
        })
      )
    ).not.toThrow()
    expect(mocks.setSessionHash).toHaveBeenCalledExactlyOnceWith("a", undefined)
    expect(reply).toHaveBeenCalledExactlyOnceWith(true)
    expect(mocks.clearSessionCaches).not.toHaveBeenCalled()
  })

  it.each([null, undefined])(
    "clears the session when a trusted client sends a nullish hash: %s",
    async (sessionHash) => {
      await loadServiceWorker()
      const waitUntil = vi.fn()

      listeners.get("message")?.(
        message({
          data: { type: SERVICE_WORKER_MESSAGE_TYPES.SET_API_SESSION_CACHE_KEY, sessionHash },
          waitUntil,
        })
      )

      expect(mocks.clearSessionCaches).toHaveBeenCalledOnce()
      expect(waitUntil).toHaveBeenCalledExactlyOnceWith(
        mocks.clearSessionCaches.mock.results[0]?.value
      )
      expect(mocks.setSessionHash).not.toHaveBeenCalled()
    }
  )

  it("forwards the live client's session scope without replacing its identity", async () => {
    await loadServiceWorker()

    listeners.get("message")?.(
      message({
        data: {
          type: SERVICE_WORKER_MESSAGE_TYPES.SET_API_SESSION_CACHE_KEY,
          sessionHash: "account-a",
          sessionScope: "account-a:live-page-nonce",
        },
      })
    )

    expect(mocks.setSessionHash).toHaveBeenCalledExactlyOnceWith(
      "account-a",
      "account-a:live-page-nonce"
    )
    expect(mocks.clearSessionCaches).not.toHaveBeenCalled()
  })

  it.each([
    "news-interaction:sync",
    "navigation-sync",
    "sync-offline-mutations",
    "offline-mutations-sync",
  ])("processes the %s background-sync tag", async (tag) => {
    await loadServiceWorker()
    const waitUntil = vi.fn()

    listeners.get("sync")?.({ tag, waitUntil })

    expect(waitUntil).toHaveBeenCalledWith(expect.any(Promise))
  })

  it("ignores unrelated background-sync tags", async () => {
    await loadServiceWorker()
    const waitUntil = vi.fn()

    listeners.get("sync")?.({ tag: "unrelated", waitUntil })

    expect(waitUntil).not.toHaveBeenCalled()
  })
})
