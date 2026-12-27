import { act, renderHook } from "@testing-library/react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import type { ReactNode } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  apiPost: vi.fn(),
  logError: vi.fn(),
  dbUpsert: vi.fn(),
  dbLoad: vi.fn(),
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
vi.mock("@/db/lazy", () => ({
  getDatabaseLazily: mocks.dbLoad,
}))

import { useChatWebSocket, WebSocketProvider } from "../useChatWebSocket"

const USER_UUID = "a3f1c2d4-5b6e-4f7a-8b9c-0d1e2f3a4b5c"
const POLICY_VIOLATION_CLOSE_CODE = 1008
const MAX_CONNECTIONS_REASON = "max connections per user reached"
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
  mocks.dbUpsert.mockResolvedValue(undefined)
  mocks.dbLoad.mockReset().mockResolvedValue({ messages: { upsert: mocks.dbUpsert } })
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
  it("stops reconnecting after 10 retries on immediate 1008 closes after open", async () => {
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

      act(() => socket.close(POLICY_VIOLATION_CLOSE_CODE, MAX_CONNECTIONS_REASON))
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
    expect(mocks.logError).toHaveBeenLastCalledWith(
      "[ws] Max reconnect attempts reached; giving up. Manual reconnect required.",
      { attempts: 10, lastCode: POLICY_VIOLATION_CLOSE_CODE }
    )
    expect(vi.getTimerCount()).toBe(0)

    await act(() => vi.advanceTimersByTimeAsync(600_000))
    expect(ScriptedWebSocket.instances).toHaveLength(11)
    expect(mocks.apiPost).toHaveBeenCalledTimes(11)
    expect(result.current.isConnected).toBe(false)
  })

  it("resets retry backoff only after a stable heartbeat pong before 1008", async () => {
    const { result } = setupHook()
    await flush()

    const firstSocket = ScriptedWebSocket.instances[0]
    if (!firstSocket) {
      throw new Error("Expected initial WebSocket instance")
    }
    act(() => firstSocket.onopen?.())
    act(() => firstSocket.close(POLICY_VIOLATION_CLOSE_CODE, MAX_CONNECTIONS_REASON))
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
    act(() => secondSocket.close(POLICY_VIOLATION_CLOSE_CODE, MAX_CONNECTIONS_REASON))
    expect(result.current.isConnected).toBe(false)

    await act(() => vi.advanceTimersByTimeAsync(499))
    expect(ScriptedWebSocket.instances).toHaveLength(2)
    await act(() => vi.advanceTimersByTimeAsync(1))
    await flush()
    expect(ScriptedWebSocket.instances).toHaveLength(3)
    expect(mocks.apiPost).toHaveBeenCalledTimes(3)
    expect(mocks.logError).not.toHaveBeenCalled()
  })
})
