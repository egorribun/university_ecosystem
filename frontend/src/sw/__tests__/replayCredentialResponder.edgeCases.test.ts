import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const ensureCsrfCookie = vi.hoisted(() => vi.fn(async () => undefined))
const forceRefreshCsrfCookie = vi.hoisted(() => vi.fn(async (_signal?: AbortSignal) => true))
vi.mock("@/api/client", () => ({ ensureCsrfCookie }))
vi.mock("@/api/csrfRecovery", () => ({ forceRefreshCsrfCookie }))

import {
  acceptBrowserSessionGeneration,
  getBrowserSessionGeneration,
  rotateBrowserSession,
} from "@/stores/sessionEpoch"
import {
  REPLAY_REFRESH_RESPONSE_TIMEOUT_MS,
  REQUEST_OFFLINE_REPLAY_CREDENTIALS,
  REQUEST_OFFLINE_REPLAY_CREDENTIALS_V2,
} from "../replayCredentials"
import { installReplayCredentialResponder } from "../replayCredentialResponder"

function createFakeServiceWorker(): ServiceWorker {
  const target = new EventTarget()
  return Object.assign(target, {
    scriptURL: "https://example.test/sw.js",
    state: "activated" as const,
    onstatechange: null,
    onerror: null,
    postMessage: vi.fn(),
  })
}

function createFakeContainer(controller: ServiceWorker | null): ServiceWorkerContainer {
  const target = new EventTarget()
  return Object.assign(target, {
    controller,
    oncontrollerchange: null,
    onmessage: null,
    onmessageerror: null,
    ready: new Promise<ServiceWorkerRegistration>(() => undefined),
    getRegistration: vi.fn(),
    getRegistrations: vi.fn(),
    register: vi.fn(),
    startMessages: vi.fn(),
  })
}

function dispatchMessage(
  container: ServiceWorkerContainer,
  data: unknown,
  source: ServiceWorker | null,
  ports: MessagePort[]
): void {
  const event = new MessageEvent("message", { data, ports })
  Object.defineProperty(event, "source", { value: source })
  container.dispatchEvent(event)
}

function createAnswerChannel() {
  const channel = new MessageChannel()
  const answers: unknown[] = []
  let resolveNext: ((value: unknown) => void) | null = null
  channel.port1.onmessage = ({ data }) => {
    answers.push(data)
    if (resolveNext) {
      const resolve = resolveNext
      resolveNext = null
      resolve(data)
    }
  }
  const waitForAnswer = (): Promise<unknown> =>
    answers.length > 0
      ? Promise.resolve(answers[answers.length - 1])
      : new Promise((resolve) => {
          resolveNext = resolve
        })
  return {
    port: channel.port2,
    answers,
    waitForAnswer,
    close: () => {
      channel.port1.close()
      channel.port2.close()
    },
  }
}

function setCsrfCookie(value: string): void {
  document.cookie = `csrf_token=${value}; path=/`
}

function clearCsrfCookie(): void {
  document.cookie = "csrf_token=; Max-Age=0; path=/"
}

function verifiedSession(): string {
  localStorage.clear()
  rotateBrowserSession()
  const nonce = getBrowserSessionGeneration()
  if (!nonce) throw new Error("Expected verified browser session generation")
  return nonce
}

describe("replayCredentialResponder edge cases", () => {
  let controller: ServiceWorker
  const openChannels: Array<{ close: () => void }> = []

  function trackedChannel() {
    const channel = createAnswerChannel()
    openChannels.push(channel)
    return channel
  }

  beforeEach(() => {
    localStorage.clear()
    clearCsrfCookie()
    acceptBrowserSessionGeneration()
    controller = createFakeServiceWorker()
    ensureCsrfCookie.mockReset()
    ensureCsrfCookie.mockResolvedValue(undefined)
    forceRefreshCsrfCookie.mockReset()
    forceRefreshCsrfCookie.mockResolvedValue(true)
  })

  afterEach(() => {
    while (openChannels.length > 0) {
      openChannels.pop()?.close()
    }
    vi.useRealTimers()
    vi.restoreAllMocks()
    clearCsrfCookie()
    localStorage.clear()
    acceptBrowserSessionGeneration()
  })

  it.each([
    ["standard single space after semicolon", "other=1; csrf_token=after-other", "after-other"],
    ["no space after semicolon", "other=1;csrf_token=compact-token", "compact-token"],
    ["multiple spaces after semicolon", "other=1;  csrf_token=wide-token", "wide-token"],
  ])(
    "parses csrf_token cookie when preceded by another cookie (%s)",
    async (_label, rawCookie, expected) => {
      const nonce = verifiedSession()
      vi.spyOn(document, "cookie", "get").mockReturnValue(rawCookie)
      const container = createFakeContainer(controller)
      installReplayCredentialResponder(container)
      const channel = trackedChannel()

      dispatchMessage(container, { type: REQUEST_OFFLINE_REPLAY_CREDENTIALS }, controller, [
        channel.port,
      ])

      await expect(channel.waitForAnswer()).resolves.toEqual({
        csrfToken: expected,
        sessionNonce: nonce,
      })
    }
  )

  it("does not match a cookie whose name merely ends with csrf_token", async () => {
    verifiedSession()
    vi.spyOn(document, "cookie", "get").mockReturnValue("other=1;prefix_csrf_token=forged")
    const container = createFakeContainer(controller)
    installReplayCredentialResponder(container)
    const channel = trackedChannel()

    dispatchMessage(container, { type: REQUEST_OFFLINE_REPLAY_CREDENTIALS }, controller, [
      channel.port,
    ])

    await expect(channel.waitForAnswer()).resolves.toBeNull()
  })

  it("refuses a V2 refresh request immediately when expiresAt equals Date.now()", async () => {
    const nonce = verifiedSession()
    const pinnedNow = 1_750_000_000_000
    vi.spyOn(Date, "now").mockReturnValue(pinnedNow)
    setCsrfCookie("existing-token")
    const container = createFakeContainer(controller)
    installReplayCredentialResponder(container)
    const channel = trackedChannel()

    dispatchMessage(
      container,
      {
        type: REQUEST_OFFLINE_REPLAY_CREDENTIALS_V2,
        version: 2,
        sessionNonce: nonce,
        expiresAt: pinnedNow,
      },
      controller,
      [channel.port]
    )

    await expect(channel.waitForAnswer()).resolves.toBeNull()
    expect(forceRefreshCsrfCookie).not.toHaveBeenCalled()
  })

  it("aborts V2 refresh at remaining time when remaining is shorter than the default timeout", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    const nonce = verifiedSession()
    const pinnedNow = 1_750_000_000_000
    vi.spyOn(Date, "now").mockReturnValue(pinnedNow)
    setCsrfCookie("old-token")
    let capturedSignal: AbortSignal | undefined
    forceRefreshCsrfCookie.mockImplementationOnce((signal) => {
      capturedSignal = signal
      return new Promise<boolean>(() => undefined)
    })
    const container = createFakeContainer(controller)
    installReplayCredentialResponder(container)
    const channel = trackedChannel()

    const pendingAnswer = channel.waitForAnswer()
    dispatchMessage(
      container,
      {
        type: REQUEST_OFFLINE_REPLAY_CREDENTIALS_V2,
        version: 2,
        sessionNonce: nonce,
        expiresAt: pinnedNow + 500,
      },
      controller,
      [channel.port]
    )

    await vi.advanceTimersByTimeAsync(499)
    expect(capturedSignal?.aborted).toBe(false)

    await vi.advanceTimersByTimeAsync(1)
    expect(capturedSignal?.aborted).toBe(true)
    await expect(pendingAnswer).resolves.toBeNull()
  })

  it("caps V2 refresh timeout at REPLAY_REFRESH_RESPONSE_TIMEOUT_MS when remaining is larger", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    const nonce = verifiedSession()
    const pinnedNow = 1_750_000_000_000
    vi.spyOn(Date, "now").mockReturnValue(pinnedNow)
    setCsrfCookie("old-token")
    let capturedSignal: AbortSignal | undefined
    forceRefreshCsrfCookie.mockImplementationOnce((signal) => {
      capturedSignal = signal
      return new Promise<boolean>(() => undefined)
    })
    const container = createFakeContainer(controller)
    installReplayCredentialResponder(container)
    const channel = trackedChannel()

    const pendingAnswer = channel.waitForAnswer()
    dispatchMessage(
      container,
      {
        type: REQUEST_OFFLINE_REPLAY_CREDENTIALS_V2,
        version: 2,
        sessionNonce: nonce,
        expiresAt: pinnedNow + REPLAY_REFRESH_RESPONSE_TIMEOUT_MS * 3,
      },
      controller,
      [channel.port]
    )

    await vi.advanceTimersByTimeAsync(REPLAY_REFRESH_RESPONSE_TIMEOUT_MS)
    expect(capturedSignal?.aborted).toBe(true)
    await expect(pendingAnswer).resolves.toBeNull()
  })

  it("refuses a V2 refresh that finishes at exact expiresAt boundary", async () => {
    const nonce = verifiedSession()
    let now = 1_750_000_000_000
    const expiresAt = now + 250
    vi.spyOn(Date, "now").mockImplementation(() => now)
    setCsrfCookie("old-token")
    forceRefreshCsrfCookie.mockImplementationOnce(async () => {
      setCsrfCookie("fresh-token")
      now = expiresAt
      return true
    })
    const container = createFakeContainer(controller)
    installReplayCredentialResponder(container)
    const channel = trackedChannel()

    dispatchMessage(
      container,
      {
        type: REQUEST_OFFLINE_REPLAY_CREDENTIALS_V2,
        version: 2,
        sessionNonce: nonce,
        expiresAt,
      },
      controller,
      [channel.port]
    )

    await expect(channel.waitForAnswer()).resolves.toBeNull()
  })

  it("clears the abort timer after V2 refresh succeeds so the signal is never aborted later", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    const nonce = verifiedSession()
    const pinnedNow = 1_750_000_000_000
    vi.spyOn(Date, "now").mockReturnValue(pinnedNow)
    let capturedSignal: AbortSignal | undefined
    forceRefreshCsrfCookie.mockImplementationOnce(async (signal) => {
      capturedSignal = signal
      setCsrfCookie("fresh-token")
      return true
    })
    const container = createFakeContainer(controller)
    installReplayCredentialResponder(container)
    const channel = trackedChannel()

    const pendingAnswer = channel.waitForAnswer()
    dispatchMessage(
      container,
      {
        type: REQUEST_OFFLINE_REPLAY_CREDENTIALS_V2,
        version: 2,
        sessionNonce: nonce,
        expiresAt: pinnedNow + REPLAY_REFRESH_RESPONSE_TIMEOUT_MS,
      },
      controller,
      [channel.port]
    )

    await expect(pendingAnswer).resolves.toEqual({
      version: 2,
      csrfToken: "fresh-token",
      sessionNonce: nonce,
    })

    await vi.advanceTimersByTimeAsync(REPLAY_REFRESH_RESPONSE_TIMEOUT_MS)
    expect(capturedSignal?.aborted).toBe(false)
  })

  it("ignores unrelated message types even when they carry version 2 and valid session fields", async () => {
    const nonce = verifiedSession()
    setCsrfCookie("token-1")
    const container = createFakeContainer(controller)
    installReplayCredentialResponder(container)
    const channel = trackedChannel()
    const postSpy = vi.spyOn(channel.port, "postMessage")

    dispatchMessage(
      container,
      {
        type: "UNRELATED_V2_NOTIFICATION",
        version: 2,
        sessionNonce: nonce,
        expiresAt: Date.now() + REPLAY_REFRESH_RESPONSE_TIMEOUT_MS,
      },
      controller,
      [channel.port]
    )

    await Promise.resolve()
    expect(forceRefreshCsrfCookie).not.toHaveBeenCalled()
    expect(ensureCsrfCookie).not.toHaveBeenCalled()
    expect(postSpy).not.toHaveBeenCalled()
    expect(channel.answers).toEqual([])
  })
})
