import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import {
  REPLAY_REFRESH_RESPONSE_TIMEOUT_MS,
  REQUEST_OFFLINE_REPLAY_CREDENTIALS,
  requestRefreshedReplayCredentials,
  requestReplayCredentials,
  type OfflineReplayCredentials,
} from "../replayCredentials"

const CREDENTIALS: OfflineReplayCredentials = {
  csrfToken: "csrf-A",
  sessionNonce: "session-A",
}

function answeringClient(answer: unknown) {
  return {
    postMessage: vi.fn((_message: unknown, transfer: MessagePort[]) => {
      transfer[0]?.postMessage(answer)
    }),
  }
}

function installControlledMessageChannel() {
  let pendingDeliver: (() => void) | null = null
  const port1Close = vi.fn()
  const port2Close = vi.fn()

  class ControlledMessageChannel {
    port1: {
      onmessage: ((event: MessageEvent) => void) | null
      close: () => void
    }
    port2: {
      postMessage: (data: unknown) => void
      close: () => void
    }

    constructor() {
      this.port1 = {
        onmessage: null,
        close: port1Close,
      }
      this.port2 = {
        postMessage: (data: unknown) => {
          const cloned = structuredClone(data)
          pendingDeliver = () => {
            this.port1.onmessage?.(new MessageEvent("message", { data: cloned }))
          }
        },
        close: port2Close,
      }
    }
  }

  vi.stubGlobal("MessageChannel", ControlledMessageChannel)

  return {
    deliver: () => {
      if (!pendingDeliver) throw new Error("No message queued on controlled port")
      const fn = pendingDeliver
      pendingDeliver = null
      fn()
    },
    port1Close,
    port2Close,
  }
}

describe("replayCredentials edge cases", () => {
  beforeEach(() => {
    vi.useRealTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it("uses the exact wire protocol literal for REQUEST_OFFLINE_REPLAY_CREDENTIALS", async () => {
    expect(REQUEST_OFFLINE_REPLAY_CREDENTIALS).toBe("REQUEST_OFFLINE_REPLAY_CREDENTIALS")

    const client = answeringClient(CREDENTIALS)
    const matchAll = vi.fn().mockResolvedValue([client])
    vi.stubGlobal("clients", { matchAll })

    await expect(requestReplayCredentials()).resolves.toEqual(CREDENTIALS)
    expect(client.postMessage).toHaveBeenCalledExactlyOnceWith(
      { type: "REQUEST_OFFLINE_REPLAY_CREDENTIALS" },
      [expect.any(MessagePort)]
    )
  })

  it("accepts credentials at the exact maximum CSRF token and session nonce lengths", async () => {
    const maxToken = "t".repeat(4_096)
    const maxNonce = "n".repeat(128)
    const expected = { csrfToken: maxToken, sessionNonce: maxNonce }

    const legacyMatchAll = vi.fn().mockResolvedValue([answeringClient(expected)])
    vi.stubGlobal("clients", { matchAll: legacyMatchAll })
    await expect(requestReplayCredentials()).resolves.toEqual(expected)

    const refreshedMatchAll = vi
      .fn()
      .mockResolvedValue([answeringClient({ version: 2, ...expected })])
    vi.stubGlobal("clients", { matchAll: refreshedMatchAll })
    await expect(requestRefreshedReplayCredentials(maxNonce)).resolves.toEqual(expected)
  })

  it("handles a null refusal payload synchronously without throwing on legacy requests", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    const controlled = installControlledMessageChannel()
    vi.stubGlobal("clients", { matchAll: vi.fn().mockResolvedValue([answeringClient(null)]) })

    const pending = requestReplayCredentials()
    await vi.advanceTimersByTimeAsync(1)

    expect(() => controlled.deliver()).not.toThrow()
    await expect(pending).resolves.toBeNull()
  })

  it("handles a null refusal payload synchronously without throwing on V2 refresh requests", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    const controlled = installControlledMessageChannel()
    vi.stubGlobal("clients", { matchAll: vi.fn().mockResolvedValue([answeringClient(null)]) })

    const pending = requestRefreshedReplayCredentials("session-A")
    await vi.advanceTimersByTimeAsync(1)

    expect(() => controlled.deliver()).not.toThrow()
    await expect(pending).resolves.toBeNull()
  })

  it("resolves immediately without waiting for timeout when client.postMessage throws", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    const brokenClient = {
      postMessage: vi.fn(() => {
        throw new Error("detached")
      }),
    }
    vi.stubGlobal("clients", { matchAll: vi.fn().mockResolvedValue([brokenClient]) })

    let settled = false
    let result: OfflineReplayCredentials | null | undefined
    const pending = requestReplayCredentials().then((value) => {
      settled = true
      result = value
      return value
    })

    await vi.advanceTimersByTimeAsync(1)

    expect(settled).toBe(true)
    expect(result).toBeNull()
    await pending
  })

  it("closes both real MessageChannel ports after settling", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    const RealMessageChannel = globalThis.MessageChannel
    const tracked: Array<{
      port1Close: ReturnType<typeof vi.spyOn>
      port2Close: ReturnType<typeof vi.spyOn>
    }> = []

    class TrackedMessageChannel {
      port1: MessagePort
      port2: MessagePort

      constructor() {
        const real = new RealMessageChannel()
        this.port1 = real.port1
        this.port2 = real.port2
        tracked.push({
          port1Close: vi.spyOn(real.port1, "close"),
          port2Close: vi.spyOn(real.port2, "close"),
        })
      }
    }

    vi.stubGlobal("MessageChannel", TrackedMessageChannel)
    vi.stubGlobal("clients", {
      matchAll: vi.fn().mockResolvedValue([answeringClient(CREDENTIALS)]),
    })

    await expect(requestReplayCredentials()).resolves.toEqual(CREDENTIALS)

    expect(tracked).toHaveLength(1)
    expect(tracked[0]?.port1Close).toHaveBeenCalledOnce()
    expect(tracked[0]?.port2Close).toHaveBeenCalledOnce()
  })

  it("leaves no timer behind once a window has answered a legacy request", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    vi.stubGlobal("clients", {
      matchAll: vi.fn().mockResolvedValue([answeringClient(CREDENTIALS)]),
    })

    await expect(requestReplayCredentials()).resolves.toEqual(CREDENTIALS)

    expect(vi.getTimerCount()).toBe(0)
  })

  it("leaves no timer behind once a window has answered a refresh", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    vi.stubGlobal("clients", {
      matchAll: vi.fn().mockResolvedValue([answeringClient({ version: 2, ...CREDENTIALS })]),
    })

    await expect(requestRefreshedReplayCredentials("session-A")).resolves.toEqual(CREDENTIALS)

    expect(vi.getTimerCount()).toBe(0)
  })

  it("queries only window clients in both legacy and refreshed credential requests", async () => {
    const legacyMatchAll = vi.fn().mockResolvedValue([answeringClient(CREDENTIALS)])
    vi.stubGlobal("clients", { matchAll: legacyMatchAll })

    await expect(requestReplayCredentials()).resolves.toEqual(CREDENTIALS)
    expect(legacyMatchAll).toHaveBeenCalledExactlyOnceWith({ type: "window" })

    const refreshedMatchAll = vi
      .fn()
      .mockResolvedValue([answeringClient({ version: 2, ...CREDENTIALS })])
    vi.stubGlobal("clients", { matchAll: refreshedMatchAll })

    await expect(requestRefreshedReplayCredentials("session-A")).resolves.toEqual(CREDENTIALS)
    expect(refreshedMatchAll).toHaveBeenCalledExactlyOnceWith({ type: "window" })
  })

  it("discards a refreshed answer when performance.now() reaches exact deadline", async () => {
    let monotonicNow = 10_000
    vi.spyOn(performance, "now").mockImplementation(() => monotonicNow)
    const client = {
      postMessage: vi.fn((_message: unknown, transfer: MessagePort[]) => {
        monotonicNow = 10_000 + REPLAY_REFRESH_RESPONSE_TIMEOUT_MS
        transfer[0]?.postMessage({ version: 2, ...CREDENTIALS })
      }),
    }
    vi.stubGlobal("clients", { matchAll: vi.fn().mockResolvedValue([client]) })

    await expect(requestRefreshedReplayCredentials("session-A")).resolves.toBeNull()
  })
})
