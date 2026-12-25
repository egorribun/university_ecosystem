import { act, cleanup, renderHook } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import api from "@/api/client"
import { SERVICE_WORKER_MESSAGE_TYPES as MESSAGES } from "@/constants/serviceWorkerMessages"
import { useSessionCrypto } from "@/hooks/auth/useSessionCrypto"
import { acceptBrowserSessionGeneration, rotateBrowserSession } from "@/stores/sessionEpoch"
import { cryptoWorker } from "@/utils/cryptoWorker"
import { settledValue } from "@/tests/helpers/settledValue"

/** What the hook releases, and what it refuses to hand to the service worker. */

class Worker {
  /** Answers every transferred acknowledgement port; tests may step in first. */
  beforeAcknowledging = () => {}
  silent = false
  postMessage = vi.fn((_message: unknown, ports?: MessagePort[]) => {
    if (!ports || this.silent) return
    this.beforeAcknowledging()
    ports[0]!.postMessage(true)
  })
}

class WorkerContainer extends EventTarget {
  controller = new Worker()
}

let container: WorkerContainer
let originalWorker: PropertyDescriptor | undefined

beforeEach(() => {
  rotateBrowserSession()
  localStorage.clear()
  acceptBrowserSessionGeneration()
  originalWorker = Object.getOwnPropertyDescriptor(navigator, "serviceWorker")
  container = new WorkerContainer()
  Object.defineProperty(navigator, "serviceWorker", { configurable: true, value: container })
  vi.spyOn(cryptoWorker, "pbkdf2").mockImplementation(async ({ value }) => `hash-${value}`)
  vi.spyOn(api, "get").mockResolvedValue({ data: { signing_key: "fetched-key" } })
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
  if (originalWorker) Object.defineProperty(navigator, "serviceWorker", originalWorker)
  else Reflect.deleteProperty(navigator, "serviceWorker")
  localStorage.clear()
  acceptBrowserSessionGeneration()
})

/** The worker asks which cache scope it may use; returns its reply channel. */
const askForScope = () => {
  const port = { postMessage: vi.fn() }
  container.dispatchEvent(
    new MessageEvent("message", {
      source: container.controller as unknown as ServiceWorker,
      data: { type: MESSAGES.REQUEST_API_SESSION_CACHE_KEY },
      ports: [port] as unknown as MessagePort[],
    })
  )
  return port.postMessage
}

/** Record which ends of every acknowledgement channel the hook closes. */
const recordClosedPorts = () => {
  const closed: string[] = []
  const Channel = globalThis.MessageChannel
  vi.stubGlobal(
    "MessageChannel",
    class extends Channel {
      constructor() {
        super()
        for (const name of ["port1", "port2"] as const) {
          const port = this[name]
          const close = port.close.bind(port)
          vi.spyOn(port, "close").mockImplementation(() => {
            closed.push(name)
            close()
          })
        }
      }
    }
  )
  return closed
}

describe("useSessionCrypto release", () => {
  it("hands out the key and closes the channel when a worker never answers", async () => {
    vi.useFakeTimers()
    container.controller.silent = true
    const closed = recordClosedPorts()
    const page = renderHook(useSessionCrypto)
    let key: unknown = "pending"

    await act(async () => {
      void page.result.current.ensureSessionSigningKey().then((value) => (key = value))
      // The worker's deadline; a failure inside it surfaces from this call.
      await vi.advanceTimersByTimeAsync(1_000)
    })

    expect(key).toBe("fetched-key")
    expect(closed).toEqual(["port1", "port2"])
  })

  it("closes both ends of the channel and disarms the deadline once the worker has answered", async () => {
    vi.useFakeTimers()
    const closed = recordClosedPorts()
    const page = renderHook(useSessionCrypto)

    await act(async () => {
      expect(await settledValue(page.result.current.ensureSessionSigningKey())).toBe("fetched-key")
    })

    expect(closed).toEqual(["port1", "port2"])
    expect(vi.getTimerCount()).toBe(0)

    // Signing out later finds the exchange already finished.
    await act(() => page.result.current.updateSessionSigningKey(null))
    expect(closed).toEqual(["port1", "port2"])
  })

  it("does not ask for a second key while one is still in flight after unmount", async () => {
    let answer!: (response: { data: { signing_key: string } }) => void
    vi.mocked(api.get).mockReturnValue(
      new Promise((resolve) => {
        answer = resolve
      })
    )
    const page = renderHook(useSessionCrypto)
    const { ensureSessionSigningKey } = page.result.current
    let first!: Promise<string | null>
    let second!: Promise<string | null>

    act(() => {
      first = ensureSessionSigningKey()
    })
    page.unmount()
    act(() => {
      second = ensureSessionSigningKey()
    })

    expect(api.get).toHaveBeenCalledOnce()
    await act(async () => {
      answer({ data: { signing_key: "fetched-key" } })
      // The unmounted owner installs nothing, for either caller.
      expect(await settledValue(Promise.all([first, second]))).toEqual([null, null])
    })
  })

  it("withholds the cache scope once the key in memory is no longer the confirmed one", async () => {
    let answer!: (response: { data: { signing_key: string } }) => void
    vi.mocked(api.get).mockReturnValue(
      new Promise((resolve) => {
        answer = resolve
      })
    )
    const previous = renderHook(useSessionCrypto)
    await act(() => previous.result.current.updateSessionSigningKey("fetched-key"))
    previous.unmount()
    const page = renderHook(useSessionCrypto)
    // The hook hands out its key ref; a write that bypasses its commands must
    // not let the worker adopt a scope for a key it never confirmed.
    container.controller.beforeAcknowledging = () => {
      page.result.current.sessionSigningKeyRef.current = "written-past-the-hook"
    }
    let pending!: Promise<string | null>
    act(() => {
      pending = page.result.current.ensureSessionSigningKey()
    })
    const reply = askForScope()

    await act(async () => {
      answer({ data: { signing_key: "fetched-key" } })
      expect(await settledValue(pending)).toBe("fetched-key")
    })

    // The reply is chained ahead of `pending`, so it is out by now: a wrong one
    // fails here at once instead of being waited for.
    expect(reply).toHaveBeenCalledExactlyOnceWith({ sessionHash: null, sessionScope: null })
  })
})
