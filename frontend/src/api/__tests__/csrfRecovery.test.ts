import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { forceRefreshCsrfCookie } from "../csrfRecovery"

describe("forceRefreshCsrfCookie", () => {
  beforeEach(() => {
    vi.stubEnv("VITE_LHCI", "false")
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it("skips refresh when window is undefined while document exists", async () => {
    const fetchSpy = vi.fn<typeof fetch>()
    vi.stubGlobal("fetch", fetchSpy)
    vi.stubGlobal("window", undefined)

    expect(typeof document).toBe("object")
    await expect(forceRefreshCsrfCookie()).resolves.toBe(false)
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it("sends X-Requested-With XMLHttpRequest and strict same-origin fetch options", async () => {
    const fetchSpy = vi.fn<typeof fetch>(async () => new Response(null, { status: 204 }))
    vi.stubGlobal("fetch", fetchSpy)

    await expect(forceRefreshCsrfCookie()).resolves.toBe(true)
    expect(fetchSpy).toHaveBeenCalledOnce()
    expect(fetchSpy).toHaveBeenCalledWith("/api/v1/auth/csrf-cookie", {
      method: "GET",
      mode: "same-origin",
      credentials: "include",
      cache: "no-store",
      redirect: "error",
      headers: { "X-Requested-With": "XMLHttpRequest" },
      signal: expect.any(AbortSignal),
    })
  })

  it("aborts the in-flight recovery fetch when the caller signal aborts", async () => {
    const caller = new AbortController()
    let capturedSignal: AbortSignal | null | undefined
    let finishFetch!: (response: Response) => void
    const fetchPromise = new Promise<Response>((resolve) => {
      finishFetch = resolve
    })
    const fetchSpy = vi.fn<typeof fetch>((_input, init) => {
      capturedSignal = init?.signal
      return fetchPromise
    })
    vi.stubGlobal("fetch", fetchSpy)

    const pending = forceRefreshCsrfCookie(caller.signal)
    try {
      expect(capturedSignal).toBeInstanceOf(AbortSignal)
      expect(capturedSignal?.aborted).toBe(false)

      caller.abort()
      expect(capturedSignal?.aborted).toBe(true)
    } finally {
      finishFetch(new Response(null, { status: 204 }))
    }

    await expect(pending).resolves.toBe(false)
  })

  it("clears the request timeout and detaches the caller abort listener after completion", async () => {
    vi.useFakeTimers()
    const caller = new AbortController()
    let capturedSignal: AbortSignal | null | undefined
    const fetchSpy = vi.fn<typeof fetch>(async (_input, init) => {
      capturedSignal = init?.signal
      return new Response(null, { status: 204 })
    })
    vi.stubGlobal("fetch", fetchSpy)

    await expect(forceRefreshCsrfCookie(caller.signal)).resolves.toBe(true)
    expect(vi.getTimerCount()).toBe(0)

    vi.advanceTimersByTime(8_000)
    expect(capturedSignal?.aborted).toBe(false)

    caller.abort()
    expect(capturedSignal?.aborted).toBe(false)
  })
})
