import { act, renderHook } from "@testing-library/react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import type { ReactNode } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  apiPost: vi.fn(),
  logError: vi.fn(),
}))

function isHeartbeatPing(value: unknown): value is { type: "heartbeat_ping"; nonce: string } {
  return (
    typeof value === "object" &&
    value !== null &&
    "type" in value &&
    value.type === "heartbeat_ping" &&
    "nonce" in value &&
    typeof value.nonce === "string"
  )
}

class ScriptedWebSocket {
  static readonly OPEN = 1
  static readonly CLOSED = 3
  static instances: ScriptedWebSocket[] = []

  readonly url: string
  readyState = ScriptedWebSocket.OPEN
  onopen: (() => void) | null = null
  onmessage: ((event: MessageEvent<string>) => void) | null = null
  onclose: ((event: CloseEvent) => void) | null = null
  onerror: ((event: Event) => void) | null = null

  constructor(url: string) {
    this.url = url
    ScriptedWebSocket.instances.push(this)
  }

  send = vi.fn((_payload: string) => undefined)

  close = vi.fn((code = 1000, reason?: string) => {
    this.readyState = ScriptedWebSocket.CLOSED
    this.onclose?.(new CloseEvent("close", { code, reason }))
  })

  receiveRaw(raw: string) {
    this.onmessage?.(new MessageEvent("message", { data: raw }))
  }
}

vi.mock("@/api/client", () => ({ default: { post: mocks.apiPost } }))
vi.mock("@/app/logger", () => ({ logError: mocks.logError }))

import { useChatWebSocket, WebSocketProvider } from "../useChatWebSocket"

const USER_UUID = "a3f1c2d4-5b6e-4f7a-8b9c-0d1e2f3a4b5c"
const POLICY_VIOLATION_CLOSE_CODE = 1008
const MAX_CONNECTIONS_REASON = "max connections per user reached"
// The other use of the same close code by ws-hub.
const OTHER_POLICY_REASON = "Session revoked"
const BACKOFF_DELAYS_MS = [500, 1_000, 2_000, 4_000, 8_000, 15_000, 15_000, 15_000, 15_000, 15_000]

const flush = () => act(() => vi.advanceTimersByTimeAsync(0))
const cleanups: Array<() => void> = []

function lastHeartbeatNonce(socket: ScriptedWebSocket): string | undefined {
  for (let index = socket.send.mock.calls.length - 1; index >= 0; index -= 1) {
    const call = socket.send.mock.calls[index]
    const payload = call?.[0]
    if (typeof payload !== "string") continue
    const parsed: unknown = JSON.parse(payload)
    if (isHeartbeatPing(parsed)) return parsed.nonce
  }
  return undefined
}

function setupHook() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  })
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>
      <WebSocketProvider>{children}</WebSocketProvider>
    </QueryClientProvider>
  )
  const hook = renderHook(() => useChatWebSocket({ enabled: true, currentUserId: USER_UUID }), {
    wrapper,
  })
  cleanups.push(() => {
    hook.unmount()
    queryClient.clear()
  })
  return Object.assign(hook, { queryClient })
}

function socketAt(index: number): ScriptedWebSocket {
  const socket = ScriptedWebSocket.instances[index]
  if (!socket) throw new Error(`Expected WebSocket instance ${index}`)
  return socket
}

/** Waits out the longest reconnect delay; the next socket then exists. */
const nextAttempt = async () => {
  await act(() => vi.advanceTimersByTimeAsync(15_000))
  await flush()
}

/** The first socket opens and the server turns it away. */
async function turnedAway() {
  const hook = setupHook()
  await flush()
  act(() => socketAt(0).onopen?.())
  act(() => socketAt(0).close(POLICY_VIOLATION_CLOSE_CODE, MAX_CONNECTIONS_REASON))
  return hook
}

beforeEach(() => {
  vi.useFakeTimers({ now: Date.UTC(2026, 7, 25, 12) })
  vi.clearAllMocks()
  window.sessionStorage.clear()
  ScriptedWebSocket.instances = []
  vi.stubGlobal("WebSocket", ScriptedWebSocket)
  vi.spyOn(Math, "random").mockReturnValue(0.5)
  let ticketSequence = 0
  mocks.apiPost.mockReset().mockImplementation(() => {
    ticketSequence += 1
    return Promise.resolve({ data: { ticket: `ticket-${ticketSequence}`, expires_in: 15 } })
  })
})

afterEach(() => {
  while (cleanups.length > 0) {
    cleanups.pop()?.()
  }
  window.sessionStorage.clear()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe("per-user connection limit handling", () => {
  it("keeps reconnecting at the longest delay on immediate 1008 closes", async () => {
    const { result } = setupHook()
    await flush()

    for (let attempt = 0; attempt <= BACKOFF_DELAYS_MS.length; attempt += 1) {
      const socket = ScriptedWebSocket.instances[attempt]
      if (!socket) {
        throw new Error(`Expected WebSocket instance at attempt ${attempt}`)
      }
      expect(new URL(socket.url).searchParams.get("ticket")).toBe(`ticket-${attempt + 1}`)

      act(() => socket.onopen?.())
      expect(result.current.isConnected).toBe(true)

      act(() => socket.close(POLICY_VIOLATION_CLOSE_CODE, OTHER_POLICY_REASON))
      expect(result.current.isConnected).toBe(false)

      const delay = BACKOFF_DELAYS_MS[attempt]
      if (delay !== undefined) {
        await act(() => vi.advanceTimersByTimeAsync(delay - 1))
        expect(ScriptedWebSocket.instances).toHaveLength(attempt + 1)
        expect(mocks.apiPost).toHaveBeenCalledTimes(attempt + 1)

        await act(() => vi.advanceTimersByTimeAsync(1))
        await flush()
        expect(ScriptedWebSocket.instances).toHaveLength(attempt + 2)
        expect(mocks.apiPost).toHaveBeenCalledTimes(attempt + 2)
      }
    }

    expect(ScriptedWebSocket.instances).toHaveLength(11)
    expect(mocks.apiPost).toHaveBeenCalledTimes(11)
    expect(result.current.tooManyTabs).toBe(false)
    expect(result.current.isConnected).toBe(false)
    expect(mocks.logError).not.toHaveBeenCalledWith(
      "[ws] Max reconnect attempts reached; giving up. Manual reconnect required.",
      expect.anything()
    )

    for (let extraAttempt = 0; extraAttempt < 2; extraAttempt += 1) {
      const expectedCount = 11 + extraAttempt
      await act(() => vi.advanceTimersByTimeAsync(14_999))
      expect(ScriptedWebSocket.instances).toHaveLength(expectedCount)
      expect(mocks.apiPost).toHaveBeenCalledTimes(expectedCount)

      await act(() => vi.advanceTimersByTimeAsync(1))
      await flush()
      expect(ScriptedWebSocket.instances).toHaveLength(expectedCount + 1)
      expect(mocks.apiPost).toHaveBeenCalledTimes(expectedCount + 1)

      const socket = ScriptedWebSocket.instances[expectedCount]!
      expect(new URL(socket.url).searchParams.get("ticket")).toBe(`ticket-${expectedCount + 1}`)
      act(() => socket.onopen?.())
      expect(result.current.isConnected).toBe(true)
      act(() => socket.close(POLICY_VIOLATION_CLOSE_CODE, OTHER_POLICY_REASON))
      expect(result.current.isConnected).toBe(false)
      expect(result.current.tooManyTabs).toBe(false)
    }

    expect(mocks.logError).not.toHaveBeenCalled()
  })

  it("resets retry backoff only after a stable heartbeat pong before 1008 for another reason", async () => {
    const { result } = setupHook()
    await flush()

    const firstSocket = ScriptedWebSocket.instances[0]
    if (!firstSocket) {
      throw new Error("Expected initial WebSocket instance")
    }
    act(() => firstSocket.onopen?.())
    act(() => firstSocket.close(POLICY_VIOLATION_CLOSE_CODE, OTHER_POLICY_REASON))
    await act(() => vi.advanceTimersByTimeAsync(500))
    await flush()

    const secondSocket = ScriptedWebSocket.instances[1]
    if (!secondSocket) {
      throw new Error("Expected second WebSocket instance")
    }
    act(() => secondSocket.onopen?.())
    await act(() => vi.advanceTimersByTimeAsync(30_000))
    const nonce = lastHeartbeatNonce(secondSocket)
    expect(nonce).toMatch(/^[0-9a-f]{32}$/)

    act(() => secondSocket.receiveRaw(JSON.stringify({ type: "heartbeat_pong", nonce })))
    act(() => secondSocket.close(POLICY_VIOLATION_CLOSE_CODE, OTHER_POLICY_REASON))
    expect(result.current.isConnected).toBe(false)

    await act(() => vi.advanceTimersByTimeAsync(499))
    expect(ScriptedWebSocket.instances).toHaveLength(2)
    await act(() => vi.advanceTimersByTimeAsync(1))
    await flush()
    expect(ScriptedWebSocket.instances).toHaveLength(3)
    expect(mocks.apiPost).toHaveBeenCalledTimes(3)
    expect(mocks.logError).not.toHaveBeenCalled()
  })

  it("says it was turned away, and only then", async () => {
    const { result } = setupHook()
    await flush()
    expect(result.current.tooManyTabs).toBe(false)

    act(() => socketAt(0).onopen?.())
    act(() => socketAt(0).close(POLICY_VIOLATION_CLOSE_CODE, OTHER_POLICY_REASON))
    expect(result.current.tooManyTabs).toBe(false)

    await nextAttempt()
    act(() => socketAt(1).onopen?.())
    act(() => socketAt(1).close(POLICY_VIOLATION_CLOSE_CODE, MAX_CONNECTIONS_REASON))
    expect(result.current.tooManyTabs).toBe(true)
    expect(result.current.isConnected).toBe(false)
  })

  it("reads the reason only together with the code of a refusal", async () => {
    const { result } = setupHook()
    await flush()
    act(() => socketAt(0).onopen?.())

    act(() => socketAt(0).close(1006, MAX_CONNECTIONS_REASON))

    expect(result.current.tooManyTabs).toBe(false)
  })

  it("keeps trying for as long as it is turned away, without calling that connected", async () => {
    const { result, queryClient } = await turnedAway()
    const invalidate = vi.spyOn(queryClient, "invalidateQueries")

    for (let attempt = 1; attempt <= 14; attempt += 1) {
      await nextAttempt()
      expect(ScriptedWebSocket.instances).toHaveLength(attempt + 1)
      const socket = socketAt(attempt)
      act(() => socket.onopen?.())
      expect(result.current.isConnected).toBe(false)
      expect(result.current.tooManyTabs).toBe(true)
      act(() => socket.close(POLICY_VIOLATION_CLOSE_CODE, MAX_CONNECTIONS_REASON))
    }

    expect(invalidate).not.toHaveBeenCalled()
    expect(mocks.logError).not.toHaveBeenCalled()
  })

  it("backs off between refusals like any other retry", async () => {
    await turnedAway()
    await act(() => vi.advanceTimersByTimeAsync(500))
    await flush()
    act(() => socketAt(1).onopen?.())
    act(() => socketAt(1).close(POLICY_VIOLATION_CLOSE_CODE, MAX_CONNECTIONS_REASON))

    await act(() => vi.advanceTimersByTimeAsync(999))
    expect(ScriptedWebSocket.instances).toHaveLength(2)
    await act(() => vi.advanceTimersByTimeAsync(1))
    await flush()
    expect(ScriptedWebSocket.instances).toHaveLength(3)
  })

  it("is connected once the server answers a ping, and fetches what it missed", async () => {
    const { result, queryClient } = await turnedAway()
    const invalidate = vi.spyOn(queryClient, "invalidateQueries")
    act(() => result.current.sendJoin("chat-1"))

    await nextAttempt()
    const socket = socketAt(1)
    act(() => socket.onopen?.())
    const nonce = lastHeartbeatNonce(socket)
    act(() => socket.receiveRaw(JSON.stringify({ type: "heartbeat_pong", nonce })))

    expect(result.current.isConnected).toBe(true)
    expect(result.current.tooManyTabs).toBe(false)
    expect(invalidate).toHaveBeenCalledWith({
      queryKey: ["messages", "chat-1"],
      refetchType: "active",
    })
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["chats"], refetchType: "active" })

    // Admitted, so a later loss of the connection starts from the first delay again.
    act(() => socket.close(1006))
    expect(result.current.tooManyTabs).toBe(false)
    await act(() => vi.advanceTimersByTimeAsync(500))
    await flush()
    expect(ScriptedWebSocket.instances).toHaveLength(3)
  })

  it("asks once whether it is in again even while the tab is hidden", async () => {
    const { result } = await turnedAway()
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden")

    await nextAttempt()
    const socket = socketAt(1)
    act(() => socket.onopen?.())
    const nonce = lastHeartbeatNonce(socket)
    act(() => socket.receiveRaw(JSON.stringify({ type: "heartbeat_pong", nonce })))

    expect(result.current.isConnected).toBe(true)
    expect(result.current.tooManyTabs).toBe(false)
    // One question only: a hidden tab keeps no heartbeat.
    await act(() => vi.advanceTimersByTimeAsync(120_000))
    expect(socket.send).toHaveBeenCalledTimes(1)
  })

  it("fetches nothing on an ordinary ping answer", async () => {
    const { queryClient } = setupHook()
    await flush()
    const invalidate = vi.spyOn(queryClient, "invalidateQueries")
    act(() => socketAt(0).onopen?.())
    await act(() => vi.advanceTimersByTimeAsync(30_000))
    const nonce = lastHeartbeatNonce(socketAt(0))

    act(() => socketAt(0).receiveRaw(JSON.stringify({ type: "heartbeat_pong", nonce })))

    expect(invalidate).not.toHaveBeenCalled()
  })

  /** Turned away more often than an ordinary outage is retried. */
  async function turnedAwayForLong() {
    const hook = await turnedAway()
    for (let attempt = 1; attempt <= 12; attempt += 1) {
      await nextAttempt()
      act(() => socketAt(attempt).close(POLICY_VIOLATION_CLOSE_CODE, MAX_CONNECTIONS_REASON))
    }
    await nextAttempt()
    return hook
  }

  it("treats another close after a refusal as a new, ordinary loss", async () => {
    const { result } = await turnedAwayForLong()

    act(() => socketAt(13).close(1006))

    expect(result.current.tooManyTabs).toBe(false)
    await act(() => vi.advanceTimersByTimeAsync(500))
    await flush()
    expect(ScriptedWebSocket.instances).toHaveLength(15)
  })

  it("treats a failed ticket request after a refusal as a new, ordinary loss", async () => {
    const { result } = await turnedAway()
    mocks.apiPost.mockRejectedValueOnce(new Error("offline server"))

    await nextAttempt()

    expect(result.current.tooManyTabs).toBe(false)
    await nextAttempt()
    expect(ScriptedWebSocket.instances).toHaveLength(2)
  })

  it("keeps retrying when the ticket request fails after many refusals", async () => {
    await turnedAwayForLong()
    mocks.apiPost.mockRejectedValueOnce(new Error("offline server"))
    act(() => socketAt(13).close(POLICY_VIOLATION_CLOSE_CODE, MAX_CONNECTIONS_REASON))

    await nextAttempt()
    await act(() => vi.advanceTimersByTimeAsync(500))
    await flush()

    expect(ScriptedWebSocket.instances).toHaveLength(15)
  })

  it.each([401, 403])(
    "leaves a ticket refused with %s to the sign-in handling, not to the tabs message",
    async (status) => {
      const { result } = await turnedAway()
      mocks.apiPost.mockRejectedValueOnce({ response: { status } })

      await nextAttempt()

      expect(result.current.tooManyTabs).toBe(false)
      expect(mocks.logError).toHaveBeenLastCalledWith(
        "[WebSocket] Session invalid (status %s); aborting connection.",
        status
      )
      await nextAttempt()
      expect(mocks.apiPost).toHaveBeenCalledTimes(2)
      expect(ScriptedWebSocket.instances).toHaveLength(1)
    }
  )

  it("says nothing about tabs once the browser is offline", async () => {
    const { result } = await turnedAway()

    act(() => {
      window.dispatchEvent(new Event("offline"))
    })

    expect(result.current.tooManyTabs).toBe(false)
  })
})
