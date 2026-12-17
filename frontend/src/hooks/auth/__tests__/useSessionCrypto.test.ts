import { act, cleanup, renderHook } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import api from "@/api/client"
import { SERVICE_WORKER_MESSAGE_TYPES as MESSAGES } from "@/constants/serviceWorkerMessages"
import { useSessionCrypto } from "@/hooks/auth/useSessionCrypto"
import {
  acceptBrowserSessionGeneration,
  getBrowserSessionGeneration,
  hasFailedBrowserSessionRotation,
  rotateBrowserSession,
  subscribeSessionIdentity,
} from "@/stores/sessionEpoch"
import { cryptoWorker } from "@/utils/cryptoWorker"

const GENERATION_KEY = "ecosystem.session.generation.v1"
const OriginalMessageChannel = globalThis.MessageChannel

type Deferred<T> = {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (reason?: unknown) => void
}

type KeyResponse = {
  data: {
    signing_key: string
  }
}

type PostedMessageCall = {
  message: unknown
  transfer: MessagePort[] | undefined
  argCount: number
}

type ReadyRegistration = {
  active: MessagePort | null
}

const createDeferred = <T>(): Deferred<T> => {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null

const isMessagePort = (value: unknown): value is MessagePort =>
  isRecord(value) && typeof value.postMessage === "function" && typeof value.close === "function"

const getMessageType = (message: unknown): unknown => (isRecord(message) ? message.type : undefined)

const getSessionHash = (message: unknown): unknown =>
  isRecord(message) ? message.sessionHash : undefined

class WorkerContainer extends EventTarget {
  controller: MessagePort | null
  ready?: Promise<ReadyRegistration>

  constructor(controller: MessagePort | null, ready?: Promise<ReadyRegistration>) {
    super()
    this.controller = controller
    this.ready = ready
  }
}

const openChannels: MessageChannel[] = []

const createWorkerStub = (
  onPost?: (message: unknown, transfer: MessagePort[] | undefined, call: PostedMessageCall) => void
) => {
  const channel = new OriginalMessageChannel()
  openChannels.push(channel)
  const worker = channel.port1
  const calls: PostedMessageCall[] = []
  vi.spyOn(worker, "postMessage").mockImplementation((...args: unknown[]) => {
    const [message, second] = args
    const transfer = Array.isArray(second) ? second.filter(isMessagePort) : undefined
    const call: PostedMessageCall = {
      message,
      transfer,
      argCount: args.length,
    }
    calls.push(call)
    onPost?.(message, transfer, call)
  })
  return {
    worker,
    calls,
    setCalls: () =>
      calls.filter((call) => getMessageType(call.message) === MESSAGES.SET_API_SESSION_CACHE_KEY),
    clearCalls: () => {
      calls.length = 0
    },
  }
}

const createReplyPort = () => {
  const channel = new OriginalMessageChannel()
  openChannels.push(channel)
  const port = channel.port1
  const spy = vi.spyOn(port, "postMessage").mockImplementation(() => {})
  return { port, spy }
}

const requestScope = (
  targetContainer: EventTarget,
  source: MessagePort,
  data: unknown = { type: MESSAGES.REQUEST_API_SESSION_CACHE_KEY }
) => {
  const reply = createReplyPort()
  const event = new MessageEvent("message", { data })
  Object.defineProperty(event, "source", { value: source, configurable: true })
  Object.defineProperty(event, "ports", { value: [reply.port], configurable: true })
  targetContainer.dispatchEvent(event)
  return reply
}

const installServiceWorker = (value: unknown) => {
  Object.defineProperty(navigator, "serviceWorker", {
    configurable: true,
    value,
  })
}

const resetBrowserSessionState = () => {
  rotateBrowserSession()
  localStorage.clear()
  acceptBrowserSessionGeneration()
}

let originalServiceWorker: PropertyDescriptor | undefined
let container: WorkerContainer
let ctrl1: ReturnType<typeof createWorkerStub>

beforeEach(() => {
  originalServiceWorker = Object.getOwnPropertyDescriptor(navigator, "serviceWorker")
  resetBrowserSessionState()
  ctrl1 = createWorkerStub()
  container = new WorkerContainer(ctrl1.worker)
  installServiceWorker(container)
  vi.spyOn(api, "get").mockResolvedValue({ data: { signing_key: "fetched-key" } })
  vi.mocked(cryptoWorker.pbkdf2)
    .mockReset()
    .mockImplementation(async ({ value }) => `hash-${value}`)
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  vi.useRealTimers()
  while (openChannels.length > 0) {
    const channel = openChannels.pop()
    channel?.port1.close()
    channel?.port2.close()
  }
  if (originalServiceWorker) {
    Object.defineProperty(navigator, "serviceWorker", originalServiceWorker)
  } else {
    Reflect.deleteProperty(navigator, "serviceWorker")
  }
  resetBrowserSessionState()
  expect(hasFailedBrowserSessionRotation()).toBe(false)
  vi.mocked(cryptoWorker.pbkdf2).mockReset().mockResolvedValue("mock_pbkdf2")
})

describe("useSessionCrypto service worker readiness and cache synchronization", () => {
  it("closes both acknowledgement ports once, cancels the deadline timer, and keeps repeated finish idempotent", async () => {
    vi.useFakeTimers()
    rotateBrowserSession()

    const trackedChannels: Array<{
      port1Close: ReturnType<typeof vi.spyOn>
      port2Close: ReturnType<typeof vi.spyOn>
    }> = []

    class TrackedMessageChannel {
      port1: MessagePort
      port2: MessagePort

      constructor() {
        const channel = new OriginalMessageChannel()
        openChannels.push(channel)
        this.port1 = channel.port1
        this.port2 = channel.port2
        trackedChannels.push({
          port1Close: vi.spyOn(channel.port1, "close"),
          port2Close: vi.spyOn(channel.port2, "close"),
        })
      }
    }

    vi.stubGlobal("MessageChannel", TrackedMessageChannel)

    let ackPort: MessagePort | undefined
    const setPosted = createDeferred<void>()
    ctrl1 = createWorkerStub((message, transfer) => {
      if (getMessageType(message) === MESSAGES.SET_API_SESSION_CACHE_KEY && transfer?.[0]) {
        ackPort = transfer[0]
        setPosted.resolve()
      }
    })
    container = new WorkerContainer(ctrl1.worker)
    installServiceWorker(container)

    const { result } = renderHook(() => useSessionCrypto())

    let firstFetch!: Promise<string | null>
    await act(async () => {
      firstFetch = result.current.ensureSessionSigningKey()
      await setPosted.promise
    })

    expect(ackPort).toBeDefined()
    expect(vi.getTimerCount()).toBe(1)

    await act(async () => {
      ackPort!.postMessage(true)
      expect(await firstFetch).toBe("fetched-key")
    })

    expect(vi.getTimerCount()).toBe(0)
    expect(trackedChannels[0]?.port1Close).toHaveBeenCalledTimes(1)
    expect(trackedChannels[0]?.port2Close).toHaveBeenCalledTimes(1)

    await act(() => result.current.updateSessionSigningKey(null))

    const stalledFetch = createDeferred<KeyResponse>()
    vi.mocked(api.get).mockReturnValueOnce(stalledFetch.promise)

    let secondFetch!: Promise<string | null>
    act(() => {
      secondFetch = result.current.ensureSessionSigningKey()
    })

    const reply = requestScope(container, ctrl1.worker)
    expect(trackedChannels).toHaveLength(2)

    await act(() => vi.advanceTimersByTimeAsync(1000))
    expect(reply.spy).toHaveBeenCalledExactlyOnceWith({ sessionHash: null, sessionScope: null })

    await act(() => result.current.updateSessionSigningKey(null))

    expect(trackedChannels[1]?.port1Close).toHaveBeenCalledTimes(1)
    expect(trackedChannels[1]?.port2Close).toHaveBeenCalledTimes(1)

    await act(async () => {
      stalledFetch.resolve({ data: { signing_key: "late-key" } })
      expect(await secondFetch).toBeNull()
    })
  })

  it("answers a waiting worker fail-closed if navigator.serviceWorker disappears before SET delivery", async () => {
    rotateBrowserSession()
    const hashDeferred = createDeferred<string>()
    const hashStarted = createDeferred<void>()
    vi.mocked(cryptoWorker.pbkdf2).mockImplementationOnce(() => {
      hashStarted.resolve()
      return hashDeferred.promise
    })

    const { result } = renderHook(() => useSessionCrypto())
    let pending!: Promise<string | null>
    await act(async () => {
      pending = result.current.ensureSessionSigningKey()
      await hashStarted.promise
    })

    const reply = requestScope(container, ctrl1.worker)
    installServiceWorker(undefined)

    await act(async () => {
      hashDeferred.resolve("hash-fetched-key")
      expect(await pending).toBe("fetched-key")
    })

    expect(reply.spy).toHaveBeenCalledExactlyOnceWith({ sessionHash: null, sessionScope: null })
  })

  it("answers a waiting worker fail-closed when container.ready resolves without an active worker", async () => {
    rotateBrowserSession()
    const hashDeferred = createDeferred<string>()
    const hashStarted = createDeferred<void>()
    vi.mocked(cryptoWorker.pbkdf2).mockImplementationOnce(() => {
      hashStarted.resolve()
      return hashDeferred.promise
    })

    const readyDeferred = createDeferred<ReadyRegistration>()
    const readyAccessed = createDeferred<void>()
    const readyContainer = new WorkerContainer(ctrl1.worker)
    Object.defineProperty(readyContainer, "ready", {
      configurable: true,
      get: () => {
        readyAccessed.resolve()
        return readyDeferred.promise
      },
    })
    container = readyContainer
    installServiceWorker(container)

    const { result } = renderHook(() => useSessionCrypto())
    let pending!: Promise<string | null>
    await act(async () => {
      pending = result.current.ensureSessionSigningKey()
      await hashStarted.promise
    })

    const reply = requestScope(container, ctrl1.worker)
    container.controller = null

    await act(async () => {
      hashDeferred.resolve("hash-fetched-key")
      await readyAccessed.promise
    })

    container.controller = ctrl1.worker
    await act(async () => {
      readyDeferred.resolve({ active: null })
      expect(await pending).toBe("fetched-key")
    })

    expect(reply.spy).toHaveBeenCalledExactlyOnceWith({ sessionHash: null, sessionScope: null })
  })

  it("answers fail-closed and omits the transfer port when ready.active differs from the controller", async () => {
    rotateBrowserSession()
    const hashDeferred = createDeferred<string>()
    const hashStarted = createDeferred<void>()
    vi.mocked(cryptoWorker.pbkdf2).mockImplementationOnce(() => {
      hashStarted.resolve()
      return hashDeferred.promise
    })

    const otherWorker = createWorkerStub((_message, transfer) => {
      transfer?.[0]?.postMessage(true)
    })
    const readyDeferred = createDeferred<ReadyRegistration>()
    const readyAccessed = createDeferred<void>()
    const readyContainer = new WorkerContainer(ctrl1.worker)
    Object.defineProperty(readyContainer, "ready", {
      configurable: true,
      get: () => {
        readyAccessed.resolve()
        return readyDeferred.promise
      },
    })
    container = readyContainer
    installServiceWorker(container)

    const { result } = renderHook(() => useSessionCrypto())
    let pending!: Promise<string | null>
    await act(async () => {
      pending = result.current.ensureSessionSigningKey()
      await hashStarted.promise
    })

    const reply = requestScope(container, ctrl1.worker)
    container.controller = null

    await act(async () => {
      hashDeferred.resolve("hash-fetched-key")
      await readyAccessed.promise
    })

    container.controller = ctrl1.worker
    await act(async () => {
      readyDeferred.resolve({ active: otherWorker.worker })
      expect(await pending).toBe("fetched-key")
    })

    expect(otherWorker.setCalls()).toHaveLength(1)
    expect(otherWorker.setCalls()[0]?.argCount).toBe(1)
    expect(reply.spy).toHaveBeenCalledExactlyOnceWith({ sessionHash: null, sessionScope: null })
  })

  it("omits the transfer port and settles immediately when ready.active matches but container.controller is null", async () => {
    vi.useFakeTimers()
    rotateBrowserSession()
    const hashDeferred = createDeferred<string>()
    const hashStarted = createDeferred<void>()
    vi.mocked(cryptoWorker.pbkdf2).mockImplementationOnce(() => {
      hashStarted.resolve()
      return hashDeferred.promise
    })

    const setPosted = createDeferred<void>()
    ctrl1 = createWorkerStub((message) => {
      if (getMessageType(message) === MESSAGES.SET_API_SESSION_CACHE_KEY) {
        setPosted.resolve()
      }
    })
    const readyDeferred = createDeferred<ReadyRegistration>()
    const readyAccessed = createDeferred<void>()
    const readyContainer = new WorkerContainer(ctrl1.worker)
    Object.defineProperty(readyContainer, "ready", {
      configurable: true,
      get: () => {
        readyAccessed.resolve()
        return readyDeferred.promise
      },
    })
    container = readyContainer
    installServiceWorker(container)

    const { result } = renderHook(() => useSessionCrypto())
    let pending!: Promise<string | null>
    await act(async () => {
      pending = result.current.ensureSessionSigningKey()
      await hashStarted.promise
    })

    const reply = requestScope(container, ctrl1.worker)
    container.controller = null

    await act(async () => {
      hashDeferred.resolve("hash-fetched-key")
      await readyAccessed.promise
    })

    await act(async () => {
      readyDeferred.resolve({ active: ctrl1.worker })
      await setPosted.promise
    })

    expect(ctrl1.setCalls()).toHaveLength(1)
    expect(ctrl1.setCalls()[0]?.argCount).toBe(1)
    expect(vi.getTimerCount()).toBe(0)
    expect(await pending).toBe("fetched-key")
    expect(reply.spy).toHaveBeenCalledExactlyOnceWith({ sessionHash: null, sessionScope: null })
  })

  it("answers a waiting worker fail-closed in production mode when container.ready rejects", async () => {
    vi.stubEnv("DEV", false)
    rotateBrowserSession()
    const hashDeferred = createDeferred<string>()
    const hashStarted = createDeferred<void>()
    vi.mocked(cryptoWorker.pbkdf2).mockImplementationOnce(() => {
      hashStarted.resolve()
      return hashDeferred.promise
    })

    const readyDeferred = createDeferred<ReadyRegistration>()
    const readyAccessed = createDeferred<void>()
    const readyContainer = new WorkerContainer(ctrl1.worker)
    Object.defineProperty(readyContainer, "ready", {
      configurable: true,
      get: () => {
        readyAccessed.resolve()
        return readyDeferred.promise
      },
    })
    container = readyContainer
    installServiceWorker(container)

    const { result } = renderHook(() => useSessionCrypto())
    let pending!: Promise<string | null>
    await act(async () => {
      pending = result.current.ensureSessionSigningKey()
      await hashStarted.promise
    })

    const reply = requestScope(container, ctrl1.worker)
    container.controller = null

    await act(async () => {
      hashDeferred.resolve("hash-fetched-key")
      await readyAccessed.promise
    })

    container.controller = ctrl1.worker
    await act(async () => {
      readyDeferred.reject(new Error("registration unavailable"))
      expect(await pending).toBe("fetched-key")
    })

    expect(reply.spy).toHaveBeenCalledExactlyOnceWith({ sessionHash: null, sessionScope: null })
  })

  it("settles fail-closed immediately without timers when serviceWorker has neither controller nor ready promise", async () => {
    vi.useFakeTimers()
    rotateBrowserSession()
    const hashDeferred = createDeferred<string>()
    const hashStarted = createDeferred<void>()
    vi.mocked(cryptoWorker.pbkdf2).mockImplementationOnce(() => {
      hashStarted.resolve()
      return hashDeferred.promise
    })

    const { result } = renderHook(() => useSessionCrypto())
    let pending!: Promise<string | null>
    await act(async () => {
      pending = result.current.ensureSessionSigningKey()
      await hashStarted.promise
    })

    const reply = requestScope(container, ctrl1.worker)
    const fallbackSettled = createDeferred<void>()
    installServiceWorker({
      controller: null,
      get ready() {
        queueMicrotask(() => {
          queueMicrotask(() => fallbackSettled.resolve())
        })
        return undefined
      },
    })

    await act(async () => {
      hashDeferred.resolve("hash-fetched-key")
      await fallbackSettled.promise
    })

    expect(vi.getTimerCount()).toBe(0)
    expect(reply.spy).toHaveBeenCalledExactlyOnceWith({ sessionHash: null, sessionScope: null })
    expect(await pending).toBe("fetched-key")
  })

  it("does not notify session identity subscribers when a hash derivation is superseded by browser session rotation", async () => {
    const hashDeferred = createDeferred<string>()
    const hashStarted = createDeferred<void>()
    vi.mocked(cryptoWorker.pbkdf2).mockImplementationOnce(() => {
      hashStarted.resolve()
      return hashDeferred.promise
    })

    const { result } = renderHook(() => useSessionCrypto())
    let update!: Promise<void>
    await act(async () => {
      update = result.current.updateSessionSigningKey("first-key")
      await hashStarted.promise
    })

    const listener = vi.fn()
    const unsubscribe = subscribeSessionIdentity(listener)
    try {
      await act(async () => {
        rotateBrowserSession()
      })
      expect(listener).toHaveBeenCalledTimes(1)
      listener.mockClear()

      await act(async () => {
        hashDeferred.resolve("hash-first-key")
        await update
      })

      expect(listener).not.toHaveBeenCalled()
    } finally {
      unsubscribe()
    }
  })

  it("replaces an old controller acknowledgement with a fresh port on ctrl2 and fails ctrl1 even if controller switches back", async () => {
    rotateBrowserSession()
    const hashDeferred = createDeferred<string>()
    const hashStarted = createDeferred<void>()
    vi.mocked(cryptoWorker.pbkdf2).mockImplementationOnce(() => {
      hashStarted.resolve()
      return hashDeferred.promise
    })

    let ack2Port: MessagePort | undefined
    const ctrl2SetPosted = createDeferred<void>()
    const ctrl2 = createWorkerStub((message, transfer) => {
      if (getMessageType(message) === MESSAGES.SET_API_SESSION_CACHE_KEY) {
        ack2Port = transfer?.[0]
        ctrl2SetPosted.resolve()
      }
    })

    const { result } = renderHook(() => useSessionCrypto())
    let pending!: Promise<string | null>
    await act(async () => {
      pending = result.current.ensureSessionSigningKey()
      await hashStarted.promise
    })

    const reply1 = requestScope(container, ctrl1.worker)
    container.controller = ctrl2.worker

    await act(async () => {
      hashDeferred.resolve("hash-fetched-key")
      await ctrl2SetPosted.promise
    })

    expect(ctrl2.setCalls()).toHaveLength(1)
    expect(ctrl2.setCalls()[0]?.argCount).toBe(2)
    expect(ack2Port).toBeDefined()

    container.controller = ctrl1.worker
    await act(async () => {
      ack2Port!.postMessage(true)
      expect(await pending).toBe("fetched-key")
    })

    expect(reply1.spy).toHaveBeenCalledExactlyOnceWith({ sessionHash: null, sessionScope: null })
  })

  it("clears the prior acknowledgement when replacement channel creation throws so the fetched key is still returned", async () => {
    rotateBrowserSession()
    const hashDeferred = createDeferred<string>()
    const hashStarted = createDeferred<void>()
    vi.mocked(cryptoWorker.pbkdf2).mockImplementationOnce(() => {
      hashStarted.resolve()
      return hashDeferred.promise
    })

    const ctrl2 = createWorkerStub((message) => {
      if (getMessageType(message) === MESSAGES.SET_API_SESSION_CACHE_KEY) {
        const storageWrite = vi.spyOn(Storage.prototype, "setItem").mockImplementationOnce(() => {
          throw new DOMException("blocked", "SecurityError")
        })
        try {
          rotateBrowserSession()
        } finally {
          storageWrite.mockRestore()
        }
      }
    })

    const { result } = renderHook(() => useSessionCrypto())
    let pending!: Promise<string | null>
    await act(async () => {
      pending = result.current.ensureSessionSigningKey()
      await hashStarted.promise
    })

    const reply1 = requestScope(container, ctrl1.worker)
    container.controller = ctrl2.worker
    vi.stubGlobal(
      "MessageChannel",
      class {
        constructor() {
          throw new Error("channel unavailable")
        }
      }
    )

    await act(async () => {
      hashDeferred.resolve("hash-fetched-key")
      expect(await pending).toBe("fetched-key")
    })

    expect(ctrl2.setCalls()).toHaveLength(1)
    expect(ctrl2.setCalls()[0]?.argCount).toBe(1)
    expect(reply1.spy).toHaveBeenCalledExactlyOnceWith({ sessionHash: null, sessionScope: null })
  })

  it("omits the transfer port and resolves immediately for direct sendSessionCacheUpdate when only a settled fetch ack remains active", async () => {
    vi.useFakeTimers()
    rotateBrowserSession()

    const initialHash = createDeferred<string>()
    const initialStarted = createDeferred<void>()
    const syncHash = createDeferred<string>()
    const syncStarted = createDeferred<void>()
    vi.mocked(cryptoWorker.pbkdf2)
      .mockImplementationOnce(() => {
        initialStarted.resolve()
        return initialHash.promise
      })
      .mockImplementationOnce(() => {
        syncStarted.resolve()
        return syncHash.promise
      })

    const directSetHandled = createDeferred<void>()
    let observeDirectSet = false
    ctrl1 = createWorkerStub((message) => {
      if (observeDirectSet && getMessageType(message) === MESSAGES.SET_API_SESSION_CACHE_KEY) {
        queueMicrotask(() => {
          queueMicrotask(() => directSetHandled.resolve())
        })
      }
    })
    container = new WorkerContainer(ctrl1.worker)
    installServiceWorker(container)

    const { result } = renderHook(() => useSessionCrypto())
    let pending1!: Promise<string | null>
    await act(async () => {
      pending1 = result.current.ensureSessionSigningKey()
      await initialStarted.promise
    })

    requestScope(container, ctrl1.worker)

    await act(async () => {
      container.dispatchEvent(new Event("controllerchange"))
      await syncStarted.promise
    })

    await act(async () => {
      syncHash.resolve("hash-fetched-key")
      await syncHash.promise
    })

    await act(async () => {
      initialHash.resolve("hash-fetched-key")
      expect(await pending1).toBe("fetched-key")
    })

    ctrl1.clearCalls()
    observeDirectSet = true

    let directSettled = false
    let directUpdate!: Promise<void>
    await act(async () => {
      directUpdate = result.current.sendSessionCacheUpdate("fetched-key", {
        confirmReadiness: true,
        force: true,
      })
      void directUpdate.then(() => {
        directSettled = true
      })
      await directSetHandled.promise
    })

    expect(ctrl1.setCalls()).toHaveLength(1)
    expect(ctrl1.setCalls()[0]?.argCount).toBe(1)
    expect(directSettled).toBe(true)
    await directUpdate
  })

  it.each(["logout", "controllerchange", "unmount"] as const)(
    "immediately answers a waiting worker fail-closed on %s before a stalled key fetch resolves",
    async (trigger) => {
      rotateBrowserSession()
      const stalledFetch = createDeferred<KeyResponse>()
      vi.mocked(api.get).mockReturnValueOnce(stalledFetch.promise)

      const { result, unmount } = renderHook(() => useSessionCrypto())
      let pending!: Promise<string | null>
      act(() => {
        pending = result.current.ensureSessionSigningKey()
      })

      const reply = requestScope(container, ctrl1.worker)

      if (trigger === "logout") {
        await act(() => result.current.updateSessionSigningKey(null))
      } else if (trigger === "controllerchange") {
        const replacement = createWorkerStub((_message, transfer) => {
          transfer?.[0]?.postMessage(true)
        })
        container.controller = replacement.worker
        await act(async () => {
          container.dispatchEvent(new Event("controllerchange"))
        })
      } else {
        await act(async () => {
          unmount()
        })
      }

      expect(reply.spy).toHaveBeenCalledExactlyOnceWith({ sessionHash: null, sessionScope: null })

      await act(async () => {
        stalledFetch.resolve({ data: { signing_key: "late-key" } })
        await pending
      })
    }
  )

  it("still establishes the current signing session and posts SET when updating a non-null key with purgeWorkerCache false", async () => {
    const { result } = renderHook(() => useSessionCrypto())

    await act(() =>
      result.current.updateSessionSigningKey("active-key", { purgeWorkerCache: false })
    )

    expect(result.current.isCurrentSigningSession()).toBe(true)
    expect(ctrl1.setCalls()).toHaveLength(1)
    expect(getSessionHash(ctrl1.setCalls()[0]?.message)).toBe("hash-active-key")
  })

  it("monotonically advances cache revisions on tab-only sign-out so a later controllerchange cannot revive a deferred hash", async () => {
    const hashDeferred = createDeferred<string>()
    const hashStarted = createDeferred<void>()
    vi.mocked(cryptoWorker.pbkdf2).mockImplementationOnce(() => {
      hashStarted.resolve()
      return hashDeferred.promise
    })

    const { result } = renderHook(() => useSessionCrypto())
    let firstUpdate!: Promise<void>
    await act(async () => {
      firstUpdate = result.current.updateSessionSigningKey("first-key")
      await hashStarted.promise
    })

    await act(() => result.current.updateSessionSigningKey(null, { purgeWorkerCache: false }))
    act(() => {
      container.dispatchEvent(new Event("controllerchange"))
    })
    ctrl1.clearCalls()

    await act(async () => {
      hashDeferred.resolve("hash-first-key")
      await firstUpdate
    })

    expect(ctrl1.setCalls()).toHaveLength(0)
  })

  it("keeps the replacement promise and pending readiness reply intact when an obsolete fetch settles after logout", async () => {
    rotateBrowserSession()
    ctrl1 = createWorkerStub((message, transfer) => {
      if (getMessageType(message) === MESSAGES.SET_API_SESSION_CACHE_KEY) {
        transfer?.[0]?.postMessage(true)
      }
    })
    container = new WorkerContainer(ctrl1.worker)
    installServiceWorker(container)

    const firstFetchDeferred = createDeferred<KeyResponse>()
    const secondFetchDeferred = createDeferred<KeyResponse>()
    vi.mocked(api.get)
      .mockReturnValueOnce(firstFetchDeferred.promise)
      .mockReturnValueOnce(secondFetchDeferred.promise)

    const { result } = renderHook(() => useSessionCrypto())
    let p1!: Promise<string | null>
    act(() => {
      p1 = result.current.ensureSessionSigningKey()
    })

    await act(() => result.current.updateSessionSigningKey(null))

    let p2!: Promise<string | null>
    let activePromise: Promise<string | null> | null = null
    act(() => {
      p2 = result.current.ensureSessionSigningKey()
      activePromise = result.current.sessionSigningKeyPromiseRef.current
    })
    expect(activePromise).not.toBeNull()

    await act(async () => {
      firstFetchDeferred.resolve({ data: { signing_key: "obsolete-key" } })
      expect(await p1).toBeNull()
    })

    expect(result.current.sessionSigningKeyPromiseRef.current).toBe(activePromise)

    const reply = requestScope(container, ctrl1.worker)
    expect(reply.spy).not.toHaveBeenCalled()

    await act(async () => {
      secondFetchDeferred.resolve({ data: { signing_key: "live-key" } })
      expect(await p2).toBe("live-key")
    })

    expect(reply.spy).toHaveBeenCalledExactlyOnceWith({
      sessionHash: "hash-live-key",
      sessionScope: `hash-live-key:${getBrowserSessionGeneration()}`,
    })
  })

  describe("fetched key ownership under storage and generation edge cases", () => {
    it("returns the fetched key for an unacknowledged fetch when storage writes fail with SecurityError", async () => {
      container.controller = null
      vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
        throw new DOMException("blocked", "SecurityError")
      })

      const { result } = renderHook(() => useSessionCrypto())
      await act(async () => {
        expect(await result.current.ensureSessionSigningKey()).toBe("fetched-key")
      })
    })

    it("returns null for a worker-acknowledged fetch when storage writes are denied before scope establishment", async () => {
      rotateBrowserSession()
      const fetchDeferred = createDeferred<KeyResponse>()
      vi.mocked(api.get).mockReturnValueOnce(fetchDeferred.promise)

      const { result } = renderHook(() => useSessionCrypto())
      let pending!: Promise<string | null>
      act(() => {
        pending = result.current.ensureSessionSigningKey()
      })

      const reply = requestScope(container, ctrl1.worker)
      vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
        throw new DOMException("blocked", "SecurityError")
      })

      await act(async () => {
        fetchDeferred.resolve({ data: { signing_key: "fetched-key" } })
        expect(await pending).toBeNull()
      })

      expect(reply.spy).toHaveBeenCalledExactlyOnceWith({ sessionHash: null, sessionScope: null })
    })

    it("returns null for an unacknowledged fetch overtaken by browser session rotation during hashing", async () => {
      container.controller = null
      const hashDeferred = createDeferred<string>()
      const hashStarted = createDeferred<void>()
      vi.mocked(cryptoWorker.pbkdf2).mockImplementationOnce(() => {
        hashStarted.resolve()
        return hashDeferred.promise
      })

      const { result } = renderHook(() => useSessionCrypto())
      let pending!: Promise<string | null>
      await act(async () => {
        pending = result.current.ensureSessionSigningKey()
        await hashStarted.promise
      })

      rotateBrowserSession()

      await act(async () => {
        hashDeferred.resolve("hash-fetched-key")
        expect(await pending).toBeNull()
      })
    })
  })

  it("does not count an obsolete fetch rejection after sign-out toward the failure backoff threshold", async () => {
    vi.useFakeTimers()
    vi.stubEnv("DEV", false)

    const onCryptoFailed = vi.fn()
    window.addEventListener("auth:session-crypto-failed", onCryptoFailed)
    try {
      const obsoleteFetch = createDeferred<KeyResponse>()
      vi.mocked(api.get)
        .mockReturnValueOnce(obsoleteFetch.promise)
        .mockRejectedValue(new Error("service unavailable"))

      const { result } = renderHook(() => useSessionCrypto())
      let obsoletePromise!: Promise<string | null>
      act(() => {
        obsoletePromise = result.current.ensureSessionSigningKey()
      })

      await act(() => result.current.updateSessionSigningKey(null))

      await act(async () => {
        obsoleteFetch.reject(new Error("stale failure"))
        expect(await obsoletePromise).toBeNull()
      })

      expect(result.current.signingKeyRetryCountRef.current).toBe(0)

      await act(async () => {
        expect(await result.current.ensureSessionSigningKey()).toBeNull()
        expect(await result.current.ensureSessionSigningKey()).toBeNull()
      })
      expect(onCryptoFailed).not.toHaveBeenCalled()

      await act(async () => {
        expect(await result.current.ensureSessionSigningKey()).toBeNull()
      })
      expect(onCryptoFailed).toHaveBeenCalledTimes(1)
    } finally {
      window.removeEventListener("auth:session-crypto-failed", onCryptoFailed)
    }
  })

  it("answers a worker readiness query fail-closed when a failed-rotation latch occurs during pending SET acknowledgement", async () => {
    rotateBrowserSession()
    let ackPort: MessagePort | undefined
    const setPosted = createDeferred<void>()
    ctrl1 = createWorkerStub((message, transfer) => {
      if (getMessageType(message) === MESSAGES.SET_API_SESSION_CACHE_KEY && transfer?.[0]) {
        ackPort = transfer[0]
        setPosted.resolve()
      }
    })
    container = new WorkerContainer(ctrl1.worker)
    installServiceWorker(container)

    const { result } = renderHook(() => useSessionCrypto())
    let pending!: Promise<string | null>
    await act(async () => {
      pending = result.current.ensureSessionSigningKey()
      await setPosted.promise
    })

    const storageWrite = vi.spyOn(Storage.prototype, "setItem").mockImplementationOnce(() => {
      throw new DOMException("blocked", "SecurityError")
    })
    try {
      rotateBrowserSession()
    } finally {
      storageWrite.mockRestore()
    }

    const reply = requestScope(container, ctrl1.worker)
    expect(reply.spy).toHaveBeenCalledExactlyOnceWith({ sessionHash: null, sessionScope: null })

    await act(async () => {
      ackPort!.postMessage(true)
      expect(await pending).toBeNull()
    })
  })

  it("answers fail-closed when readiness channel creation throws after a controllerchange sync already populated the hash", async () => {
    rotateBrowserSession()
    const initialHash = createDeferred<string>()
    const initialStarted = createDeferred<void>()
    const syncHash = createDeferred<string>()
    const syncStarted = createDeferred<void>()
    vi.mocked(cryptoWorker.pbkdf2)
      .mockImplementationOnce(() => {
        initialStarted.resolve()
        return initialHash.promise
      })
      .mockImplementationOnce(() => {
        syncStarted.resolve()
        return syncHash.promise
      })

    const { result } = renderHook(() => useSessionCrypto())
    let pending!: Promise<string | null>
    await act(async () => {
      pending = result.current.ensureSessionSigningKey()
      await initialStarted.promise
    })

    await act(async () => {
      container.dispatchEvent(new Event("controllerchange"))
      await syncStarted.promise
    })

    await act(async () => {
      syncHash.resolve("hash-fetched-key")
      await syncHash.promise
    })

    vi.stubGlobal(
      "MessageChannel",
      class {
        constructor() {
          throw new Error("channel unavailable")
        }
      }
    )

    const reply = requestScope(container, ctrl1.worker)
    expect(reply.spy).toHaveBeenCalledExactlyOnceWith({ sessionHash: null, sessionScope: null })

    vi.unstubAllGlobals()
    await act(async () => {
      initialHash.resolve("hash-fetched-key")
      expect(await pending).toBe("fetched-key")
    })
  })

  describe("readiness acknowledgement lifecycle transitions", () => {
    it("gives a replacement fetch started inside p1 settlement its own acknowledgement without clobbering it", async () => {
      vi.useFakeTimers()
      rotateBrowserSession()

      ctrl1 = createWorkerStub((message, transfer) => {
        if (getMessageType(message) === MESSAGES.SET_API_SESSION_CACHE_KEY) {
          transfer?.[0]?.postMessage(true)
        }
      })
      container = new WorkerContainer(ctrl1.worker)
      installServiceWorker(container)

      const firstFetch = createDeferred<KeyResponse>()
      const secondFetch = createDeferred<KeyResponse>()
      vi.mocked(api.get)
        .mockReturnValueOnce(firstFetch.promise)
        .mockReturnValueOnce(secondFetch.promise)

      const { result } = renderHook(() => useSessionCrypto())
      let innerP1: Promise<string | null> | null = null
      act(() => {
        void result.current.ensureSessionSigningKey()
        innerP1 = result.current.sessionSigningKeyPromiseRef.current
      })
      expect(innerP1).not.toBeNull()

      let p2!: Promise<string | null>
      let reply2!: ReturnType<typeof requestScope>
      const followUpStarted = innerP1!.then(() => {
        p2 = result.current.ensureSessionSigningKey()
        reply2 = requestScope(container, ctrl1.worker)
      })

      const reply1 = requestScope(container, ctrl1.worker)

      await act(async () => {
        firstFetch.reject(new Error("transient failure"))
        await followUpStarted
      })

      expect(reply1.spy).toHaveBeenCalledExactlyOnceWith({ sessionHash: null, sessionScope: null })
      expect(reply2.spy).not.toHaveBeenCalled()

      await act(async () => {
        secondFetch.resolve({ data: { signing_key: "live-key" } })
        expect(await p2).toBe("live-key")
      })

      expect(vi.getTimerCount()).toBe(0)
      expect(reply2.spy).toHaveBeenCalledExactlyOnceWith({
        sessionHash: "hash-live-key",
        sessionScope: `hash-live-key:${getBrowserSessionGeneration()}`,
      })
    })

    it("immediately finishes an old-generation acknowledgement without waiting for its timer when controllerchange settles pending", async () => {
      vi.useFakeTimers()
      rotateBrowserSession()

      const initialHash = createDeferred<string>()
      const initialStarted = createDeferred<void>()
      const syncHash = createDeferred<string>()
      const syncStarted = createDeferred<void>()
      vi.mocked(cryptoWorker.pbkdf2)
        .mockImplementationOnce(() => {
          initialStarted.resolve()
          return initialHash.promise
        })
        .mockImplementationOnce(() => {
          syncStarted.resolve()
          return syncHash.promise
        })

      const { result } = renderHook(() => useSessionCrypto())
      let pending!: Promise<string | null>
      await act(async () => {
        pending = result.current.ensureSessionSigningKey()
        await initialStarted.promise
      })

      const reply = requestScope(container, ctrl1.worker)
      expect(vi.getTimerCount()).toBe(1)

      rotateBrowserSession()

      await act(async () => {
        container.dispatchEvent(new Event("controllerchange"))
        await syncStarted.promise
      })

      await act(async () => {
        syncHash.resolve("hash-fetched-key")
        await syncHash.promise
      })

      await act(async () => {
        initialHash.resolve("hash-fetched-key")
        expect(await pending).toBe("fetched-key")
      })

      expect(vi.getTimerCount()).toBe(0)
      expect(reply.spy).toHaveBeenCalledExactlyOnceWith({ sessionHash: null, sessionScope: null })
    })

    it("answers fail-closed when a temporary cross-tab generation mismatch occurs during pending settlement", async () => {
      rotateBrowserSession()

      const initialHash = createDeferred<string>()
      const initialStarted = createDeferred<void>()
      const syncHash = createDeferred<string>()
      const syncStarted = createDeferred<void>()
      vi.mocked(cryptoWorker.pbkdf2)
        .mockImplementationOnce(() => {
          initialStarted.resolve()
          return initialHash.promise
        })
        .mockImplementationOnce(() => {
          syncStarted.resolve()
          return syncHash.promise
        })

      const { result } = renderHook(() => useSessionCrypto())
      let pending!: Promise<string | null>
      let innerPending: Promise<string | null> | null = null
      await act(async () => {
        pending = result.current.ensureSessionSigningKey()
        innerPending = result.current.sessionSigningKeyPromiseRef.current
        await initialStarted.promise
      })
      expect(innerPending).not.toBeNull()

      let savedGenerationEntry: string | null = null
      void innerPending!.then(() => {
        localStorage.setItem(
          GENERATION_KEY,
          JSON.stringify({ nonce: "other-tab-nonce", hash: "other-tab-hash" })
        )
      })

      const reply = requestScope(container, ctrl1.worker)

      void innerPending!.then(() => {
        if (savedGenerationEntry !== null) {
          localStorage.setItem(GENERATION_KEY, savedGenerationEntry)
        }
      })

      await act(async () => {
        container.dispatchEvent(new Event("controllerchange"))
        await syncStarted.promise
      })

      await act(async () => {
        syncHash.resolve("hash-fetched-key")
        await syncHash.promise
      })
      savedGenerationEntry = localStorage.getItem(GENERATION_KEY)

      await act(async () => {
        initialHash.resolve("hash-fetched-key")
        expect(await pending).toBe("fetched-key")
      })

      expect(reply.spy).toHaveBeenCalledExactlyOnceWith({ sessionHash: null, sessionScope: null })
    })

    it("finishes the acknowledgement in the next microtask and leaves only the backoff timer when pending rejects", async () => {
      vi.useFakeTimers()
      vi.stubEnv("DEV", false)
      rotateBrowserSession()

      const thirdFetch = createDeferred<KeyResponse>()
      vi.mocked(api.get)
        .mockRejectedValueOnce(new Error("failure-1"))
        .mockRejectedValueOnce(new Error("failure-2"))
        .mockReturnValueOnce(thirdFetch.promise)

      const { result } = renderHook(() => useSessionCrypto())
      await act(async () => {
        expect(await result.current.ensureSessionSigningKey()).toBeNull()
        expect(await result.current.ensureSessionSigningKey()).toBeNull()
      })

      vi.spyOn(window, "dispatchEvent").mockImplementationOnce(() => {
        throw new Error("dispatch failure")
      })

      let outerPending!: Promise<string | null>
      let innerPending: Promise<string | null> | null = null
      act(() => {
        outerPending = result.current.ensureSessionSigningKey()
        innerPending = result.current.sessionSigningKeyPromiseRef.current
      })
      expect(innerPending).not.toBeNull()
      void outerPending.catch(() => undefined)

      const reply = requestScope(container, ctrl1.worker)

      let replyCalledOnNextMicrotask = false
      const observation = innerPending!
        .catch(() => undefined)
        .then(() => {
          replyCalledOnNextMicrotask = reply.spy.mock.calls.length === 1
        })

      await act(async () => {
        thirdFetch.reject(new Error("failure-3"))
        await observation
      })

      expect(replyCalledOnNextMicrotask).toBe(true)
      expect(reply.spy).toHaveBeenCalledExactlyOnceWith({ sessionHash: null, sessionScope: null })
      expect(vi.getTimerCount()).toBe(1)
    })

    it("retains a timed-out acknowledgement while the same fetch stays in flight so a second query fails closed immediately", async () => {
      vi.useFakeTimers()
      rotateBrowserSession()

      const stalledFetch = createDeferred<KeyResponse>()
      vi.mocked(api.get).mockReturnValueOnce(stalledFetch.promise)

      const { result } = renderHook(() => useSessionCrypto())
      let pending!: Promise<string | null>
      act(() => {
        pending = result.current.ensureSessionSigningKey()
      })

      const firstReply = requestScope(container, ctrl1.worker)
      await act(() => vi.advanceTimersByTimeAsync(1000))
      expect(firstReply.spy).toHaveBeenCalledExactlyOnceWith({
        sessionHash: null,
        sessionScope: null,
      })

      const secondReply = requestScope(container, ctrl1.worker)
      expect(vi.getTimerCount()).toBe(0)
      await act(async () => {})
      expect(secondReply.spy).toHaveBeenCalledExactlyOnceWith({
        sessionHash: null,
        sessionScope: null,
      })

      await act(() => result.current.updateSessionSigningKey(null))
      await act(async () => {
        stalledFetch.resolve({ data: { signing_key: "late-key" } })
        expect(await pending).toBeNull()
      })
    })

    it("answers fail-closed when the hook unmounts inside pending settlement after SET acknowledgement", async () => {
      rotateBrowserSession()
      let ackPort: MessagePort | undefined
      const setPosted = createDeferred<void>()
      ctrl1 = createWorkerStub((message, transfer) => {
        if (getMessageType(message) === MESSAGES.SET_API_SESSION_CACHE_KEY && transfer?.[0]) {
          ackPort = transfer[0]
          setPosted.resolve()
        }
      })
      container = new WorkerContainer(ctrl1.worker)
      installServiceWorker(container)

      const fetchDeferred = createDeferred<KeyResponse>()
      vi.mocked(api.get).mockReturnValueOnce(fetchDeferred.promise)

      const { result, unmount } = renderHook(() => useSessionCrypto())
      let pending!: Promise<string | null>
      let innerPending: Promise<string | null> | null = null
      act(() => {
        pending = result.current.ensureSessionSigningKey()
        innerPending = result.current.sessionSigningKeyPromiseRef.current
      })
      expect(innerPending).not.toBeNull()

      const reply = requestScope(container, ctrl1.worker)
      void innerPending!.then(() => {
        unmount()
      })

      await act(async () => {
        fetchDeferred.resolve({ data: { signing_key: "fetched-key" } })
        await setPosted.promise
      })

      await act(async () => {
        ackPort!.postMessage(true)
        expect(await pending).toBe("fetched-key")
      })

      expect(reply.spy).toHaveBeenCalledExactlyOnceWith({ sessionHash: null, sessionScope: null })
    })
  })

  it("replaces an active acknowledgement from a previous failed fetch when a second fetch installs its key", async () => {
    vi.useFakeTimers()

    let setCount = 0
    const firstSetPosted = createDeferred<void>()
    ctrl1 = createWorkerStub((message, transfer) => {
      if (getMessageType(message) === MESSAGES.SET_API_SESSION_CACHE_KEY) {
        setCount += 1
        if (setCount === 1) {
          firstSetPosted.resolve()
        } else if (setCount === 2) {
          transfer?.[0]?.postMessage(true)
        }
      }
    })
    container = new WorkerContainer(ctrl1.worker)
    installServiceWorker(container)

    const firstFetch = createDeferred<KeyResponse>()
    vi.mocked(api.get)
      .mockReturnValueOnce(firstFetch.promise)
      .mockResolvedValueOnce({ data: { signing_key: "key-2" } })

    const { result } = renderHook(() => useSessionCrypto())

    let p1!: Promise<string | null>
    let update1!: Promise<void>
    let update1Settled = false
    await act(async () => {
      p1 = result.current.ensureSessionSigningKey()
      update1 = result.current.sendSessionCacheUpdate("temp-key", { confirmReadiness: true })
      void update1.then(() => {
        update1Settled = true
      })
      await firstSetPosted.promise
    })

    expect(ctrl1.setCalls()).toHaveLength(1)
    expect(ctrl1.setCalls()[0]?.transfer).toHaveLength(1)

    await act(async () => {
      firstFetch.reject(new Error("initial fetch failed"))
      expect(await p1).toBeNull()
    })

    let key2: string | null = null
    await act(async () => {
      key2 = await result.current.ensureSessionSigningKey()
    })

    expect(key2).toBe("key-2")
    expect(ctrl1.setCalls()).toHaveLength(2)
    expect(ctrl1.setCalls()[1]?.argCount).toBe(2)
    expect(ctrl1.setCalls()[1]?.transfer).toHaveLength(1)
    expect(update1Settled).toBe(true)
    expect(vi.getTimerCount()).toBe(0)
    await update1
  })
})
