import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.unmock("@/utils/cryptoWorker")

const mockWorker = {
  postMessage: vi.fn(),
  onmessage: null as any,
  onerror: null as any,
  onmessageerror: null as any,
}

const mockWorkerConstructor = vi.fn()

class MockWorker {
  constructor(scriptURL: string | URL, options?: WorkerOptions) {
    mockWorkerConstructor(scriptURL, options)
    return mockWorker
  }
}

describe("cryptoWorker wrapper", () => {
  let cryptoWorker: any

  beforeEach(async () => {
    vi.resetModules()
    vi.useFakeTimers()
    vi.clearAllMocks()

    mockWorker.onmessage = null
    mockWorker.onerror = null
    mockWorker.onmessageerror = null
    mockWorker.postMessage.mockClear()

    vi.stubGlobal("Worker", MockWorker)
    const mod = await import("../cryptoWorker")
    cryptoWorker = mod.cryptoWorker
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it("passes the emitted worker asset through the app Trusted Types policy", async () => {
    const win = window as unknown as {
      trustedTypes?: unknown
      __ttAppPolicy?: unknown
    }
    const originalFactory = win.trustedTypes
    const originalAppPolicy = win.__ttAppPolicy
    const trustedScriptURL = Object.freeze({ kind: "trusted-script-url" })
    const validatedURLs: string[] = []
    const factory = {
      createPolicy: vi.fn(
        (
          _name: string,
          rules: {
            createScriptURL: (value: string) => string
            createHTML: (value: string) => string
          }
        ) => ({
          createScriptURL: vi.fn((value: string) => {
            validatedURLs.push(rules.createScriptURL(value))
            return trustedScriptURL
          }),
          createHTML: rules.createHTML,
        })
      ),
    }

    win.trustedTypes = factory
    delete win.__ttAppPolicy
    vi.resetModules()
    mockWorkerConstructor.mockClear()

    try {
      await import("../cryptoWorker")

      expect(factory.createPolicy).toHaveBeenCalledTimes(1)
      expect(factory.createPolicy).toHaveBeenCalledWith(
        "app",
        expect.objectContaining({ createScriptURL: expect.any(Function) })
      )
      expect(validatedURLs).toHaveLength(1)
      const [validatedURL] = validatedURLs
      if (!validatedURL) throw new Error("The worker asset URL was not validated")
      const workerAsset = new URL(validatedURL)
      expect(workerAsset.origin).toBe(window.location.origin)
      const workerFileName = workerAsset.pathname.split("/").at(-1) ?? ""
      expect(
        workerFileName === "crypto.worker.ts" ||
          (workerFileName.startsWith("crypto.worker-") && workerFileName.endsWith(".js"))
      ).toBe(true)
      expect(mockWorkerConstructor).toHaveBeenCalledTimes(1)
      expect(mockWorkerConstructor).toHaveBeenCalledWith(trustedScriptURL, { type: "module" })
    } finally {
      if (originalFactory === undefined) delete win.trustedTypes
      else win.trustedTypes = originalFactory
      if (originalAppPolicy === undefined) delete win.__ttAppPolicy
      else win.__ttAppPolicy = originalAppPolicy
    }
  })

  it("handles successful pbkdf2 derivation", async () => {
    const params = { value: "password", salt: "salt", keySize: 256, iterations: 10 }
    const p = cryptoWorker.pbkdf2(params)

    expect(mockWorker.postMessage).toHaveBeenCalledTimes(1)
    const callData = (mockWorker.postMessage as any).mock.calls[0][0]
    expect(callData.type).toBe("PBKDF2")
    expect(callData.payload).toEqual(params)
    expect(typeof callData.id).toBe("string")

    mockWorker.onmessage({
      data: { id: callData.id, result: "derived-hash-value" },
    } as MessageEvent)
    // The reply settles the request, so its later deadline changes nothing.
    vi.advanceTimersByTime(30_000)

    const result = await p
    expect(result).toBe("derived-hash-value")
  })

  it("handles successful scrypt derivation converting results to Uint8Array", async () => {
    const params = {
      password: new Uint8Array([1, 2]),
      salt: new Uint8Array([3, 4]),
      N: 16,
      r: 1,
      p: 1,
      dkLen: 64,
    }
    const p = cryptoWorker.scrypt(params)

    const callData = (mockWorker.postMessage as any).mock.calls[0][0]
    expect(callData.type).toBe("SCRYPT")

    mockWorker.onmessage({
      data: { id: callData.id, result: [10, 20, 30] },
    } as MessageEvent)
    vi.advanceTimersByTime(30_000)

    const result = await p
    expect(result).toBeInstanceOf(Uint8Array)
    expect(Array.from(result)).toEqual([10, 20, 30])
  })

  it("handles successful hmacSha256 derivation", async () => {
    const params = { json: '{"a": 1}', key: "secret-key" }
    const p = cryptoWorker.hmacSha256(params)

    const callData = (mockWorker.postMessage as any).mock.calls[0][0]
    expect(callData.type).toBe("HMAC_SHA256")

    mockWorker.onmessage({
      data: { id: callData.id, result: "signature" },
    } as MessageEvent)
    vi.advanceTimersByTime(30_000)

    const result = await p
    expect(result).toBe("signature")
  })

  it("rejects when the worker returns an error", async () => {
    const p = cryptoWorker.pbkdf2({ value: "a", salt: "b", keySize: 128, iterations: 1 })
    const callData = (mockWorker.postMessage as any).mock.calls[0][0]

    mockWorker.onmessage({
      data: { id: callData.id, error: "failed calculation" },
    } as MessageEvent)
    vi.advanceTimersByTime(30_000)

    await expect(p).rejects.toThrow("failed calculation")
  })

  it("rejects outstanding promises when the worker crashes (onerror)", async () => {
    const p1 = cryptoWorker.pbkdf2({ value: "a", salt: "b", keySize: 128, iterations: 1 })
    const p2 = cryptoWorker.hmacSha256({ json: "{}", key: "key" })

    expect(mockWorker.onerror).toBeTypeOf("function")

    mockWorker.onerror({
      message: "Worker thread crashed due to Out Of Memory",
    } as ErrorEvent)
    vi.advanceTimersByTime(30_000)

    await expect(p1).rejects.toThrow("Worker thread crashed due to Out Of Memory")
    await expect(p2).rejects.toThrow("Worker thread crashed due to Out Of Memory")
  })

  it("uses a defensive message when a worker crash has no details", async () => {
    const pending = cryptoWorker.pbkdf2({
      value: "a",
      salt: "b",
      keySize: 128,
      iterations: 1,
    })

    mockWorker.onerror({ message: undefined } as unknown as ErrorEvent)
    vi.advanceTimersByTime(30_000)
    await expect(pending).rejects.toThrow("Crypto worker crashed: unknown error")
  })

  it("rejects promises after a 30-second timeout", async () => {
    const p = cryptoWorker.pbkdf2({ value: "a", salt: "b", keySize: 128, iterations: 1 })

    // Fast forward 30 seconds
    vi.advanceTimersByTime(30000)

    await expect(p).rejects.toThrow("Crypto worker timeout after 30000ms (op: PBKDF2)")
  })

  it("ignores malformed or unrecognized messages", async () => {
    const p = cryptoWorker.pbkdf2({ value: "a", salt: "b", keySize: 128, iterations: 1 })
    const callData = (mockWorker.postMessage as any).mock.calls[0][0]

    // Send msg with invalid shape
    mockWorker.onmessage({} as MessageEvent)
    mockWorker.onmessage({ data: null } as MessageEvent)
    mockWorker.onmessage({ data: { id: 123 } } as MessageEvent)
    mockWorker.onmessage({ data: { id: "non-existent-id", result: "ok" } } as MessageEvent)

    // Verify original promise is still pending
    let resolved = false
    p.then(() => {
      resolved = true
    })

    await vi.advanceTimersByTimeAsync(1000)
    expect(resolved).toBe(false)

    // Now resolve with the proper ID
    mockWorker.onmessage({
      data: { id: callData.id, result: "ok" },
    } as MessageEvent)
    vi.advanceTimersByTime(30_000)

    await p
    expect(resolved).toBe(true)
  })

  it("uses the no-op worker fallback when Worker is unavailable", async () => {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, "Worker")
    vi.unstubAllGlobals()
    Reflect.deleteProperty(globalThis, "Worker")

    try {
      vi.resetModules()
      const fallbackModule = await import("../cryptoWorker")
      const pending = fallbackModule.cryptoWorker.pbkdf2({
        value: "a",
        salt: "b",
        keySize: 128,
        iterations: 1,
      })

      vi.advanceTimersByTime(30000)
      await expect(pending).rejects.toThrow("Crypto worker timeout after 30000ms (op: PBKDF2)")
    } finally {
      if (descriptor) Object.defineProperty(globalThis, "Worker", descriptor)
    }
  })
})

describe("cryptoWorker pending request bookkeeping", () => {
  let cryptoWorker: typeof import("../cryptoWorker").cryptoWorker
  let pendingCount: () => number

  beforeEach(async () => {
    vi.resetModules()
    vi.useFakeTimers()
    mockWorker.postMessage.mockClear()
    vi.stubGlobal("Worker", MockWorker)
    const mod = await import("../cryptoWorker")
    cryptoWorker = mod.cryptoWorker
    pendingCount = mod.getPendingCryptoRequestCountForTesting
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  const start = () => {
    const settled = cryptoWorker
      .pbkdf2({ value: "a", salt: "b", keySize: 128, iterations: 1 })
      .then(
        (value) => ({ value }),
        (error: Error) => ({ error: error.message })
      )
    const { id } = mockWorker.postMessage.mock.calls.at(-1)![0] as { id: string }
    return { id, settled }
  }

  it.each([
    ["result", { result: "ok" }],
    ["error", { error: "boom" }],
  ])("releases a request once the worker replies with %s", async (_label, reply) => {
    const first = start()
    const second = start()
    expect(pendingCount()).toBe(2)

    mockWorker.onmessage({ data: { id: first.id, ...reply } } as MessageEvent)

    expect(pendingCount()).toBe(1)
    await first.settled
    mockWorker.onmessage({ data: { id: second.id, result: "second" } } as MessageEvent)
    expect(pendingCount()).toBe(0)
    await expect(second.settled).resolves.toStrictEqual({ value: "second" })
  })

  it("releases a request that timed out", async () => {
    const { settled } = start()

    vi.advanceTimersByTime(30_000)

    expect(pendingCount()).toBe(0)
    await expect(settled).resolves.toStrictEqual({
      error: "Crypto worker timeout after 30000ms (op: PBKDF2)",
    })
  })

  it.each([
    ["a clone error", new DOMException("payload could not be cloned", "DataCloneError")],
    ["a non-Error rejection", { reason: "worker unavailable" }],
  ])("releases a request when postMessage synchronously throws %s", async (_label, error) => {
    mockWorker.postMessage.mockImplementationOnce(() => {
      throw error
    })

    const request = cryptoWorker.pbkdf2({ value: "a", salt: "b", keySize: 128, iterations: 1 })

    await expect(request).rejects.toBe(error)
    expect({ pending: pendingCount(), timers: vi.getTimerCount() }).toStrictEqual({
      pending: 0,
      timers: 0,
    })
  })

  it("releases every request and its timeout when the worker crashes", async () => {
    const first = start()
    const second = start()

    mockWorker.onerror({ message: "gone" } as ErrorEvent)

    expect(pendingCount()).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
    await expect(Promise.all([first.settled, second.settled])).resolves.toStrictEqual([
      { error: "Crypto worker crashed: gone" },
      { error: "Crypto worker crashed: gone" },
    ])
  })

  it("ignores empty and foreign messages without releasing anything", async () => {
    const { id, settled } = start()

    for (const data of [undefined, null, "noise", 7, {}, { id: 123 }, { id: "other" }]) {
      mockWorker.onmessage({ data } as MessageEvent)
    }

    expect(pendingCount()).toBe(1)
    mockWorker.onmessage({ data: { id, result: "finished" } } as MessageEvent)
    await expect(settled).resolves.toStrictEqual({ value: "finished" })
    expect(pendingCount()).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
  })
})

describe("cryptoWorker wrapper lifecycle", () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it("spawns the crypto worker script as an ES module worker", async () => {
    const constructed: unknown[][] = []
    class RecordingWorker {
      constructor(...args: unknown[]) {
        constructed.push(args)
        return mockWorker
      }
    }
    vi.resetModules()
    vi.stubGlobal("Worker", RecordingWorker)
    await import("../cryptoWorker")

    expect(constructed).toHaveLength(1)
    const [url, options] = constructed[0]!
    expect(new URL(String(url), window.location.href).pathname).toMatch(
      /\/workers\/crypto\.worker\.ts$/
    )
    expect(options).toStrictEqual({ type: "module" })
  })

  it.each([
    ["result", { result: "ok" }],
    ["error", { error: "boom" }],
  ])("cancels the 30-second timeout once the worker replies with %s", async (_label, reply) => {
    vi.resetModules()
    vi.useFakeTimers()
    vi.stubGlobal("Worker", MockWorker)
    const { cryptoWorker } = await import("../cryptoWorker")

    const pending = cryptoWorker.pbkdf2({ value: "a", salt: "b", keySize: 128, iterations: 1 })
    const settled = pending.then(
      (value) => ({ value }),
      (error: Error) => ({ error: error.message })
    )
    expect(vi.getTimerCount()).toBe(1)
    const { id } = mockWorker.postMessage.mock.calls.at(-1)![0] as { id: string }
    mockWorker.onmessage({ data: { id, ...reply } } as MessageEvent)

    expect(vi.getTimerCount()).toBe(0)
    await expect(settled).resolves.toStrictEqual(
      "result" in reply ? { value: reply.result } : { error: reply.error }
    )
  })

  it("rejects pending requests when the worker emits a messageerror", async () => {
    vi.resetModules()
    vi.useFakeTimers()
    vi.stubGlobal("Worker", MockWorker)
    const { cryptoWorker } = await import("../cryptoWorker")

    const pending = cryptoWorker.pbkdf2({ value: "a", salt: "b", keySize: 128, iterations: 1 })
    const settled = pending.then(
      (value) => ({ value }),
      (error: Error) => ({ error: error.message })
    )
    expect(vi.getTimerCount()).toBe(1)

    mockWorker.onmessageerror(new MessageEvent("messageerror"))

    expect(vi.getTimerCount()).toBe(0)
    await expect(settled).resolves.toStrictEqual({
      error: "Crypto worker message deserialization failed",
    })
  })
})
